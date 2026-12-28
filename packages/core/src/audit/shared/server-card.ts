/**
 * The MCP server cards that the AI Catalog of a website lists, and the servers that they declare.
 * A card alone is worth nothing: an address counts when the MCP probe confirms it.
 */

import {
  causeOf,
  guardedFetch,
  type IsAllowedTarget,
  readBodyCappedDetailed,
} from "../../shared/fetcher.js";
import { stripWww } from "../../shared/url-policy.js";
import { fetchFailureKind } from "../errors.js";
import type { AuditOptions, McpInitResult, SiteMetadata } from "../types.js";
import { defaultGuard, resolveTarget, type TimeLimit } from "./declared.js";
import { isJsonContentType, mediaTypeEssence, parseJsonObject } from "./json.js";
import {
  isSameSite,
  isTemporaryStatus,
  type McpMissed,
  probeDeclaredAddress,
} from "./mcp-probe.js";

export const MAX_CATALOG_ENTRIES = 3;
const MAX_SERVER_CARD_BYTES = 256 * 1024;
const MAX_REMOTES = 10;
const MAX_DECLARED_ADDRESSES = 3;
/** For a card and for a declared MCP request. */
export const DECLARED_REQUEST_MS = 5000;
const MCP_SERVER_CARD_TYPE = "application/mcp-server-card+json";
const REMOTE_TYPES: unknown[] = ["streamable-http", "sse"];

export interface CatalogCardEntry {
  identifier?: unknown;
  /** The address of a linked card. */
  url?: string;
  /** An inline card. */
  data?: Record<string, unknown>;
}

export const catalogUrlOf = (metadata: Pick<SiteMetadata, "baseUrl">) =>
  `${metadata.baseUrl}/.well-known/ai-catalog.json`;

const ownCardUrlOf = (metadata: SiteMetadata) =>
  `${metadata.baseUrl}/.well-known/mcp/server-card.json`;

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The server card entries of the AI Catalog that hold a card or link to one. */
export function catalogCardEntries(metadata: SiteMetadata): CatalogCardEntry[] {
  const entries = parseJsonObject(metadata.wellKnown["ai-catalog.json"])?.entries;
  if (!Array.isArray(entries)) return [];
  const found: CatalogCardEntry[] = [];
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    const { type, identifier, url, data } = entry;
    if (typeof type !== "string" || mediaTypeEssence(type) !== MCP_SERVER_CARD_TYPE) continue;
    const target = resolveTarget(url, catalogUrlOf(metadata));
    if (target) found.push({ identifier, url: target });
    else if (isObject(data)) found.push({ identifier, data });
  }
  return found;
}

export interface ServerCardAnswer {
  text?: string;
  /** The address after redirects. */
  url?: string;
  /** The card could not be checked: no time, no answer in time, or a temporary status. */
  unchecked?: boolean;
  timedOut?: boolean;
  /** The card is behind a login. */
  needsLogin?: boolean;
}

async function fetchCard(
  url: string,
  signal: AbortSignal,
  isAllowedTarget: IsAllowedTarget,
): Promise<ServerCardAnswer> {
  try {
    const res = await guardedFetch(
      url,
      { headers: { Accept: `${MCP_SERVER_CARD_TYPE}, application/json;q=0.9` }, signal },
      isAllowedTarget,
    );
    if (res.status !== 200 || !isJsonContentType(res.headers.get("content-type") ?? "")) {
      await res.body?.cancel().catch(() => {});
      return { unchecked: isTemporaryStatus(res.status), needsLogin: res.status === 401 };
    }
    const { text } = await readBodyCappedDetailed(res, MAX_SERVER_CARD_BYTES, signal);
    return { text, url: res.url || url };
  } catch (err) {
    const timedOut = signal.aborted || fetchFailureKind({ cause: causeOf(err) }) === "timeout";
    return { unchecked: timedOut, timedOut };
  }
}

const loaded = new WeakMap<SiteMetadata, Map<string, Promise<ServerCardAnswer>>>();

/** Fetches a card once for one `metadata` object. A request that ran out of time is not kept. */
export function loadServerCard(
  metadata: SiteMetadata,
  url: string,
  timeLimit: TimeLimit,
  isAllowedTarget: IsAllowedTarget,
): Promise<ServerCardAnswer> {
  // The crawler has this file already.
  const own = metadata.wellKnown["mcp/server-card.json"];
  if (
    own !== undefined &&
    url === ownCardUrlOf(metadata) &&
    Buffer.byteLength(own) <= MAX_SERVER_CARD_BYTES
  ) {
    return Promise.resolve({ text: own, url });
  }
  const cards = loaded.get(metadata) ?? new Map<string, Promise<ServerCardAnswer>>();
  loaded.set(metadata, cards);
  const kept = cards.get(url);
  if (kept) return kept;
  const signal = timeLimit();
  if (!signal) return Promise.resolve({ unchecked: true });
  const answer = fetchCard(url, signal, isAllowedTarget).then((result) => {
    if (result.timedOut) cards.delete(url);
    return result;
  });
  cards.set(url, answer);
  return answer;
}

/** An inline card within the size limit of a card. */
export function isSmallEnough(data: Record<string, unknown>): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(data)) <= MAX_SERVER_CARD_BYTES;
  } catch {
    // Too deeply nested to write.
    return false;
  }
}

function remoteAddresses(card: Record<string, unknown>, base: string): string[] {
  if (!Array.isArray(card.remotes)) return [];
  const addresses: string[] = [];
  for (const remote of card.remotes.slice(0, MAX_REMOTES)) {
    if (!isObject(remote) || !REMOTE_TYPES.includes(remote.type)) continue;
    // A template has no address until a client fills it in.
    if (typeof remote.url !== "string" || remote.url.includes("{")) continue;
    const address = resolveTarget(remote.url, base);
    if (address) addresses.push(address);
  }
  return addresses;
}

/**
 * True for `urn:air:<domain>:...` with the audited domain. A parent or a subdomain is another
 * domain. `www.` is ignored on both sides.
 */
function isClaimedFor(identifier: unknown, apex: string): identifier is string {
  if (typeof identifier !== "string") return false;
  const [urn, air, domain, ...name] = identifier.split(":");
  return (
    urn.toLowerCase() === "urn" &&
    air?.toLowerCase() === "air" &&
    name.some(Boolean) &&
    stripWww(domain.toLowerCase()) === apex
  );
}

/**
 * The first declared server that answers as an MCP server. An address on another host counts only
 * when the identifier of its catalog entry names the audited domain.
 */
export async function findDeclaredMcp(
  metadata: SiteMetadata,
  options: Pick<AuditOptions, "timeout" | "isAllowedTarget">,
  budget: () => AbortSignal,
  missed: McpMissed,
  /** The addresses of the catalog and of the website's own card after redirects. */
  served: { catalog?: string; ownCard?: string } = {},
): Promise<{
  mcp?: McpInitResult;
  declared?: NonNullable<NonNullable<SiteMetadata["declared"]>["mcp"]>;
}> {
  try {
    const apex = stripWww(new URL(metadata.baseUrl).hostname);
    const isAllowedTarget = options.isAllowedTarget ?? defaultGuard(metadata.baseUrl);
    const timeLimit = () => {
      const all = budget();
      if (all.aborted) return undefined;
      const one = AbortSignal.timeout(Math.min(options.timeout, DECLARED_REQUEST_MS));
      return AbortSignal.any([all, one]);
    };
    const tried = new Set(missed.probed);
    let addresses = 0;

    const entries = catalogCardEntries(metadata);
    for (const entry of entries.slice(0, MAX_CATALOG_ENTRIES)) {
      let card: Record<string, unknown> | null = null;
      let base = served.catalog ?? catalogUrlOf(metadata);
      if (entry.url === undefined) {
        if (entry.data && isSmallEnough(entry.data)) card = entry.data;
      } else {
        const answer = await loadServerCard(metadata, entry.url, timeLimit, isAllowedTarget);
        if (answer.unchecked || answer.needsLogin) missed.declaredUnchecked = true;
        card = parseJsonObject(answer.text);
        const own = entry.url === ownCardUrlOf(metadata) ? served.ownCard : undefined;
        base = own ?? answer.url ?? entry.url;
      }
      if (!card) continue;

      for (const address of remoteAddresses(card, base)) {
        let claimedBy: string;
        if (isSameSite(apex, new URL(address).hostname)) claimedBy = address;
        else if (isClaimedFor(entry.identifier, apex)) claimedBy = entry.identifier;
        else continue;
        if (tried.has(address)) continue;
        if (addresses === MAX_DECLARED_ADDRESSES) {
          missed.declaredUnchecked = true;
          return {};
        }
        addresses++;
        tried.add(address);

        const found: McpMissed = {};
        const mcp = await probeDeclaredAddress(
          address,
          { apex, timeLimit, isAllowedTarget },
          found,
        );
        if (mcp) {
          return {
            mcp,
            declared: { url: mcp.mcpEndpointUrl, cardUrl: entry.url ?? null, claimedBy },
          };
        }
        if (found.unchecked) missed.declaredUnchecked = true;
        if (found.noChallenge) missed.noChallenge = true;
      }
      // After the addresses, so that an endpoint among them is not marked by what comes later.
      if (Array.isArray(card.remotes) && card.remotes.length > MAX_REMOTES) {
        missed.declaredUnchecked = true;
      }
    }
    if (entries.length > MAX_CATALOG_ENTRIES) missed.declaredUnchecked = true;
  } catch {
    // A declaration is extra evidence. It must not fail the audit.
  }
  return {};
}
