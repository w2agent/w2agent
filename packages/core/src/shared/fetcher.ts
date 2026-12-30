import {
  CHALLENGE_BODY_PREFIX_BYTES,
  classifyHomepage,
  type FetchFailure,
  fetchFailureKind,
} from "../audit/errors.js";
import { type ChallengeVendor, detectChallenge } from "../audit/shared/challenge.js";
import type { AuditOptions, FetchedPage } from "../audit/types.js";
import { connectionFetch, TargetNotAllowedError } from "./connection.js";
import { currentDeadline, isPast } from "./deadline.js";

export { TargetNotAllowedError };

export const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_TEXT_BYTES = 1 * 1024 * 1024; // 1 MB
/** For the whole body, after the headers. A server that sends a byte now and then must not hold a run. */
export const MIN_BODY_TIMEOUT_MS = 30_000;

export async function readBodyCapped(response: Response, maxBytes: number): Promise<string> {
  return (await readBodyCappedDetailed(response, maxBytes)).text;
}

export async function readBodyCappedDetailed(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { text: await response.text(), truncated: false };

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done || !value) break;

      // At exactly maxBytes the next non-empty chunk (if any) decides truncation.
      const space = maxBytes - total;
      if (value.length > space) {
        chunks.push(value.slice(0, space));
        total += space;
        truncated = true;
        break;
      }

      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.length;
  }
  return { text: new TextDecoder().decode(buf), truncated };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type IsAllowedTarget = NonNullable<AuditOptions["isAllowedTarget"]>;

const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const CROSS_ORIGIN_STRIPPED_HEADERS = ["authorization", "cookie", "proxy-authorization"];
const BODY_HEADERS = [
  "content-type",
  "content-length",
  "content-encoding",
  "content-language",
  "content-location",
];

/** Unlike `new Headers`, this keeps the case of the other names, as they are sent. */
function withoutHeaders(
  headers: NonNullable<RequestInit["headers"]>,
  names: string[],
): RequestInit["headers"] {
  const isKept = ([name]: string[]) => !names.includes(name.toLowerCase());
  return Symbol.iterator in headers
    ? ([...headers].filter(isKept) as [string, string][])
    : (Object.fromEntries(Object.entries(headers).filter(isKept)) as Record<string, string>);
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** How long a request after the deadline of the run waits before it is refused. */
const LATE_REFUSAL_MS = 1_000;

/**
 * A refusal also ends the retries of a request. It waits, because it could otherwise reach a check as
 * an answer of the site before the run ends.
 */
async function assertInTime(url: string, signal: AbortSignal | null | undefined): Promise<void> {
  if (!isPast(currentDeadline())) return;
  await untilAborted(sleep(LATE_REFUSAL_MS), signal);
  throw new TargetNotAllowedError(url, "the time of the run is over");
}

async function assertAllowedTarget(
  url: string,
  isAllowedTarget: IsAllowedTarget | undefined,
  signal: AbortSignal | null | undefined,
): Promise<void> {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new TargetNotAllowedError(url, "invalid URL");
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new TargetNotAllowedError(url, `unsupported protocol ${protocol}`);
  }
  await assertInTime(url, signal);
  if (!isAllowedTarget) return;
  const verdict = Promise.resolve()
    .then(() => isAllowedTarget(url))
    .then(
      (allowed) => allowed === true,
      () => false,
    );
  // A hook slower than the caller's timeout must abort like a slow fetch would.
  const allowed = await untilAborted(verdict, signal);
  if (!allowed) throw new TargetNotAllowedError(url, "refused by isAllowedTarget");
  // The hook can take until after the deadline.
  await assertInTime(url, signal);
}

/**
 * `fetch` with the checks of `isAllowedTarget`, on the engine's own connections. Give a body as a
 * string or as bytes, not as `FormData`. The `Response` is not an instance of the global one.
 */
export async function guardedFetch(
  url: string,
  init: RequestInit = {},
  isAllowedTarget?: IsAllowedTarget,
): Promise<Response> {
  if (!isAllowedTarget && currentDeadline() === undefined) return connectionFetch(url, init);

  await assertAllowedTarget(url, isAllowedTarget, init.signal);
  if ((init.redirect ?? "follow") !== "follow") {
    return connectionFetch(url, init, isAllowedTarget);
  }

  let current = url;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  let headers = init.headers;
  let redirects = 0;

  while (true) {
    const response = await connectionFetch(
      current,
      { ...init, method, body, headers, redirect: "manual" },
      isAllowedTarget,
    );
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;

    await response.body?.cancel().catch(() => {});

    if (redirects >= MAX_REDIRECTS) {
      throw new TargetNotAllowedError(current, `more than ${MAX_REDIRECTS} redirects`);
    }
    redirects++;

    let next: string;
    try {
      next = new URL(location, current).href;
    } catch {
      throw new TargetNotAllowedError(location, "invalid redirect Location");
    }
    await assertAllowedTarget(next, isAllowedTarget, init.signal);

    const stripped: string[] = [];
    if (new URL(next).origin !== new URL(current).origin) {
      stripped.push(...CROSS_ORIGIN_STRIPPED_HEADERS);
    }
    if (
      ((response.status === 301 || response.status === 302) && method === "POST") ||
      (response.status === 303 && method !== "GET" && method !== "HEAD")
    ) {
      method = "GET";
      body = undefined;
      stripped.push(...BODY_HEADERS);
    }
    if (stripped.length > 0 && headers !== undefined) {
      headers = withoutHeaders(headers, stripped);
    }
    current = next;
  }
}

/**
 * Out-param filled in when `retryableFetch` gives up. `status` keeps its
 * original meaning — the retry-exhausted status, 0 when no response arrived —
 * and now also carries the thrown cause and a detected anti-bot challenge.
 */
export interface FetchFailureReport {
  status: number;
  cause?: string;
  challenge?: { vendor: ChallengeVendor; signal: string };
}

/**
 * Prefix read for fingerprinting only: a stream that errors mid-read keeps the
 * bytes already received, because a challenge marker in the first chunk is still
 * a challenge. Deliberately separate from `readBodyCappedDetailed`, whose
 * all-or-nothing semantics other callers rely on.
 */
async function readPrefixLenient(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  try {
    reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const space = maxBytes - total;
      if (value.length >= space) {
        chunks.push(value.slice(0, space));
        total += space;
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch {
    // keep what arrived before the stream failed
  } finally {
    reader?.cancel().catch(() => {});
  }

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(buf);
}

export function causeOf(err: unknown): string | undefined {
  // DOMException carries a numeric legacy `code`, so read its name directly.
  if (err instanceof DOMException) return err.name;
  if (typeof err !== "object" || err === null) return undefined;
  const e = err as { name?: unknown; code?: unknown; cause?: unknown };
  // undici reports ENOTFOUND / ECONNREFUSED / TLS codes on `err.cause`, not on
  // the TypeError itself.
  const nested = (e.cause as { code?: unknown } | undefined)?.code;
  for (const candidate of [nested, e.code, e.name]) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

async function retryableFetch(
  url: string,
  init: Omit<RequestInit, "signal">,
  timeout: number,
  isAllowedTarget?: IsAllowedTarget,
  exhausted?: FetchFailureReport,
): Promise<Response | null> {
  const MAX_RETRIES = 3;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await guardedFetch(
        url,
        { ...init, signal: controller.signal },
        isAllowedTarget,
      );

      // Non-retryable status: return immediately (includes 2xx, 3xx, 4xx except 429, 5xx except 503)
      if (response.status !== 429 && response.status !== 503) {
        return response;
      }

      // A challenge is not transient (§4.3): fingerprint it before spending a
      // retry. Reading the prefix consumes the body, so a matched response is
      // never handed back — the caller reads it off `exhausted` instead.
      const prefix = await readPrefixLenient(response, CHALLENGE_BODY_PREFIX_BYTES);
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      const challenge = detectChallenge(response.status, responseHeaders, prefix);
      if (challenge) {
        if (exhausted) {
          exhausted.status = response.status;
          exhausted.challenge = challenge;
        }
        await response.body?.cancel().catch(() => {});
        return null;
      }

      // Retryable status — if no retries left, discard body and return null
      if (attempt >= MAX_RETRIES) {
        if (exhausted) exhausted.status = response.status;
        await response.body?.cancel().catch(() => {});
        return null;
      }

      // Calculate backoff delay
      let delayMs = 500 * 2 ** attempt; // 500ms, 1000ms, 2000ms
      if (response.status === 429) {
        const retryAfterHeader = response.headers.get("retry-after");
        if (retryAfterHeader) {
          const seconds = Number(retryAfterHeader);
          const retryAfterMs = Number.isFinite(seconds)
            ? seconds * 1000
            : Date.parse(retryAfterHeader) - Date.now();
          if (retryAfterMs > 0 && retryAfterMs <= 30_000) {
            delayMs = retryAfterMs;
          }
        }
      }

      await response.body?.cancel().catch(() => {});
      await sleep(delayMs);
    } catch (err) {
      // Only retry timeouts. TypeError (DNS fail, ECONNREFUSED, host unreachable)
      // almost never recovers on retry and burns ~4× timeout for nothing.
      const isRetryable = err instanceof DOMException && err.name === "AbortError";

      if (!isRetryable || attempt >= MAX_RETRIES) {
        if (exhausted) exhausted.cause = causeOf(err);
        return null; // exhausted or non-retryable — callers treat null as failure
      }

      await sleep(500 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }

  return null;
}

function failureFromDetail(detail: Partial<FetchFailureReport>): FetchFailure {
  return {
    kind: fetchFailureKind(detail),
    ...(detail.status !== undefined && detail.status > 0 ? { status: detail.status } : {}),
    ...(detail.cause ? { cause: detail.cause } : {}),
    ...(detail.challenge ? { challenge: detail.challenge } : {}),
  };
}

/** Body unreadable: reuse the one D-2 table on the status and headers we have. */
function failureFromHeaders(response: Response, url: string): FetchFailure {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  const classified = classifyHomepage(
    { url, status: response.status, html: "", headers, responseTime: 0 },
    url,
  );
  if (!classified) return { kind: "unreachable", cause: "body-read-failed" };
  const { status, vendor, signal } = classified.evidence;
  return {
    kind: classified.kind,
    ...(status !== undefined ? { status } : {}),
    ...(vendor && signal ? { challenge: { vendor, signal } } : {}),
    cause: "body-read-failed",
  };
}

/** The body as far as `maxBytes`, or null when it cannot be read or takes too long. */
async function readBodyInTime(
  response: Response,
  maxBytes: number,
  timeout: number,
): Promise<{ text: string; truncated: boolean } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(timeout, MIN_BODY_TIMEOUT_MS));
  try {
    return await readBodyCappedDetailed(response, maxBytes, controller.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPage(
  url: string,
  options: Pick<AuditOptions, "timeout" | "userAgent" | "isAllowedTarget">,
): Promise<FetchedPage> {
  const start = Date.now();

  const failure: FetchFailureReport = { status: 0 };
  const response = await retryableFetch(
    url,
    {
      headers: {
        "User-Agent": options.userAgent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      redirect: "follow",
    },
    options.timeout,
    options.isAllowedTarget,
    failure,
  );

  const body = response ? await readBodyInTime(response, MAX_HTML_BYTES, options.timeout) : null;
  if (!response || body === null) {
    // A body that fails to read still leaves decisive headers (cf-mitigated,
    // WWW-Authenticate) and a status, so classify from those instead of calling
    // a challenge "unreachable". `status` stays 0 either way, so a 200 whose
    // body errored is never mistaken for a scorable page.
    const fetchFailure: FetchFailure = response
      ? failureFromHeaders(response, url)
      : failureFromDetail(failure);
    return {
      url,
      status: 0,
      html: "",
      headers: {},
      responseTime: Date.now() - start,
      fetchFailure,
    };
  }

  const responseTime = Date.now() - start;
  // `response.url` never has a fragment.
  const requested = new URL(url);
  requested.hash = "";

  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  return {
    url,
    status: response.status,
    html: body.text,
    headers,
    responseTime,
    ...(body.truncated ? { htmlTruncated: true } : {}),
    ...(response.url && response.url !== requested.href ? { finalUrl: response.url } : {}),
  };
}

/**
 * No answer, one that says to try later, or the challenge of a bot wall: it tells nothing about
 * whether the page still exists.
 */
export function isUnanswered(
  page: Pick<FetchedPage, "status" | "fetchFailure"> &
    Partial<Pick<FetchedPage, "headers" | "html">>,
): boolean {
  if (page.fetchFailure?.challenge) return true;
  const bodyPrefix = page.html?.slice(0, CHALLENGE_BODY_PREFIX_BYTES) ?? "";
  if (page.status >= 400 && detectChallenge(page.status, page.headers ?? {}, bodyPrefix)) {
    return true;
  }
  const status = page.status || page.fetchFailure?.status || 0;
  if (status === 408 || status === 429 || status >= 500) return true;
  return page.status === 0 && status < 400;
}

export async function fetchText(
  url: string,
  options: Pick<AuditOptions, "timeout" | "userAgent" | "isAllowedTarget">,
  request: { accept?: string; retriesExhausted?: FetchFailureReport } = {},
): Promise<{ text: string; status: number; contentType: string; url: string } | null> {
  const response = await retryableFetch(
    url,
    {
      headers: {
        "User-Agent": options.userAgent,
        ...(request.accept ? { Accept: request.accept } : {}),
      },
      redirect: "follow",
    },
    options.timeout,
    options.isAllowedTarget,
    request.retriesExhausted,
  );

  if (!response) return null;

  const body = await readBodyInTime(response, MAX_TEXT_BYTES, options.timeout);
  if (body === null) return null;
  return {
    text: body.text,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    url: response.url || url,
  };
}
