import { COMMAND_URL_PLACEHOLDER, commandUrl } from "@w2agent/core";
import chalk from "chalk";
import { escapeControls, toJson } from "../output/json.js";
import { plainText } from "../output/terminal.js";
import {
  type ArgKind,
  hiddenSpellings,
  normalizeSiteUrl,
  printableArg,
  URL_PLACEHOLDER,
} from "./url-credentials.js";

export const EXIT = { ok: 0, operational: 1, usage: 2 } as const;

export type Reason =
  | "unreachable"
  | "blocked"
  | "auth_gated"
  | "rate_limited"
  | "timeout"
  | "unknown_failure"
  | "invalid_url"
  | "invalid_argument"
  | "unknown_guide"
  | "no_platform_detected"
  | "not_a_project"
  | "auth_required"
  | "below_threshold";

interface ReasonInfo {
  userActionRequired: boolean;
  retryable: boolean;
  exitCode: number;
}

export const REASONS: Record<Reason, ReasonInfo> = {
  unreachable: { userActionRequired: false, retryable: true, exitCode: EXIT.operational },
  blocked: { userActionRequired: true, retryable: false, exitCode: EXIT.operational },
  auth_gated: { userActionRequired: true, retryable: false, exitCode: EXIT.operational },
  rate_limited: { userActionRequired: false, retryable: true, exitCode: EXIT.operational },
  timeout: { userActionRequired: false, retryable: true, exitCode: EXIT.operational },
  unknown_failure: { userActionRequired: false, retryable: false, exitCode: EXIT.operational },
  invalid_url: { userActionRequired: false, retryable: false, exitCode: EXIT.usage },
  invalid_argument: { userActionRequired: false, retryable: false, exitCode: EXIT.usage },
  unknown_guide: { userActionRequired: false, retryable: false, exitCode: EXIT.usage },
  no_platform_detected: { userActionRequired: true, retryable: false, exitCode: EXIT.operational },
  not_a_project: { userActionRequired: true, retryable: false, exitCode: EXIT.operational },
  auth_required: { userActionRequired: true, retryable: false, exitCode: EXIT.operational },
  below_threshold: { userActionRequired: false, retryable: false, exitCode: EXIT.operational },
};

export const AGENT_ENV_VARS = ["AI_AGENT", "CLAUDECODE", "CODEX_CI"] as const;

export const API_KEY_PLACEHOLDER = "<api-key>";

export function isReason(value: string): value is Reason {
  return Object.hasOwn(REASONS, value);
}

/** An AuditError's kind maps to the same-named reason; anything else is unknown_failure. */
export function reasonOfError(err: unknown): Reason {
  const e = err as { kind?: unknown; name?: unknown } | null;
  const isAuditError = typeof e === "object" && e !== null && e.name === "AuditError";
  return isAuditError && typeof e.kind === "string" && isReason(e.kind)
    ? e.kind
    : "unknown_failure";
}

/** Message for a command that crawls a site and then writes files. */
export function crawlFailure(err: unknown, url: string, prefix: string): string {
  const { message } = err as Error;
  return (err as Error).name === "AuditError"
    ? `No pages could be crawled from ${url} (nothing written). ${message}`
    : `${prefix}: ${message}`;
}

export function currentArgv(): string[] {
  return ["w2agent", ...process.argv.slice(2)];
}

// Text for sh, zsh, cmd.exe and PowerShell alike. A comma separates the names in --format and
// --sections. Quotes would not help: cmd.exe does not read '…' as quotes.
const COMMAND_SAFE_ARG = /^[\w./:+-][\w./:=,+-]*$/;
const FULL_URL_FLAGS = ["--a2a-endpoint", "--mcp-endpoint", "--site-url"];

/**
 * A pasteable `npx w2agent ...` line for an argv that starts with "w2agent". It holds no character
 * that a shell acts on: a value with one becomes a placeholder, and so does a secret, because
 * output lands in logs.
 */
export function npxCommand(argv: readonly string[]): string {
  const args = argvValues(argv).map(({ prefix, value, secret, kind, option }, index) => {
    const arg = `${prefix}${value}`;
    if (secret || arg.search(W2AGENT_TOKEN) !== -1) return "YOUR_API_KEY";
    // The first two are "w2agent" and the command name.
    const isSite = index > 1 && option === "" && !value.startsWith("-");
    if (isSite || FULL_URL_FLAGS.includes(option)) {
      const hidden = printableArg(value, kind) !== value;
      return prefix + (hidden ? COMMAND_URL_PLACEHOLDER : commandUrl(normalizeSiteUrl(value)));
    }
    // Node reads C:/dir as C:\\dir, and a POSIX shell drops the backslashes.
    const text = kind === "path" && /^[a-z]:\\/i.test(value) ? value.replaceAll("\\", "/") : value;
    if (printableArg(value, kind) === value && COMMAND_SAFE_ARG.test(prefix + text)) {
      return prefix + text;
    }
    const safePrefix = COMMAND_SAFE_ARG.test(prefix) ? prefix : "";
    if (kind === "path") return `${safePrefix}./your-folder`;
    return safePrefix + (option === "--allow-host" ? "your-site.example" : "YOUR_VALUE");
  });
  return ["npx", ...args].join(" ");
}

const SECRET_FLAGS = ["--api-key", "--token"];
// Every option that takes a value, except the secret ones. An unknown value is read as a URL.
const FLAG_KINDS: Record<string, ArgKind> = {
  "-o": "path",
  "--output": "path",
  "--project-dir": "path",
  "-c": "text",
  "--category": "text",
  "-d": "text",
  "--depth": "text",
  "-f": "text",
  "--format": "text",
  "-m": "text",
  "--max-pages": "text",
  "-p": "text",
  "--platform": "text",
  "-s": "text",
  "--sections": "text",
  "--self-host": "text",
  "--threshold": "text",
  "--timeout": "text",
  "--a2a-endpoint": "url",
  "--allow-host": "url",
  "--mcp-endpoint": "url",
  "--site-url": "url",
  "--slug": "url",
};
const W2AGENT_TOKEN = /w2(?:a|wh)_[A-Za-z0-9_-]{5,}/g;

interface ArgvValue {
  /** `--flag=` for a joined value, otherwise "". */
  prefix: string;
  value: string;
  secret: boolean;
  kind: ArgKind;
  /** The option that takes this value, or "" for an argument of its own. */
  option: string;
}

function flagKind(flag: string): ArgKind | undefined {
  return Object.hasOwn(FLAG_KINDS, flag) ? FLAG_KINDS[flag] : undefined;
}

function argvValues(argv: readonly string[]): ArgvValue[] {
  let flag = "";
  let ended = false;
  return argv.map((arg) => {
    const previous = flag;
    flag = "";
    const afterSecret = SECRET_FLAGS.includes(previous);
    // `--flag=value`, `-flag=value`, `-fvalue`, and dashes in front of a URL.
    const joined =
      arg.match(/^(--?[\w.-]+)=([\s\S]*)$/) ??
      arg.match(/^(-[a-z])([^-][\s\S]*)$/i) ??
      arg.match(/^(--?)(?=[^-])([\s\S]*[@%:\\][\s\S]*)$/);
    // Commander takes the argument after an option as its value, even one that looks like a flag.
    if (joined && (previous === "" || SECRET_FLAGS.includes(joined[1]))) {
      return {
        prefix: arg.slice(0, arg.length - joined[2].length),
        value: joined[2],
        secret: afterSecret || SECRET_FLAGS.includes(joined[1]),
        kind: (!ended && flagKind(joined[1])) || "url",
        option: joined[1],
      };
    }
    if (arg === "--" && previous === "") ended = true;
    else if (
      !afterSecret &&
      (SECRET_FLAGS.includes(arg) || (!ended && previous === "" && flagKind(arg)))
    ) {
      flag = arg;
    }
    return {
      prefix: "",
      value: arg,
      secret: afterSecret,
      kind: flagKind(previous) ?? "url",
      option: previous,
    };
  });
}

/** Replaces API keys, tokens and URLs that may hold credentials with placeholders. */
export function redactArgv(argv: readonly string[]): string[] {
  return argvValues(argv).map(({ prefix, value, secret, kind }) =>
    secret
      ? `${prefix}${API_KEY_PLACEHOLDER}`
      : `${prefix}${printableArg(value, kind)}`.replace(W2AGENT_TOKEN, API_KEY_PLACEHOLDER),
  );
}

interface Secret {
  text: string;
  placeholder: string;
}

/** Every secret in an argv, for the output scrubbers: API keys, tokens and hidden URLs. */
export function argvSecrets(argv: readonly string[]): Secret[] {
  const tokens = argv.flatMap((arg) => arg.match(W2AGENT_TOKEN) ?? []);
  return (
    [
      ...[...apiKeyValues(argv), ...tokens].map((text) => ({
        text,
        placeholder: API_KEY_PLACEHOLDER,
      })),
      ...argvValues(argv).flatMap(({ value, secret, kind }) =>
        secret
          ? []
          : hiddenSpellings(value, kind).map((text) => ({ text, placeholder: URL_PLACEHOLDER })),
      ),
    ]
      // Some messages quote a value with JSON.stringify, and a report in JSON has more escapes.
      // Text for a terminal has no control characters.
      .flatMap((secret) => {
        const quoted = JSON.stringify(secret.text);
        const spellings = [quoted, escapeControls(quoted)].map((text) => text.slice(1, -1));
        const raw = [secret.text, ...spellings];
        const plain = raw.flatMap((text) => [plainText(text), plainText(text, true)]);
        const texts = new Set([...raw, ...plain].filter(Boolean));
        return [...texts].map((text) => ({ ...secret, text }));
      })
      .sort((a, b) => b.text.length - a.text.length)
  );
}

export function apiKeyValues(argv: readonly string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "--api-key" || arg === "--token") && i + 1 < argv.length) values.push(argv[i + 1]);
    else if (arg.startsWith("--api-key=")) values.push(arg.slice("--api-key=".length));
    else if (arg.startsWith("--token=")) values.push(arg.slice("--token=".length));
  }
  // Shorter values would also match ordinary words in a message.
  return values.filter((v) => v.length >= 5).sort((a, b) => b.length - a.length);
}

interface SecretPattern {
  re: RegExp;
  placeholder: string;
}

function secretPatterns(secrets: readonly (string | Secret)[]): SecretPattern[] {
  return secrets.map((secret) => {
    const { text, placeholder } =
      typeof secret === "string" ? { text: secret, placeholder: API_KEY_PLACEHOLDER } : secret;
    return { re: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), placeholder };
  });
}

function scrubText(text: string, patterns: readonly SecretPattern[]): string {
  let out = text;
  for (const { re, placeholder } of patterns) out = out.replace(re, placeholder);
  return out;
}

/** Replaces secret values (any case) in the string leaves of a document, leaving keys and other types alone. */
export function redactDocument<T>(doc: T, secrets: readonly (string | Secret)[]): T {
  if (secrets.length === 0) return doc;
  const patterns = secretPatterns(secrets);
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrubText(value, patterns);
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  return walk(doc) as T;
}

export function redactMessage(message: string, secrets: readonly (string | Secret)[] = []): string {
  const text = scrubText(message, secretPatterns(secrets));
  return text
    .replace(/--(api-key|token)([= ])\S+/g, `--$1$2${API_KEY_PLACEHOLDER}`)
    .replace(/w2a_[A-Za-z0-9_-]+/g, API_KEY_PLACEHOLDER);
}

type WritableLike = { write: (...args: never[]) => boolean };

/**
 * Replaces the exact secret values from argv in everything written to the
 * given streams, so no code path (console, ora, a direct write) can print one.
 * Does nothing when there is no secret.
 */
export function installOutputRedaction(
  secrets: readonly (string | Secret)[],
  streams: readonly WritableLike[] = [process.stdout, process.stderr],
): void {
  if (secrets.length === 0) return;
  const patterns = secretPatterns(secrets);
  const scrub = (text: string): string => scrubText(text, patterns);
  for (const stream of streams) {
    const original = stream.write as unknown as (...args: unknown[]) => boolean;
    const bound = original.bind(stream);
    (stream as unknown as { write: (...args: unknown[]) => boolean }).write = (
      chunk: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof chunk === "string") return bound(scrub(chunk), ...rest);
      if (chunk instanceof Uint8Array) {
        const text = Buffer.from(chunk).toString("utf-8");
        const scrubbed = scrub(text);
        if (scrubbed !== text) return bound(scrubbed, ...rest.filter((r) => typeof r !== "string"));
      }
      return bound(chunk, ...rest);
    };
  }
}

/** Adds flags to an argv, ahead of a `--` terminator when there is one. */
export function insertFlags(argv: readonly string[], flags: readonly string[]): string[] {
  const end = argv.indexOf("--");
  return end === -1 ? [...argv, ...flags] : [...argv.slice(0, end), ...flags, ...argv.slice(end)];
}

export function sanitizeNext(
  next: readonly (readonly string[])[],
  failingArgv: readonly string[],
): string[][] {
  const failing = JSON.stringify(redactArgv(failingArgv));
  return next
    .map((entry) => redactArgv(entry))
    .filter((entry) => JSON.stringify(entry) !== failing);
}

export interface Failure {
  reason: Reason;
  message: string;
  next?: readonly (readonly string[])[];
  changes?: readonly unknown[];
  postInstallSteps?: readonly string[];
}

export interface ErrorEnvelope {
  ok: false;
  error: {
    reason: Reason;
    message: string;
    userActionRequired: boolean;
    retryable: boolean;
    next: string[][];
    changes?: unknown[];
    postInstallSteps?: string[];
  };
}

export function buildErrorEnvelope(
  failure: Failure,
  failingArgv: readonly string[],
): ErrorEnvelope {
  const info = REASONS[failure.reason];
  return {
    ok: false,
    error: {
      reason: failure.reason,
      message: redactMessage(failure.message, argvSecrets(failingArgv)),
      userActionRequired: info.userActionRequired,
      retryable: info.retryable,
      next: sanitizeNext(failure.next ?? [], failingArgv),
      ...(failure.changes ? { changes: [...failure.changes] } : {}),
      ...(failure.postInstallSteps ? { postInstallSteps: [...failure.postInstallSteps] } : {}),
    },
  };
}

export function argvHasJson(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).includes("--json");
}

export function jsonRequested(): boolean {
  return argvHasJson(process.argv.slice(2));
}

export function loginRequiresApiKey(
  env: Record<string, string | undefined>,
  stdinIsTTY: boolean | undefined,
): boolean {
  if (!stdinIsTTY) return true;
  return AGENT_ENV_VARS.some((name) => (env[name] ?? "") !== "");
}

type ConsoleLike = Pick<Console, "log" | "info" | "warn" | "debug" | "error">;

export interface JsonMode {
  emit(doc: unknown): Promise<void>;
  restore(): void;
}

/**
 * Routes incidental console output to stderr and holds stdout for the one
 * final document. Colour is off so stderr text stays plain.
 */
export function enterJsonMode(target: ConsoleLike = console): JsonMode {
  const saved = {
    log: target.log,
    info: target.info,
    warn: target.warn,
    debug: target.debug,
  };
  const toStderr = (...args: unknown[]) => target.error(...args);
  target.log = toStderr;
  target.info = toStderr;
  target.warn = toStderr;
  target.debug = toStderr;
  const savedLevel = chalk.level;
  chalk.level = 0;
  return {
    emit(doc) {
      const secrets = argvSecrets(currentArgv());
      let text: string;
      if (typeof doc !== "string") {
        text = toJson(redactDocument(doc, secrets));
      } else if (secrets.length === 0) {
        text = escapeControls(doc);
      } else {
        try {
          text = toJson(redactDocument(JSON.parse(doc) as unknown, secrets));
        } catch {
          text = escapeControls(redactMessage(doc, secrets));
        }
      }
      return new Promise((resolve) => {
        process.stdout.write(`${text}\n`, () => resolve());
      });
    },
    restore() {
      Object.assign(target, saved);
      chalk.level = savedLevel;
    },
  };
}

/**
 * Reports a failure and sets the exit code; the caller returns afterwards so
 * stdout drains before the process ends. Under --json stdout carries only the
 * envelope; otherwise the message goes to stderr.
 */
export async function failWith(
  json: JsonMode | undefined,
  failure: Failure,
  failingArgv: readonly string[] = currentArgv(),
  human: string = failure.message,
): Promise<void> {
  process.exitCode = REASONS[failure.reason].exitCode;
  if (json) {
    await json.emit(buildErrorEnvelope(failure, failingArgv));
  } else {
    console.error(human);
  }
}
