import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { type AuditOptions, CATEGORY_CONFIG, type CategoryId } from "../audit/types.js";

export interface W2AgentConfig {
  audit?: {
    maxPages?: number;
    timeout?: number;
    categories?: CategoryId[];
    verbose?: boolean;
    userAgent?: string;
  };
}

export function loadConfig(dir: string = process.cwd()): W2AgentConfig | null {
  const names = ["w2agent.config.yaml", "w2agent.config.yml", ".w2agent.yaml"];
  for (const name of names) {
    try {
      const content = readFileSync(resolve(dir, name), "utf-8");
      // A warning would print the line of the file with its control characters.
      return YAML.parse(content, { logLevel: "error" }) as W2AgentConfig;
    } catch {}
  }
  return null;
}

type AuditConfig = NonNullable<W2AgentConfig["audit"]>;

const isPositiveInteger = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;

/** The keys that a file may set. A project must not set the others, such as `prefetchedPages`. */
const AUDIT_KEYS: { [Key in keyof AuditConfig]-?: (value: unknown) => boolean } = {
  maxPages: isPositiveInteger,
  timeout: isPositiveInteger,
  categories: (value) =>
    Array.isArray(value) &&
    value.every((id) => typeof id === "string" && Object.hasOwn(CATEGORY_CONFIG, id)),
  verbose: (value) => typeof value === "boolean",
  // The characters of a header value.
  userAgent: (value) => typeof value === "string" && /^[\x20-\x7e]+$/.test(value),
};

function readAuditConfig(config: unknown): { audit: AuditConfig; ignored: string[] } {
  const source: unknown = (config as { audit?: unknown } | null | undefined)?.audit ?? {};
  if (typeof source !== "object" || Array.isArray(source)) return { audit: {}, ignored: ["audit"] };
  const isUsable = ([key, value]: [string, unknown]) =>
    Object.hasOwn(AUDIT_KEYS, key) && AUDIT_KEYS[key as keyof AuditConfig](value);
  const entries = Object.entries(source as object);
  return {
    audit: Object.fromEntries(entries.filter(isUsable)),
    ignored: entries.filter((entry) => !isUsable(entry)).map(([key]) => `audit.${key}`),
  };
}

/** The keys of the audit section that have no effect: an unknown name or a value of a wrong type. */
export function ignoredConfigKeys(config: W2AgentConfig | null): string[] {
  return readAuditConfig(config).ignored;
}

export function mergeConfigWithOptions(
  config: W2AgentConfig | null,
  cliOptions: Partial<AuditOptions>,
): Partial<AuditOptions> {
  return { ...readAuditConfig(config).audit, ...cliOptions };
}
