/**
 * What a website declares about its API: `service-desc` and `api-catalog` links (RFC 8288) and an
 * API catalog (RFC 9727). A pointer alone is worth nothing: its target must be an OpenAPI file.
 */

import { guardedFetch, MAX_TEXT_BYTES, readBodyCappedDetailed } from "../../shared/fetcher.js";
import { parseOnce } from "../../shared/html-parser.js";
import { parseLinkHeader } from "../../shared/link-header.js";
import { readDeclaredOpenapi } from "../../shared/openapi.js";
import {
  canonicalHost,
  isMetadataHost,
  isPrivateHost,
  isPublicAddress,
} from "../../shared/url-policy.js";
import type {
  AddressRule,
  AuditOptions,
  FetchedPage,
  SiteMetadata,
  TargetGuard,
} from "../types.js";
import { parseJsonObject } from "./json.js";

const MAX_OPENAPI_TARGETS = 5;
const MAX_LINKED_CATALOGS = 2;
/** Read per source and relation, so repeated or refused pointers cost little. */
const MAX_POINTERS_READ = 100;
/** Longer addresses are ignored: each relative pointer is resolved against a whole base. */
const MAX_ADDRESS_LENGTH = 8_192;
/** For all requests to addresses that the website declares, in one audit. */
const DECLARED_BUDGET_MS = 15_000;

const OPENAPI_ACCEPT = "application/openapi+json, application/json;q=0.9, */*;q=0.1";
const CATALOG_ACCEPT = "application/linkset+json, application/json;q=0.9";

type DeclaredOpenapi = NonNullable<NonNullable<SiteMetadata["declared"]>["openapi"]>;
type Homepage = Pick<FetchedPage, "url" | "html" | "headers" | "finalUrl">;
type Relation = "service-desc" | "api-catalog";

/** Names the pointer and the host, so that every reader can see a false claim. */
export function describeDeclaredOpenapi({
  url,
  via,
  operations,
  partial,
}: DeclaredOpenapi): string {
  const { host } = new URL(url);
  const what = partial
    ? `OpenAPI spec at ${host} (large file, first part read)`
    : `OpenAPI spec with ${operations} operation(s) at ${host}`;
  const pointer =
    via === "link" ? "declared by a link of the homepage" : "declared in the API catalog";
  return `${what}, ${pointer}`;
}

/** The signal of one request, or undefined when the time is used up. */
export type TimeLimit = () => AbortSignal | undefined;

/** One time budget for several readers. It starts with the first request that asks for it. */
export function lazyBudget(ms = DECLARED_BUDGET_MS): () => AbortSignal {
  let signal: AbortSignal | undefined;
  return () => {
    signal ??= AbortSignal.timeout(ms);
    return signal;
  };
}

/** One function for all private sites, so that their guards share one connection pool. */
const allButMetadata: AddressRule = (address) => !isMetadataHost(address);

/**
 * The guard of a run when the caller gives none. Redirects, links and declared addresses come from
 * the website. A user who audits a private site works on that network.
 *
 * A public-looking host name can resolve to a private address (split-horizon DNS). The user named
 * that host, so it may be at any address, but not at a metadata address. Every other host name needs
 * a public address. That rule depends on the site, so each such guard has its own connection pool.
 */
export function defaultGuard(baseUrl: string): TargetGuard {
  const { hostname } = new URL(baseUrl);
  const isPrivateSite = isPrivateHost(hostname);
  const isRefused = isPrivateSite ? isMetadataHost : isPrivateHost;
  const siteHost = canonicalHost(hostname);
  const publicOrSiteHost: AddressRule = (address, target) =>
    isPublicAddress(address) ||
    (canonicalHost(target.hostname) === siteHost && !isMetadataHost(address));
  return Object.assign((url: string) => !isRefused(new URL(url).hostname), {
    isAllowedAddress: isPrivateSite ? allButMetadata : publicOrSiteHost,
  });
}

/** The options with `defaultGuard` for the start address when the caller gives no guard. */
export function withGuard<T extends Pick<AuditOptions, "isAllowedTarget">>(
  startUrl: string,
  options: T,
): T {
  // Without a valid address there is no site to protect from, and the first request reports it.
  if (options.isAllowedTarget || !URL.canParse(startUrl)) return options;
  return { ...options, isAllowedTarget: defaultGuard(startUrl) };
}

/** For the checks that a declared API file can satisfy. */
export const DECLARE_API_FIX_SNIPPET = `# Only if this site already has a public API with a JSON OpenAPI file: point to it from the home page.
# Send this response header, or use <link rel="service-desc" href="..."> in <head>. Use your real addresses.
# Leave out the api-catalog part if you publish no catalog.
Link: <https://api.example.com/openapi.json>; rel="service-desc", </.well-known/api-catalog>; rel="api-catalog"
# A declaration counts only if the audit can read the file. Some checks also count API-looking links
# on a page without opening them: never link to a dead address.`;

/** An absolute http(s) address without a hash. Undefined for any other value. */
export function resolveTarget(href: unknown, base: string): string | undefined {
  if (typeof href !== "string" || !href || href.length > MAX_ADDRESS_LENGTH) return undefined;
  try {
    const url = new URL(href, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

/** The first addresses of one source, by relation. They are not resolved yet. */
function byRelation(links: Iterable<{ href: string; rel: string[] }>): Record<Relation, string[]> {
  const found: Record<Relation, string[]> = { "service-desc": [], "api-catalog": [] };
  for (const { href, rel } of links) {
    for (const name of ["service-desc", "api-catalog"] as const) {
      if (found[name].length < MAX_POINTERS_READ && rel.includes(name)) found[name].push(href);
    }
  }
  return found;
}

/** The homepage links with one relation: first those of the header, then those of the HTML head. */
function homepageLinks(homepage: Homepage): (rel: Relation) => Generator<string> {
  const pageUrl = homepage.finalUrl ?? homepage.url;
  const header = byRelation(parseLinkHeader(homepage.headers.link ?? ""));
  let html: { base: string; links: Record<Relation, string[]> } | undefined;

  const readHtml = () => {
    // Most pages have neither word, so most pages are not parsed here.
    if (!/service-desc|api-catalog/i.test(homepage.html)) {
      return { base: pageUrl, links: byRelation([]) };
    }
    const { $ } = parseOnce(homepage);
    return {
      base: resolveTarget($("base[href]").first().attr("href"), pageUrl) ?? pageUrl,
      links: byRelation(
        $("head")
          .find("link[href]")
          .toArray()
          .map((el) => ({
            href: $(el).attr("href") ?? "",
            rel: ($(el).attr("rel") ?? "").toLowerCase().split(/\s+/),
          })),
      ),
    };
  };

  return function* (rel) {
    for (const href of header[rel]) {
      const target = resolveTarget(href, pageUrl);
      if (target) yield target;
    }
    html ??= readHtml();
    for (const href of html.links[rel]) {
      const target = resolveTarget(href, html.base);
      if (target) yield target;
    }
  };
}

/** The `service-desc` targets of a linkset (RFC 9264). Any value can have a wrong type. */
function* catalogTargets(text: string, catalogUrl: string): Generator<string> {
  const linkset = parseJsonObject(text)?.linkset;
  if (!Array.isArray(linkset)) return;
  let read = 0;
  for (const entry of linkset) {
    const links: unknown = entry?.["service-desc"];
    if (!Array.isArray(links)) continue;
    for (const link of links) {
      if (++read > MAX_POINTERS_READ) return;
      const target = resolveTarget(link?.href, catalogUrl);
      if (target) yield target;
    }
  }
}

export async function findDeclaredOpenapi(
  {
    baseUrl,
    homepage,
    apiCatalog,
    apiCatalogUrl,
  }: {
    baseUrl: string;
    homepage: Homepage;
    /** The text of the well-known API catalog, and its address after redirects. */
    apiCatalog?: string;
    apiCatalogUrl?: string;
  },
  options: Pick<AuditOptions, "timeout" | "userAgent" | "isAllowedTarget">,
  budget = lazyBudget(),
): Promise<DeclaredOpenapi | undefined> {
  const isAllowed = options.isAllowedTarget ?? defaultGuard(baseUrl);
  const get = async (url: string, accept: string) => {
    try {
      const signal = AbortSignal.any([budget(), AbortSignal.timeout(options.timeout)]);
      const response = await guardedFetch(
        url,
        { headers: { "User-Agent": options.userAgent, Accept: accept }, signal },
        isAllowed,
      );
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const body = await readBodyCappedDetailed(response, MAX_TEXT_BYTES, signal);
      return { url: response.url || url, ...body };
    } catch {
      return null;
    }
  };

  const tried = new Set<string>();
  const firstAccepted = async (
    targets: Iterable<string>,
    via: DeclaredOpenapi["via"],
  ): Promise<DeclaredOpenapi | undefined> => {
    for (const target of targets) {
      if (tried.size >= MAX_OPENAPI_TARGETS) return undefined;
      if (tried.has(target)) continue;
      tried.add(target);
      const file = await get(target, OPENAPI_ACCEPT);
      const verdict = file && readDeclaredOpenapi(file.text, file.truncated);
      if (file && verdict) return { url: file.url, via, ...verdict };
    }
    return undefined;
  };

  try {
    const links = homepageLinks(homepage);
    const wellKnownUrl = `${baseUrl}/.well-known/api-catalog`;
    const found =
      (await firstAccepted(links("service-desc"), "link")) ??
      (await firstAccepted(
        catalogTargets(apiCatalog ?? "", apiCatalogUrl ?? wellKnownUrl),
        "api-catalog",
      ));
    if (found) return found;

    const catalogs = new Set<string>();
    for (const url of links("api-catalog")) {
      if (catalogs.size >= MAX_LINKED_CATALOGS || tried.size >= MAX_OPENAPI_TARGETS) break;
      if (url === wellKnownUrl && apiCatalog !== undefined) continue;
      if (catalogs.has(url)) continue;
      catalogs.add(url);
      const file = await get(url, CATALOG_ACCEPT);
      if (!file) continue;
      const fromCatalog = await firstAccepted(catalogTargets(file.text, file.url), "api-catalog");
      if (fromCatalog) return fromCatalog;
    }
  } catch {
    // Pointers are extra evidence. They must not fail the audit.
  }
  return undefined;
}
