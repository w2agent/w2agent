import { randomUUID } from "node:crypto";
import { discoverPages } from "../crawl/discovery.js";
import { selectPages } from "../crawl/strategy.js";
import { before, isPast, pagesEnd, silentAfter } from "../shared/deadline.js";
import { fetchPage, fetchText, guardedFetch, isUnanswered } from "../shared/fetcher.js";
import { elementRanges, rootElementName } from "../shared/html-scan.js";
import { probeOpenAPIPaths } from "../shared/openapi.js";
import { parseRobots } from "../shared/robots.js";
import { stripWww } from "../shared/url-policy.js";
import { auditError, CHALLENGE_BODY_PREFIX_BYTES, classifyHomepage } from "./errors.js";
import { BOT_TOKENS } from "./shared/bot-tokens.js";
import { detectChallenge } from "./shared/challenge.js";
import { findDeclaredOpenapi, lazyBudget, withGuard } from "./shared/declared.js";
import { isComparableControl } from "./shared/edge-evidence.js";
import { isJsonContentType, mediaTypeEssence } from "./shared/json.js";
import { type McpMissed, probeMcpEndpoint } from "./shared/mcp-probe.js";
import { findDeclaredMcp } from "./shared/server-card.js";
import type {
  AuditOptions,
  EdgeProbePage,
  FetchedPage,
  MultiUaResponse,
  SiteMetadata,
} from "./types.js";
import { AUDIT_CRAWL_PROFILE } from "./types.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function uaFor(token: string): string {
  const ua = BOT_TOKENS.find((b) => b.token === token)?.uaString;
  if (!ua) throw new Error(`No documented UA string for ${token} in BOT_TOKENS`);
  return ua;
}

/**
 * The tokens backing a *scored* `reach-*` check (weight 0.5, `checks/reach.ts`),
 * pinned by position and by key.
 *
 * Position is part of what those checks measure: the homepage agent loop is
 * budget-gated per fetch, so a token's place in the queue decides whether it is
 * measured at all on a slow site. Reordering them silently moves which check
 * reports `unmeasured` — a scored move with no rubric event behind it. Their
 * keys are literals for the same reason: derived from `vendor` they would
 * follow a registry typo (`"OpenAI "` → `"openai "`) and zero a scored check
 * with no throw anywhere.
 */
const SCORED_AGENT_TOKENS: readonly { key: string; token: string }[] = [
  { key: "openai", token: "ChatGPT-User" },
  { key: "perplexity", token: "Perplexity-User" },
  { key: "google", token: "Google-Agent" },
];

/**
 * The scored head, then every other documented agent (`purpose: "user"`) token
 * the registry publishes a UA string for, in registry order. The tail is
 * derived, so a new token in `BOT_TOKENS` is probed on the homepage with no
 * edit here (§3 D-5) — it simply queues behind the scored three. Claude-User
 * has no published UA string and is therefore absent, reported as `notProbed`.
 *
 * A derived entry is keyed by its own token: the token is the registry's unique
 * identity, so it needs no normalising and cannot collide through a vendor
 * string. `key` is only ever a `Record` key in `metadata.multiUaResponses`.
 */
export const AGENT_UAS: readonly { key: string; token: string; ua: string }[] = [
  ...SCORED_AGENT_TOKENS.map(({ key, token }) => ({ key, token, ua: uaFor(token) })),
  ...BOT_TOKENS.filter(
    (b) =>
      b.purpose === "user" && b.uaString && !SCORED_AGENT_TOKENS.some((s) => s.token === b.token),
  ).map((b) => ({ key: b.token, token: b.token, ua: b.uaString as string })),
];

// Two entries sharing a key would overwrite each other in `responses`, and the
// reach check reading that key would report the wrong token's result. Only a
// duplicate registry token, or a token named after a pinned key, can trip this
// — not the "add a documented agent" edit G3 exists to make easy.
{
  const seen = new Set<string>();
  for (const { key, token } of AGENT_UAS) {
    if (seen.has(key)) {
      throw new Error(`Duplicate agent UA key ${key} in BOT_TOKENS (${token})`);
    }
    seen.add(key);
  }
}

/**
 * How many of `AGENT_UAS`, from the front of the queue, also probe the extra
 * key pages — exactly the scored three, which is the set §3 D-5 names. The
 * homepage is probed under all of them; extra pages stay at three because
 * the pass runs on a `min(timeout*3, 15s)` wall-clock budget and six UAs across
 * three pages would convert budget pressure into more `budget-skipped` results
 * (§3 D-5).
 */
export const EDGE_EXTRA_PAGE_TOKENS = 3;

/** The single list both extra-page sites use, so they cannot drift apart. */
const EXTRA_PAGE_UAS = AGENT_UAS.slice(0, EDGE_EXTRA_PAGE_TOKENS);

/** Body bytes counted per agent-UA fetch before the stream is cancelled. */
const MULTI_UA_BODY_CAP = 64 * 1024;

/** Extra key pages probed beyond the homepage, on top of `homepage + 2 = 3`. */
const EDGE_EXTRA_PAGES = 2;

function edgeHeaders(headers: Headers): MultiUaResponse["headers"] {
  const cfMitigated = headers.get("cf-mitigated");
  const server = headers.get("server");
  const retryAfter = headers.get("retry-after");
  return {
    ...(cfMitigated !== null ? { cfMitigated } : {}),
    ...(server !== null ? { server } : {}),
    ...(retryAfter !== null ? { retryAfter } : {}),
  };
}

function loweredHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function budgetSkipped(url: string, token: string): MultiUaResponse {
  return {
    token,
    url,
    status: 0,
    contentLength: 0,
    finalUrl: url,
    reachable: false,
    outcome: "budget-skipped",
    headers: {},
  };
}

async function fetchUnderUa(
  url: string,
  token: string,
  ua: string,
  options: AuditOptions,
): Promise<MultiUaResponse> {
  // Declared outside the try so a body-read error can still report the status,
  // headers and challenge the response already carried (slice 1's lesson: a
  // read failure must not erase decisive evidence).
  let seen: { status: number; headers: Headers } | undefined;
  let contentLength = 0;
  const prefix: Uint8Array[] = [];
  let prefixLength = 0;
  try {
    const res = await guardedFetch(
      url,
      {
        headers: { "User-Agent": ua },
        signal: AbortSignal.timeout(options.timeout ?? 5000),
      },
      options.isAllowedTarget,
    );
    seen = { status: res.status, headers: res.headers };
    if (res.body) {
      const reader = res.body.getReader();
      const cap = MULTI_UA_BODY_CAP;
      while (true) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        contentLength += value.length;
        if (prefixLength < CHALLENGE_BODY_PREFIX_BYTES) {
          const take = Math.min(value.length, CHALLENGE_BODY_PREFIX_BYTES - prefixLength);
          prefix.push(value.subarray(0, take));
          prefixLength += take;
        }
        if (contentLength >= cap) {
          await reader.cancel();
          break;
        }
      }
    }
    const bodyPrefix =
      prefixLength > 0 ? new TextDecoder().decode(concat(prefix, prefixLength)) : "";
    const challenge = detectChallenge(res.status, loweredHeaders(res.headers), bodyPrefix);
    return {
      token,
      url,
      status: res.status,
      contentLength,
      finalUrl: res.url,
      reachable: res.status >= 200 && res.status < 300 && contentLength > 0,
      outcome: "ok",
      headers: edgeHeaders(res.headers),
      ...(challenge ? { challenge } : {}),
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    const bodyPrefix =
      prefixLength > 0 ? new TextDecoder().decode(concat(prefix, prefixLength)) : "";
    const challenge = seen
      ? detectChallenge(seen.status, loweredHeaders(seen.headers), bodyPrefix)
      : undefined;
    return {
      // The reach-* surface is unchanged: the fetch did not answer.
      token,
      url,
      status: 0,
      contentLength: 0,
      finalUrl: url,
      reachable: false,
      outcome: isTimeout ? "timeout" : "fetch-error",
      // Edge-only evidence retained from whatever did arrive.
      headers: seen ? edgeHeaders(seen.headers) : {},
      ...(challenge ? { challenge } : {}),
      ...(seen ? { observedStatus: seen.status } : {}),
    };
  }
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Token marking a result fetched under our own declared crawler UA. */
const CONTROL_TOKEN = "control";

/**
 * Control fetch for a probed page — homepage included: a single shot under our
 * declared crawler UA, through the very same reader as the agent fetches, so
 * the control is fingerprinted for challenges on one code path.
 *
 * Deliberately NOT `fetchPage` — it retries 429/503 with backoff, so a flaky
 * host would give control "200 after retry" against an agent's "503 first shot"
 * and the comparison would report a block that isn't one.
 */
function controlFetch(url: string, options: AuditOptions): Promise<MultiUaResponse> {
  return fetchUnderUa(url, CONTROL_TOKEN, options.userAgent, options);
}

export async function fetchUnderUas(
  homepageUrl: string,
  options: AuditOptions,
  opts: { extraPages?: string[] } = {},
): Promise<{ responses: Record<string, MultiUaResponse>; edgeProbe: EdgeProbePage[] }> {
  const responses: Record<string, MultiUaResponse> = {};
  // Wall-clock budget for the entire multi-UA pass, homepage and extra pages
  // alike. Checked *before* each gated fetch, so the last agent fetch can start
  // just under the budget and still run a full options.timeout; the homepage
  // control that follows is not gated at all, so it adds one more timeout plus
  // one pace. Worst-case overshoot is therefore two per-fetch timeouts plus a
  // pace, i.e. at DEFAULT_OPTIONS.timeout = 10s: 15s (budget) + 10s (last agent
  // fetch) + 0.2s (pace) + 10s (control) ≈ 35s wall clock, against ~25s before
  // the control became its own fetch. /api/audit's maxDuration is 60s.
  const budget = Math.min((options.timeout ?? 5000) * 3, 15000);
  const start = Date.now();
  const overBudget = () => Date.now() - start > budget;

  // Politeness pacing for the fetches this pass *adds* (the controls and the
  // extra-page agent fetches). The homepage agent loop is deliberately unpaced:
  // it feeds `reach-*` and its timing is unchanged. robots `Crawl-delay` is not
  // consulted — a 10 s delay would budget-skip the whole pass.
  const pace = options.requestDelay ?? 200;
  const paced = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (pace > 0) await sleep(pace);
    return fn();
  };

  for (const { key, token, ua } of AGENT_UAS) {
    responses[key] = overBudget()
      ? budgetSkipped(homepageUrl, token)
      : await fetchUnderUa(homepageUrl, token, ua, options);
  }

  // The homepage control runs AFTER the agent loop, so the agent fetches — the
  // ones `reach-*` reads — keep their exact position in the request sequence
  // under budget pressure. It is not budget-gated: a homepage whose agent loop
  // burned the budget is exactly the case the control has to explain.
  const edgeProbe: EdgeProbePage[] = [
    {
      url: homepageUrl,
      control: await paced(() => controlFetch(homepageUrl, options)),
      // The same objects `multiUaResponses` holds: one source of truth.
      results: AGENT_UAS.map(({ key }) => responses[key]),
    },
  ];

  for (const pageUrl of opts.extraPages ?? []) {
    if (overBudget()) {
      edgeProbe.push({
        url: pageUrl,
        control: budgetSkipped(pageUrl, CONTROL_TOKEN),
        results: EXTRA_PAGE_UAS.map(({ token }) => budgetSkipped(pageUrl, token)),
      });
      continue;
    }
    const control = await paced(() => controlFetch(pageUrl, options));
    const entry: EdgeProbePage = { url: pageUrl, control, results: [] };
    edgeProbe.push(entry);
    // A non-comparable control makes every agent result on this page
    // uninterpretable, so don't spend the requests collecting them.
    if (!isComparableControl(control)) continue;
    for (const { token, ua } of EXTRA_PAGE_UAS) {
      entry.results.push(
        overBudget()
          ? budgetSkipped(pageUrl, token)
          : await paced(() => fetchUnderUa(pageUrl, token, ua, options)),
      );
    }
  }

  return { responses, edgeProbe };
}

const LLMS_SUBDOMAINS = ["docs", "developers", "developer"];

const WELL_KNOWN_MEDIA_TYPES: Record<string, string> = {
  "api-catalog": "application/linkset+json",
  "http-message-signatures-directory": "application/http-message-signatures-directory+json",
};

type TextResult = Awaited<ReturnType<typeof fetchText>>;

function is2xx(r: TextResult): r is NonNullable<TextResult> {
  return r !== null && r.status >= 200 && r.status < 300;
}

function isTextFile(r: TextResult): r is NonNullable<TextResult> {
  if (r?.status !== 200) return false;
  const isHtmlType = r.contentType.split(";")[0].trim().toLowerCase() === "text/html";
  return !(isHtmlType && /^\uFEFF?\s*(<|$)/.test(r.text));
}

export interface CrawlResult {
  pages: FetchedPage[];
  metadata: SiteMetadata;
  /** Total URLs discovered (sitemap) before applying maxPages limit */
  totalUrlsFound: number;
  /** Pages that were selected but not read, because the site answers too slowly. */
  unreadPages?: number;
  /**
   * Unread pages, those of the sitemap fallback too, and pages with no answer or a temporary error.
   * A stored copy of them can still be right.
   */
  unansweredUrls?: string[];
}

/** The homepage, or an `AuditError` when it did not answer before `deadline`. */
export function fetchHomepage(url: string, options: AuditOptions): Promise<FetchedPage> {
  return before(options.deadline, fetchPage(url, options), () => {
    throw auditError("timeout", url);
  });
}

export function crawlSite(
  url: string,
  callerOptions: AuditOptions,
  onProgress?: (status: string) => void,
): Promise<CrawlResult> {
  const options = withGuard(url, callerOptions);
  return silentAfter(options.deadline, async () => {
    onProgress?.("Fetching homepage...");
    const homepage = await fetchHomepage(url, options);

    const metadata = await before(
      options.deadline,
      probeSiteMetadata(url, options, { homepage, onProgress }),
      () => {
        throw classifyHomepage(homepage, url) ?? auditError("timeout", url);
      },
    );

    const crawled = await crawlPages(url, homepage, metadata, options, {
      pageRankings: options.pageRankings,
      onProgress,
    });
    return { ...crawled, metadata };
  });
}

export async function probeSiteMetadata(
  url: string,
  callerOptions: AuditOptions,
  opts: {
    /** The already-fetched homepage, reused for its HTML. */
    homepage?: FetchedPage;
    /** Back-compat: HTML only, with no homepage fetch of our own. */
    homepageHtml?: string;
    onProgress?: (status: string) => void;
  } = {},
): Promise<SiteMetadata> {
  const options = withGuard(url, callerOptions);
  const { onProgress } = opts;
  const base = new URL(url);
  const baseUrl = `${base.protocol}//${base.host}`;
  const homepage =
    opts.homepage ?? (opts.homepageHtml === undefined ? await fetchPage(url, options) : undefined);
  const homepageHtml = homepage?.html ?? opts.homepageHtml ?? "";

  onProgress?.("Fetching robots.txt...");
  const robotsRetriesExhausted = { status: 0 };
  const [robotsResult, sitemapResult, llmsResult, openapiResult] = await Promise.all([
    fetchText(`${baseUrl}/robots.txt`, options, { retriesExhausted: robotsRetriesExhausted }),
    fetchText(`${baseUrl}/sitemap.xml`, options),
    fetchText(`${baseUrl}/llms.txt`, options),
    probeOpenAPIPaths(baseUrl, options, { homepageHtml }),
  ]);

  let llmsTxtFallback: string | undefined;
  if (!isTextFile(llmsResult)) {
    // Subdomain fallback assumes baseUrl is an apex (or www.) domain.
    // If baseUrl is already a subdomain, probes will degrade to 404; that's acceptable.
    for (const sub of LLMS_SUBDOMAINS) {
      const r = await fetchText(
        `${base.protocol}//${sub}.${stripWww(base.hostname)}/llms.txt`,
        options,
      );
      if (isTextFile(r)) {
        llmsTxtFallback = r.text;
        break;
      }
    }
  }

  onProgress?.("Fetching .well-known files...");
  const wellKnownPaths = [
    "agent-card.json",
    "ucp",
    "oauth-authorization-server",
    "oauth-protected-resource",
    "http-message-signatures-directory",
    "api-catalog",
    "ai-catalog.json",
    "mcp/server-card.json",
    "tdmrep.json",
    "agent-skills/index.json",
  ];
  const [rootProbe, wellKnownProbe, apiCatalogProbe, ...wellKnownResults] = await Promise.all([
    fetchText(`${baseUrl}/${randomUUID()}`, options),
    fetchText(`${baseUrl}/.well-known/${randomUUID()}`, options),
    fetchText(`${baseUrl}/.well-known/${randomUUID()}`, options, {
      accept: WELL_KNOWN_MEDIA_TYPES["api-catalog"],
    }),
    ...wellKnownPaths.map((path) =>
      path === "api-catalog"
        ? fetchText(`${baseUrl}/.well-known/${path}`, options, {
            accept: WELL_KNOWN_MEDIA_TYPES[path],
          })
        : fetchText(`${baseUrl}/.well-known/${path}`, options),
    ),
  ]);
  const catchAllBody = is2xx(wellKnownProbe) ? wellKnownProbe.text : undefined;
  const apiCatalogCatchAllBody = is2xx(apiCatalogProbe) ? apiCatalogProbe.text : undefined;

  const wellKnown: Record<string, string | undefined> = {};
  wellKnownPaths.forEach((path, i) => {
    const result = wellKnownResults[i];
    const requiredType = WELL_KNOWN_MEDIA_TYPES[path];
    const accepted =
      result?.status === 200 &&
      (requiredType
        ? mediaTypeEssence(result.contentType) === requiredType
        : isJsonContentType(result.contentType)) &&
      result.text !== catchAllBody &&
      (path !== "api-catalog" || result.text !== apiCatalogCatchAllBody);
    wellKnown[path] = accepted ? result.text : undefined;
  });

  const metadata: SiteMetadata = {
    baseUrl,
    robotsTxt: isTextFile(robotsResult) ? robotsResult.text : undefined,
    robotsTxtStatus: robotsResult?.status ?? robotsRetriesExhausted.status,
    sitemapXml: sitemapResult?.status === 200 ? sitemapResult.text : undefined,
    llmsTxt: isTextFile(llmsResult) ? llmsResult.text : llmsTxtFallback,
    wellKnown,
    openapi: openapiResult ?? undefined,
    catchAll: is2xx(rootProbe) || is2xx(wellKnownProbe),
  };

  onProgress?.("Probing MCP endpoints...");
  const mcpMissed: McpMissed = {};
  const budget = lazyBudget();
  const servedAt = (path: string) => wellKnownResults[wellKnownPaths.indexOf(path)]?.url;
  // Declared servers come after the guessed addresses, so a declaration cannot lose a result.
  const findMcp = async () => {
    const guessed = await probeMcpEndpoint(baseUrl, homepageHtml, options, mcpMissed);
    if (guessed) return { mcp: guessed, declared: undefined };
    return findDeclaredMcp(metadata, options, budget, mcpMissed, {
      catalog: servedAt("ai-catalog.json"),
      ownCard: servedAt("mcp/server-card.json"),
    });
  };
  const [{ mcp, declared: declaredMcp }, declaredOpenapi] = await Promise.all([
    findMcp(),
    findDeclaredOpenapi(
      {
        baseUrl,
        homepage: homepage ?? { url, html: homepageHtml, headers: {} },
        apiCatalog: wellKnown["api-catalog"],
        apiCatalogUrl: servedAt("api-catalog"),
      },
      options,
      budget,
    ),
  ]);
  if (declaredOpenapi || declaredMcp) {
    metadata.declared = {
      ...(declaredOpenapi && { openapi: declaredOpenapi }),
      ...(declaredMcp && { mcp: declaredMcp }),
    };
  }
  if (mcp) {
    metadata.mcpInit = mcp;
    metadata.mcpEndpoint = mcp.mcpEndpointUrl;
  } else if (mcpMissed.unchecked) {
    metadata.mcpUnchecked = mcpMissed.unchecked;
  }
  const { unchecked, declaredUnchecked, noChallenge } = mcpMissed;
  if (unchecked || declaredUnchecked || noChallenge) metadata.mcpLoginUnknown = true;

  onProgress?.("Simulating agent user-agents...");
  const { responses, edgeProbe } = await fetchUnderUas(url, options, {
    extraPages: selectEdgePages(url, baseUrl, homepageHtml, metadata.sitemapXml, options),
  });
  metadata.multiUaResponses = responses;
  metadata.edgeProbe = edgeProbe;

  return metadata;
}

/**
 * The extra key pages to probe: the crawl's own top selection, so no URL is
 * invented. Identical to `crawlPages`' first `EDGE_EXTRA_PAGES` picks whenever
 * the profile has room for them.
 */
function selectEdgePages(
  url: string,
  baseUrl: string,
  homepageHtml: string,
  sitemapXml: string | undefined,
  options: AuditOptions,
): string[] {
  const limit = Math.min(EDGE_EXTRA_PAGES, Math.max(0, options.maxPages - 1));
  if (limit === 0) return [];

  const discovered = discoverPages({ sitemapXml, homepage: { html: homepageHtml, url }, baseUrl });
  if (options.pageRankings?.size) {
    for (const page of discovered) {
      const rank = options.pageRankings.get(page.url);
      if (rank !== undefined) page.queritRank = rank;
    }
  }
  const visited = new Set<string>([new URL(url).href]);
  return selectPages(discovered, limit, visited).map((p) => p.url);
}

/** What the slow page fetches of one crawl may take together before no more pages are requested. */
export const SLOW_PAGE_BUDGET_MS = 120_000;

/**
 * The limit of a crawl without a deadline. Counts only fetches that took longer than `timeout`, so a
 * site that answers, or asks for a Crawl-delay, gives the same pages as without a budget. A page that
 * never finishes can cost more than 40 s, and there can be 100 of them.
 */
export function slowPageBudget(timeout: number): {
  add(ms: number): void;
  readonly spent: boolean;
} {
  let total = 0;
  return {
    add(ms) {
      if (ms > timeout) total += ms;
    },
    get spent() {
      return total > SLOW_PAGE_BUDGET_MS;
    },
  };
}

export async function crawlPages(
  url: string,
  homepage: FetchedPage,
  metadata: SiteMetadata,
  options: AuditOptions,
  opts: {
    pageRankings?: Map<string, number>;
    cached?: (url: string) => FetchedPage | undefined;
    onProgress?: (status: string) => void;
  } = {},
): Promise<{
  pages: FetchedPage[];
  totalUrlsFound: number;
  unreadPages: number;
  unansweredUrls: string[];
}> {
  const { onProgress, cached } = opts;
  const base = new URL(url);
  const baseUrl = `${base.protocol}//${base.host}`;

  const crawlDelaySeconds =
    parseRobots(`${baseUrl}/robots.txt`, metadata.robotsTxt ?? "").getCrawlDelay(
      options.userAgent,
    ) ?? 0;

  const effectiveDelay = Math.min(
    Math.max(options.requestDelay ?? 200, crawlDelaySeconds * 1000),
    10_000, // cap at 10s — prevents >10 minutes for a 20-page crawl
  );

  const pages: FetchedPage[] = [homepage];
  const visited = new Set<string>([new URL(url).href]);

  const discovered = discoverPages({
    sitemapXml: metadata.sitemapXml,
    homepage: { html: homepage.html, url },
    baseUrl,
  });

  if (opts.pageRankings?.size) {
    for (const page of discovered) {
      const rank = opts.pageRankings.get(page.url);
      if (rank !== undefined) page.queritRank = rank;
    }
  }

  const totalUrlsFound = 1 + discovered.filter((p) => !visited.has(p.url)).length;
  const selected = selectPages(discovered, options.maxPages - 1, visited);
  const urlsToFetch = selected.map((p) => p.url);
  const unread = new Set<string>();
  const unanswered = new Set(isUnanswered(homepage) ? [homepage.url, ...urlsToFetch] : urlsToFetch);

  if (urlsToFetch.length > 0) {
    onProgress?.(`Scanning ${urlsToFetch.length} pages from sitemap...`);

    const concurrency = options.concurrency ?? 3;
    let completed = 0;

    // Serialized gate: each worker chains onto the gate promise,
    // waiting effectiveDelay ms after the previous worker started.
    // This ensures at most one new request starts per effectiveDelay window
    // while still allowing concurrency fetches to run in parallel.
    let gate = Promise.resolve();
    const slow = slowPageBudget(options.timeout ?? 5000);
    // An audit asks for this many pages: a page less changes the score.
    const alwaysRead = AUDIT_CRAWL_PROFILE.maxPages - 1;
    const end = pagesEnd(options);
    const outOfTime = (index: number) =>
      end === undefined ? slow.spent && index >= alwaysRead : isPast(end);

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          if (completed >= urlsToFetch.length) break;
          const index = completed;
          const u = urlsToFetch[index];
          completed++;

          let page = cached?.(u);
          if (!page) {
            if (outOfTime(index)) {
              unread.add(u);
              continue;
            }
            // Acquire rate limit slot
            const mySlot = gate.then(() => sleep(effectiveDelay));
            gate = mySlot;

            await before(end, mySlot, () => {});
            // Other pages can use up the time while this one waits for its turn.
            if (outOfTime(index)) {
              unread.add(u);
              continue;
            }
            const start = Date.now();
            page = await before<FetchedPage | undefined>(
              end,
              fetchPage(u, options),
              () => undefined,
            );
            slow.add(Date.now() - start);
            if (!page) {
              unread.add(u);
              continue;
            }
          }

          if (!isUnanswered(page)) unanswered.delete(u);
          if (page.status > 0) {
            pages.push(page);
            visited.add(page.url);
          }

          onProgress?.(`Scanned ${pages.length - 1}/${urlsToFetch.length} pages...`);
        }
      }),
    );
  }

  if (metadata.sitemapXml !== undefined) {
    await fillFromSitemap(pages, { unread, unanswered }, metadata.sitemapXml, url, options, cached);
  }

  return { pages, totalUrlsFound, unreadPages: unread.size, unansweredUrls: [...unanswered] };
}

function parseSitemapUrls(xml: string): string[] {
  const locations = elementRanges(xml, ["loc"], { bare: true });
  return Array.from(locations, ({ contentStart, contentEnd }) =>
    xml
      .slice(contentStart, contentEnd)
      .trim()
      .replace(/^<!\[CDATA\[/i, "")
      .replace(/\]\]>$/, "")
      .trim(),
  ).filter(Boolean);
}

/** Child sitemaps that the fallback reads from one sitemap index. */
const MAX_CHILD_SITEMAPS = 5;

const isSitemapIndex = (xml: string) => rootElementName(xml)?.toLowerCase() === "sitemapindex";

/** Child sitemaps of a shop often have a query string, such as `?from=1&amp;to=9`. */
const decodeAmpersands = (url: string) => url.replace(/&(amp|#38);/g, "&");

/** At least `wanted` page URLs from the child sitemaps of an index, when they list that many. */
async function readChildSitemaps(
  children: string[],
  isPageUrl: (url: string) => boolean,
  wanted: number,
  options: AuditOptions,
  outOfTime: () => boolean,
): Promise<string[]> {
  const urls = new Set<string>();
  for (const child of children.slice(0, MAX_CHILD_SITEMAPS).map(decodeAmpersands)) {
    if (urls.size >= wanted || outOfTime()) break;
    const file = await before(pagesEnd(options), fetchText(child, options), () => null);
    if (file?.status !== 200 || isSitemapIndex(file.text)) continue;
    for (const u of parseSitemapUrls(file.text).map(decodeAmpersands)) {
      if (isPageUrl(u)) urls.add(u);
    }
  }
  return [...urls];
}

const XML_ROOTS = new Set(["rss", "feed", "rdf:rdf", "urlset", "sitemapindex"]);

/** A sitemap can list feeds, PDFs and other files. The checks would score them as pages without markup. */
function isHtmlPage({ headers, html }: FetchedPage): boolean {
  // Some servers send XML as text/html.
  const root = rootElementName(html)?.toLowerCase();
  if (root && root !== "html" && (XML_ROOTS.has(root) || /^\s*<\?xml/i.test(html))) return false;
  const type = mediaTypeEssence(headers["content-type"] ?? "");
  if (type) return type === "text/html" || type === "application/xhtml+xml";
  return /<(!doctype html|html|head|body)\b/i.test(html.slice(0, 4096));
}

async function fillFromSitemap(
  pages: FetchedPage[],
  { unread, unanswered }: { unread: Set<string>; unanswered: Set<string> },
  sitemapXml: string,
  baseUrl: string,
  options: AuditOptions,
  cached?: (url: string) => FetchedPage | undefined,
): Promise<void> {
  // Fewer than 3 crawled pages signals a link-starved crawl (typical of SPA shells).
  // Most multi-page checks (e.g., "X/N pages have JSON-LD") degrade meaningfully when N < 3.
  const MIN_PAGES = 3;
  if (pages.length >= MIN_PAGES) return;
  const remaining = Math.min(options.maxPages - pages.length, 5);
  if (remaining <= 0) return;

  const fallbackBudget = Math.min((options.timeout ?? 5000) * 3, 15000);
  const start = Date.now();
  const end = pagesEnd(options);
  const outOfTime = () => Date.now() - start > fallbackBudget || isPast(end);

  const seen = new Set(pages.map((p) => p.url));
  const baseHost = new URL(baseUrl).hostname.replace(/^www\./, "");

  const isCandidate = (u: string) => {
    try {
      const { hostname, pathname } = new URL(u);
      const isSameSite = hostname === baseHost || hostname.endsWith(`.${baseHost}`);
      return isSameSite && !seen.has(u) && pathname.length > 1;
    } catch {
      return false;
    }
  };

  const listed = parseSitemapUrls(sitemapXml).filter(isCandidate);
  const urls = isSitemapIndex(sitemapXml)
    ? await readChildSitemaps(listed, isCandidate, remaining, options, outOfTime)
    : listed;

  const left = urls.slice(0, remaining);
  while (left.length > 0 && !outOfTime()) {
    const u = left[0];
    const page =
      cached?.(u) ??
      (await before<FetchedPage | undefined>(end, fetchPage(u, options), () => undefined));
    if (!page) break;
    left.shift();
    unread.delete(u);
    if (isUnanswered(page)) unanswered.add(u);
    else unanswered.delete(u);
    if (page.status >= 200 && page.status < 300 && isHtmlPage(page)) {
      pages.push(page);
    }
  }
  if (!isPast(end)) return;
  for (const u of left) unanswered.add(u);
  // These pages stand in for selected ones, so they count only when no selected page is unread.
  if (unread.size === 0) for (const u of left) unread.add(u);
}
