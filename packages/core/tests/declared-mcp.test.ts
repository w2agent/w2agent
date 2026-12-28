import { afterEach, describe, expect, it, vi } from "vitest";
import { agentAuthChecks } from "../src/audit/checks/agent-auth.js";
import { findMcpServerCard, mcpServerCard } from "../src/audit/checks/discovery.js";
import { mcpDiscovery } from "../src/audit/checks/protocols.js";
import { probeSiteMetadata } from "../src/audit/crawler.js";
import { runAudit } from "../src/audit/engine.js";
import { lazyBudget } from "../src/audit/shared/declared.js";
import type { McpMissed } from "../src/audit/shared/mcp-probe.js";
import { findDeclaredMcp } from "../src/audit/shared/server-card.js";
import { type AuditOptions, DEFAULT_OPTIONS, type SiteMetadata } from "../src/audit/types.js";
import { generateAgentsMd } from "../src/generate/agents-md.js";

const SITE = "https://site.test";
const CATALOG = `${SITE}/.well-known/ai-catalog.json`;
const CARD_URL = "https://api.other.test/mcp/server-card";
const REMOTE = "https://api.other.test/mcp/";
const OURS = "urn:air:site.test:mcp:server";
const CARD_TYPE = "application/mcp-server-card+json";
const OPTIONS: AuditOptions = { ...DEFAULT_OPTIONS, maxPages: 1, timeout: 500, requestDelay: 0 };

type Route = (init: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Route>;

const typed =
  (body: string, type: string, status = 200): Route =>
  () =>
    new Response(body, { status, headers: { "content-type": type } });
const json = (value: unknown, type = "application/json") => typed(JSON.stringify(value), type);
const status =
  (code: number, headers: Record<string, string> = {}): Route =>
  () =>
    new Response(null, { status: code, headers });
/** What a protected MCP server answers. */
const challenge = status(401, {
  "www-authenticate": 'Bearer resource_metadata="https://api.other.test/.well-known/prm"',
});
const redirect = (to: string) => status(307, { location: to });
const hang: Route = (init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
const failure =
  (code: string): Route =>
  () => {
    throw new TypeError("fetch failed", { cause: { code } });
  };

const card = (...urls: unknown[]) => ({
  name: "Server",
  version: "1.0.0",
  description: "Tools",
  remotes: urls.map((url) => ({ type: "streamable-http", url })),
});
const linked = (url: unknown = CARD_URL, identifier: unknown = OURS) => ({
  identifier,
  type: CARD_TYPE,
  url,
});
const inline = (data: unknown, identifier: unknown = OURS) => ({
  identifier,
  type: CARD_TYPE,
  data,
});
const catalog = (...entries: unknown[]) => typed(JSON.stringify({ entries }), "application/json");
/** A catalog with one linked card that names one remote. */
const declaring = (remote: string, identifier: unknown = OURS): Routes => ({
  [CATALOG]: catalog(linked(CARD_URL, identifier)),
  [CARD_URL]: json(card(remote), CARD_TYPE),
});

afterEach(() => vi.restoreAllMocks());

function serve(routes: Routes) {
  const requests: { url: string; method: string; headers: Headers }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init = {}) => {
    const url = String(input);
    requests.push({ url, method: init.method ?? "GET", headers: new Headers(init.headers) });
    const response = routes[url] ? await routes[url](init) : new Response("", { status: 404 });
    // As the real fetch does: it follows a redirect unless the caller asks for "manual".
    const location = response.headers.get("location");
    if (location && init.redirect !== "manual") return fetch(new URL(location, url).href, init);
    if (!response.url) Object.defineProperty(response, "url", { value: url });
    return response;
  });
  return {
    requests,
    fetched: () => requests.map((r) => r.url),
    asked: (url: string) => requests.filter((r) => r.url === url).length,
  };
}

async function probe(routes: Routes, options: Partial<AuditOptions> = {}, site = SITE) {
  const log = serve(routes);
  const metadata = await probeSiteMetadata(`${site}/`, { ...OPTIONS, ...options });
  const result = await mcpDiscovery.run([], metadata);
  return { metadata, result, ...log };
}

describe("an MCP server declared by a server card", () => {
  it("is found on another host, behind a login", async () => {
    const identifier = "urn:air:github.test:mcp:github-mcp-server";
    const { metadata, result, requests } = await probe(
      {
        "https://github.test/.well-known/ai-catalog.json": catalog(linked(CARD_URL, identifier)),
        [CARD_URL]: json(card(REMOTE), CARD_TYPE),
        [REMOTE]: challenge,
      },
      {},
      "https://github.test",
    );
    expect(metadata.mcpEndpoint).toBe(REMOTE);
    expect(metadata.declared?.mcp).toEqual({
      url: REMOTE,
      cardUrl: CARD_URL,
      claimedBy: identifier,
    });
    expect(metadata.mcpLoginUnknown).toBeUndefined();
    expect(result).toMatchObject({ status: "pass", score: 75 });
    expect(result.message).toContain("at api.other.test, declared in the AI Catalog");
    expect(result.details).toContain(identifier);
    for (const { headers } of requests.filter((r) => r.url.startsWith("https://api.other.test"))) {
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("cookie")).toBeNull();
    }
  });

  it("is found through an inline card, with no card address", async () => {
    const { metadata, result } = await probe({
      [CATALOG]: catalog(inline(card("/api/agent"))),
      [`${SITE}/api/agent`]: json({ jsonrpc: "2.0", id: 1, result: { supportedVersions: [] } }),
    });
    expect(metadata.declared?.mcp).toEqual({
      url: `${SITE}/api/agent`,
      cardUrl: null,
      claimedBy: `${SITE}/api/agent`,
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
  });

  it("counts on the audited site with a foreign identifier", async () => {
    const remote = "https://tools.site.test/rpc";
    const { metadata } = await probe({
      ...declaring(remote, "urn:air:other.test:mcp:x"),
      [remote]: challenge,
    });
    expect(metadata.mcpEndpoint).toBe(remote);
  });

  it.each([
    ["another domain", "urn:air:other.test:mcp:x"],
    ["a parent domain", "urn:air:test:mcp:x"],
    ["a subdomain", "urn:air:api.site.test:mcp:x"],
    ["a longer domain", "urn:air:site.test.evil.test:mcp:x"],
    ["a longer name", "urn:air:evilsite.test:mcp:x"],
    ["the domain in a later segment", "urn:air:other.test:site.test:x"],
    ["no name after the domain", "urn:air:site.test"],
    ["an empty name after the domain", "urn:air:site.test:"],
    ["another namespace", "urn:ai:site.test:mcp:x"],
    ["no urn", "x:air:site.test:mcp:x"],
    ["no string", ["urn:air:site.test:mcp:x"]],
    ["nothing", null],
  ])("never contacts another host for %s", async (_label, identifier) => {
    const { metadata, result, asked } = await probe({
      ...declaring(REMOTE, identifier),
      [REMOTE]: challenge,
    });
    expect(asked(CARD_URL)).toBe(1);
    expect(asked(REMOTE)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
    expect(result.message).toContain("AI Catalog");
  });

  it.each([
    ["https://site.test", "URN:AIR:WWW.Site.Test:mcp:x"],
    ["https://www.site.test", "urn:air:site.test:mcp:x"],
  ])("ignores www. and case: %s is claimed by %s", async (site, identifier) => {
    const { metadata } = await probe(
      {
        [`${site}/.well-known/ai-catalog.json`]: catalog(linked(CARD_URL, identifier)),
        [CARD_URL]: json(card(REMOTE), CARD_TYPE),
        [REMOTE]: challenge,
      },
      {},
      site,
    );
    expect(metadata.mcpEndpoint).toBe(REMOTE);
  });

  it("leaves a guessed server as it is, and reads no card then", async () => {
    const { metadata, asked, result } = await probe({
      ...declaring(REMOTE),
      [REMOTE]: hang,
      [`${SITE}/mcp`]: challenge,
    });
    expect(metadata.mcpEndpoint).toBe(`${SITE}/mcp`);
    expect(metadata.declared).toBeUndefined();
    expect(result).toMatchObject({ status: "pass", score: 75 });
    expect(result.message).not.toContain("AI Catalog");
    expect(asked(CARD_URL) + asked(REMOTE)).toBe(0);
  });

  it("does not probe a guessed address again", async () => {
    const { asked } = await probe({
      ...declaring(`${SITE}/mcp`),
      [`${SITE}/mcp`]: status(404),
    });
    expect(asked(CARD_URL)).toBe(1);
    // server/discover, initialize and the event stream of the guess
    expect(asked(`${SITE}/mcp`)).toBe(3);
  });

  it("keeps the declared API file", async () => {
    const spec = { openapi: "3.1.0", paths: { "/a": { get: {} } } };
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    const { metadata } = await probe({
      ...declaring(REMOTE),
      [REMOTE]: challenge,
      [`${SITE}/`]: typed(
        '<html><head><link rel="service-desc" href="/api.json"></head></html>',
        "text/html",
      ),
      [`${SITE}/api.json`]: json(spec),
    });
    expect(metadata.declared?.openapi?.url).toBe(`${SITE}/api.json`);
    expect(metadata.declared?.mcp?.url).toBe(REMOTE);
    // One budget for the API file, the card and the handshake.
    expect(timeouts.mock.calls.filter(([ms]) => ms === 15_000)).toHaveLength(1);
  });

  it.each([
    "http://10.0.0.1/mcp",
    "http://169.254.169.254/mcp",
    "http://[::1]/mcp",
  ])("sends nothing to %s without a guard of the caller", async (address) => {
    const { metadata, asked } = await probe({ ...declaring(address), [address]: challenge });
    expect(asked(CARD_URL)).toBe(1);
    expect(asked(address)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
    expect(metadata.mcpLoginUnknown).toBeUndefined();
  });

  it("sends nothing to a card at a private address", async () => {
    const url = "http://10.0.0.1/card.json";
    const { asked } = await probe({
      [CATALOG]: catalog(linked(url)),
      [url]: json(card(REMOTE)),
      [REMOTE]: challenge,
    });
    expect(asked(url) + asked(REMOTE)).toBe(0);
  });

  it("lets a private site declare a private address, but no metadata address", async () => {
    const site = "http://192.168.0.5";
    const run = (remote: string) =>
      probe(
        {
          [`${site}/.well-known/ai-catalog.json`]: catalog(
            inline(card(remote), "urn:air:192.168.0.5:mcp:x"),
          ),
          [remote]: challenge,
        },
        {},
        site,
      );
    expect((await run("http://10.0.0.1/rpc")).metadata.mcpEndpoint).toBe("http://10.0.0.1/rpc");
    vi.restoreAllMocks();
    const refused = await run("http://169.254.169.254/rpc");
    expect(refused.asked("http://169.254.169.254/rpc")).toBe(0);
    expect(refused.metadata.mcpEndpoint).toBeUndefined();
  });

  it.each([
    ["a private address", "http://10.0.0.1/mcp"],
    ["a third host", "https://third.test/mcp"],
  ])("does not follow a redirect to %s", async (_label, to) => {
    const { metadata, asked } = await probe({
      ...declaring(REMOTE),
      [REMOTE]: redirect(to),
      [to]: challenge,
    });
    expect(asked(REMOTE)).toBe(1);
    expect(asked(to)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
  });

  it.each([
    "https://api.other.test/v2",
    "https://tools.site.test/mcp",
  ])("follows a redirect to %s", async (to) => {
    const { metadata } = await probe({
      ...declaring(REMOTE),
      [REMOTE]: redirect(to),
      [to]: challenge,
    });
    expect(metadata.declared?.mcp?.url).toBe(to);
  });

  it.each([CARD_URL, REMOTE])("sends nothing to %s when the caller refuses it", async (url) => {
    const { asked, metadata } = await probe(
      { ...declaring(REMOTE), [REMOTE]: challenge },
      { isAllowedTarget: (target) => target !== url },
    );
    expect(asked(url)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
  });

  it("asks the guard of the caller for each declared redirect", async () => {
    const second = "https://api.other.test/v2";
    const third = "https://api.other.test/v3";
    const seen: string[] = [];
    const { metadata, asked } = await probe(
      {
        ...declaring(REMOTE),
        [REMOTE]: redirect(second),
        [second]: redirect(third),
        [third]: challenge,
      },
      {
        isAllowedTarget: (url) => {
          seen.push(url);
          return url !== third;
        },
      },
    );
    expect(seen).toEqual(expect.arrayContaining([CARD_URL, REMOTE, second, third]));
    expect(asked(second)).toBe(1);
    expect(asked(third)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
  });

  it("sends nothing to an address with credentials or over the length limit", async () => {
    const { requests } = await probe({
      [CATALOG]: catalog(
        inline(card(`https://${"u:p"}@creds.test/mcp`, `https://long.test/${"a".repeat(9000)}`)),
      ),
    });
    expect(requests.filter((r) => /creds\.test|long\.test/.test(r.url))).toEqual([]);
  });

  it.each([
    ["an inline card", CATALOG, catalog(inline(card("rpc")))],
    ["the own card of the website", `${SITE}/.well-known/mcp/server-card.json`, json(card("rpc"))],
  ])("resolves a remote of %s against the address after redirects", async (label, url, route) => {
    const moved = `${SITE}/moved/file.json`;
    const { metadata } = await probe({
      [CATALOG]: catalog(linked(`${SITE}/.well-known/mcp/server-card.json`)),
      [url]: redirect(moved),
      [moved]: route,
      [`${SITE}/moved/rpc`]: challenge,
    });
    expect(metadata.declared?.mcp?.url, label).toBe(`${SITE}/moved/rpc`);
  });

  it("shows an identifier without control characters and cuts it", async () => {
    const identifier = `urn:air:site.test:a\nb\u001b[31mc\u2028d:${"x".repeat(500)}`;
    const { result } = await probe({ ...declaring(REMOTE, identifier), [REMOTE]: challenge });
    const shown = /Declared by: (.*) → 401$/.exec(result.details ?? "")?.[1] ?? "";
    expect(shown).toHaveLength(200);
    expect(shown.startsWith("urn:air:site.test:a b [31mc d:")).toBe(true);
  });

  it.each([
    [3, undefined],
    [4, true],
  ])("notes that %d addresses leave one out: %s", async (count, expected) => {
    const many = Array.from({ length: count }, (_, i) => `https://api.other.test/r${i}`);
    const { metadata } = await probe({ [CATALOG]: catalog(inline(card(...many))) });
    expect(metadata.mcpLoginUnknown).toBe(expected);
  });

  it("asks the guard of the caller for the card, the address and each redirect", async () => {
    const to = "https://tools.site.test/mcp";
    const { metadata, asked } = await probe(
      { ...declaring(REMOTE), [REMOTE]: redirect(to), [to]: challenge },
      { isAllowedTarget: (url) => url !== to },
    );
    expect(asked(REMOTE)).toBe(1);
    expect(asked(to)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
  });

  it("does not follow a card redirect to a private address", async () => {
    const to = "http://10.0.0.1/card.json";
    // The real fetch follows redirects by itself unless the guard is in place.
    const { asked } = await probe({
      [CATALOG]: catalog(linked()),
      [CARD_URL]: status(302, { location: to }),
      [to]: json(card(REMOTE)),
    });
    expect(asked(CARD_URL)).toBe(1);
    expect(asked(to)).toBe(0);
  });

  it("probes at most 3 addresses of thousands, from the first 10 remotes of a card", async () => {
    const many = Array.from({ length: 3000 }, (_, i) => `https://api.other.test/r${i}`);
    const { requests } = await probe({
      [CATALOG]: catalog(inline(card(...many)), inline(card(...many))),
    });
    const probed = requests.filter((r) => r.url.startsWith("https://api.other.test/r"));
    expect(new Set(probed.map((r) => r.url)).size).toBe(3);
  });

  it("does not read the 11th remote", async () => {
    const templates = Array.from({ length: 10 }, (_, i) => `https://api.other.test/{t}/${i}`);
    const { asked } = await probe({
      [CATALOG]: catalog(inline(card(...templates, REMOTE))),
      [REMOTE]: challenge,
    });
    expect(asked(REMOTE)).toBe(0);
  });

  it("does not read the 4th server card entry", async () => {
    const empty = inline({});
    const { asked } = await probe({
      [CATALOG]: catalog(empty, empty, empty, inline(card(REMOTE))),
      [REMOTE]: challenge,
    });
    expect(asked(REMOTE)).toBe(0);
  });

  it("ignores a template and a remote of another type", async () => {
    const template = "https://api.other.test/%7Btenant%7D/mcp";
    const data = {
      remotes: [
        { type: "streamable-http", url: "https://api.other.test/{tenant}/mcp" },
        { type: "stdio", url: REMOTE },
      ],
    };
    const { asked } = await probe({
      [CATALOG]: catalog(inline(data)),
      [template]: challenge,
      [REMOTE]: challenge,
    });
    expect(asked(template) + asked(REMOTE)).toBe(0);
  });

  it.each([
    ["too large", { ...card(REMOTE), padding: "x".repeat(256 * 1024) }],
    ["too deeply nested", "nested"],
    ["no object", [card(REMOTE)]],
  ])("does not use an inline card that is %s", async (_label, data) => {
    const text = JSON.stringify({ entries: [inline(data)] });
    const nested = `{"remotes":${JSON.stringify(card(REMOTE).remotes)},"x":${"[".repeat(50_000)}${"]".repeat(50_000)}}`;
    const { metadata, asked } = await probe({
      [CATALOG]: typed(text.replace('"nested"', nested), "application/json"),
      [REMOTE]: challenge,
    });
    expect(asked(REMOTE)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
  });

  it("does not use a linked card over 256 KB", async () => {
    const { asked } = await probe({
      [CATALOG]: catalog(linked()),
      [CARD_URL]: json({ ...card(REMOTE), padding: "x".repeat(256 * 1024) }),
      [REMOTE]: challenge,
    });
    expect(asked(CARD_URL)).toBe(1);
    expect(asked(REMOTE)).toBe(0);
  });

  it.each([
    ["entries", { entries: "x" }],
    ["entry", { entries: [null, 1, "x", [], {}] }],
    ["type", { entries: [{ type: 1, url: CARD_URL }] }],
    ["url", { entries: [linked(1), linked("http://["), linked("ftp://x/"), linked({})] }],
    ["data", { entries: [inline("x"), inline(null), inline(1)] }],
    ["remotes", { entries: [inline({ remotes: "x" }), inline({ remotes: [null, 1, "x", []] })] }],
    [
      "remote fields",
      {
        entries: [
          inline({ remotes: [{ type: 1, url: REMOTE }, { type: "sse" }] }),
          inline(card(1, {}, "http://[", "ftp://x/", `https://${"u:p"}@api.other.test/mcp/`)),
          inline(card(`https://api.other.test/${"a".repeat(9000)}`, "")),
        ],
      },
    ],
  ])("takes a malformed %s as no server", async (_label, content) => {
    const { metadata, result, asked } = await probe({
      [CATALOG]: json(content),
      [CARD_URL]: json(card(REMOTE)),
      [REMOTE]: challenge,
    });
    expect(asked(REMOTE)).toBe(0);
    expect(metadata.mcpEndpoint).toBeUndefined();
    expect(result.status).toBe("fail");
  });
});

describe("what could not be checked", () => {
  it.each([
    ["a card without an answer", { [CARD_URL]: hang }],
    ["a card with HTTP 429", { [CARD_URL]: status(429) }],
    ["a card with HTTP 503", { [CARD_URL]: status(503) }],
    ["a declared address without an answer", { [REMOTE]: hang }],
    ["a declared address with HTTP 500", { [REMOTE]: status(500) }],
    ["a declared address with a 401 without the challenge", { [REMOTE]: status(401) }],
  ])("is a fail with mcpLoginUnknown for %s", async (_label, routes) => {
    const { metadata, result } = await probe({ ...declaring(REMOTE), ...routes }, { timeout: 50 });
    expect(metadata.mcpLoginUnknown).toBe(true);
    expect(metadata.mcpUnchecked).toBeUndefined();
    expect(result).toMatchObject({ status: "fail", score: 0 });
  });

  it.each([
    ["is unchecked", status(503), "error"],
    ["answers 401 without the challenge", status(401), "fail"],
  ])("is noted when a guessed address %s", async (_label, route, expected) => {
    const { metadata, result } = await probe({ [`${SITE}/mcp`]: route });
    expect(metadata.mcpLoginUnknown).toBe(true);
    expect(result.status).toBe(expected);
  });

  it.each([
    ["404", status(404)],
    ["501", status(501)],
    ["a name that does not exist", failure("ENOTFOUND")],
    ["a refused connection", failure("ECONNREFUSED")],
  ])("is not noted for %s", async (_label, route) => {
    const { metadata } = await probe({ ...declaring(REMOTE), [REMOTE]: route });
    expect(metadata.mcpLoginUnknown).toBeUndefined();
    vi.restoreAllMocks();
    const withoutCard = await probe({ ...declaring(REMOTE), [CARD_URL]: route });
    expect(withoutCard.metadata.mcpLoginUnknown).toBeUndefined();
  });

  it("is noted when the time is used up, and nothing is sent then", async () => {
    const log = serve({ [CARD_URL]: json(card(REMOTE)), [REMOTE]: challenge });
    const metadata = {
      baseUrl: SITE,
      wellKnown: { "ai-catalog.json": JSON.stringify({ entries: [linked()] }) },
    };
    const missed: McpMissed = {};
    const spent = AbortSignal.abort();
    expect(await findDeclaredMcp(metadata, OPTIONS, () => spent, missed)).toEqual({});
    expect(missed.declaredUnchecked).toBe(true);
    expect(log.fetched()).toEqual([]);
  });

  it("ends slow cards and dead addresses with the one budget", async () => {
    serve({ [CARD_URL]: hang, [`${CARD_URL}2`]: hang, [REMOTE]: hang });
    const entries = [inline(card(REMOTE)), linked(), linked(`${CARD_URL}2`)];
    const metadata = {
      baseUrl: SITE,
      wellKnown: { "ai-catalog.json": JSON.stringify({ entries }) },
    };
    const started = Date.now();
    const options = { ...OPTIONS, timeout: 5000 };
    await findDeclaredMcp(metadata, options, lazyBudget(150), {});
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("what was left unasked makes the login unknown", () => {
  const OPEN_AT = `${SITE}/api/agent`;
  const openServer = json({ jsonrpc: "2.0", id: 1, result: { supportedVersions: [] } });
  const unused = (n: number) => `${SITE}/unused/${n}`;
  const cardsAt = (count: number) => Array.from({ length: count }, (_, n) => linked(unused(n)));

  it.each<[string, Routes, true | undefined]>([
    ["a fourth card entry", { [CATALOG]: catalog(...cardsAt(4)) }, true],
    ["three card entries", { [CATALOG]: catalog(...cardsAt(3)) }, undefined],
    ["an eleventh remote", { [CATALOG]: catalog(inline(card(...Array(11).fill("{t}")))) }, true],
    ["ten remotes", { [CATALOG]: catalog(inline(card(...Array(10).fill("{t}")))) }, undefined],
    ["a card behind a login", { ...declaring(OPEN_AT), [CARD_URL]: status(401) }, true],
    [
      "a card behind a login before an open server",
      { [CATALOG]: catalog(linked(), inline(card(OPEN_AT))), [CARD_URL]: status(401) },
      true,
    ],
    [
      "entries and remotes after an open server",
      {
        [CATALOG]: catalog(inline(card(OPEN_AT, ...Array(10).fill("{t}"))), ...cardsAt(3)),
      },
      undefined,
    ],
  ])("for %s", async (_label, routes, expected) => {
    const { metadata, result } = await probe({ [OPEN_AT]: openServer, ...routes });
    expect(metadata.mcpLoginUnknown).toBe(expected);
    expect(result.status).not.toBe("error");
  });

  it("asks for a card behind a login once", async () => {
    const log = await probe({ ...declaring(OPEN_AT), [CARD_URL]: status(401) });
    await mcpServerCard.run([], log.metadata);
    expect(log.asked(CARD_URL)).toBe(1);
  });
});

describe("one request for one card", () => {
  const routes = { ...declaring(REMOTE), [REMOTE]: challenge };

  it("serves the probe and the mcp-server-card check", async () => {
    const log = serve({ ...routes, [`${SITE}/`]: typed("<title>T</title>", "text/html") });
    const report = await runAudit(`${SITE}/`, OPTIONS, undefined, [mcpServerCard]);
    const check = report.categories
      .flatMap((c) => c.checks)
      .find((r) => r.id === "mcp-server-card");
    expect(check).toMatchObject({ status: "pass" });
    expect(check?.message).toContain("(MCP endpoint)");
    expect(log.asked(CARD_URL)).toBe(1);
  });

  it("fetches again for a copy of the metadata", async () => {
    const { metadata, asked } = await probe(routes);
    expect((await findMcpServerCard(metadata)).status).toBe("pass");
    expect(asked(CARD_URL)).toBe(1);
    expect((await findMcpServerCard(structuredClone(metadata))).status).toBe("pass");
    expect(asked(CARD_URL)).toBe(2);
  });

  it("is made by the check when the probe needed no card", async () => {
    const { metadata, asked } = await probe({ ...routes, [`${SITE}/mcp`]: challenge });
    expect(asked(CARD_URL)).toBe(0);
    expect((await findMcpServerCard(metadata)).status).toBe("pass");
    expect(asked(CARD_URL)).toBe(1);
  });

  it("is made again after a request that ran out of time", async () => {
    let calls = 0;
    const { metadata, asked } = await probe(
      {
        [CATALOG]: catalog(linked()),
        [CARD_URL]: (init) => (calls++ === 0 ? hang(init) : json(card(REMOTE))(init)),
      },
      { timeout: 50 },
    );
    expect((await findMcpServerCard(metadata)).status).toBe("pass");
    expect(asked(CARD_URL)).toBe(2);
  });

  it("is not made for the well-known card that the crawler has read", async () => {
    const own = `${SITE}/.well-known/mcp/server-card.json`;
    const { metadata, asked } = await probe({
      [CATALOG]: catalog(linked(own)),
      [own]: json(card(REMOTE)),
      [REMOTE]: challenge,
    });
    expect(metadata.declared?.mcp?.cardUrl).toBe(own);
    expect((await findMcpServerCard(metadata as SiteMetadata)).status).toBe("pass");
    // The crawler's own request and the card of the endpoint.
    expect(asked(own)).toBe(1);
  });
});

describe("OAuth discovery and a declared MCP server", () => {
  const OWN_AS = "https://auth.site.test";
  const THEIR_AS = "https://auth.other.test";
  const THEIR_PRM = "https://api.other.test/.well-known/prm";
  const asMetadata = (issuer: string, methods: string[] = ["S256"]) =>
    json({
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      code_challenge_methods_supported: methods,
    });
  const prm = (resource: string, server: string) =>
    json({ resource, authorization_servers: [server] });
  const home = { [`${SITE}/`]: typed("<title>T</title>", "text/html") };
  /** The declared server, with an authorization server that has no PKCE. */
  const theirs = {
    ...declaring(REMOTE),
    [REMOTE]: challenge,
    [THEIR_PRM]: prm(REMOTE, THEIR_AS),
    [`${THEIR_AS}/.well-known/oauth-authorization-server`]: asMetadata(THEIR_AS, []),
  };
  const ownChain = {
    [`${SITE}/.well-known/oauth-protected-resource`]: prm(`${SITE}/`, OWN_AS),
    [`${OWN_AS}/.well-known/oauth-authorization-server`]: asMetadata(OWN_AS),
  };

  async function audit(routes: Routes) {
    const log = serve({ ...home, ...routes });
    const report = await runAudit(`${SITE}/`, OPTIONS, undefined, agentAuthChecks);
    const checks = report.categories.flatMap((c) => c.checks);
    const of = (id: string) => checks.find((c) => c.id === id);
    const outcome = [of("oauth-discovery"), of("pkce-s256")].map((c) => [c?.status, c?.message]);
    return { of, outcome, ...log };
  }

  it.each([
    ["its own chain", ownChain, THEIR_AS],
    [
      "its own authorization server",
      { [`${SITE}/.well-known/oauth-authorization-server`]: asMetadata(SITE) },
      THEIR_AS,
    ],
    ["its own chain, with a server that hangs", ownChain, THEIR_AS],
  ])("leaves a website with %s as it is", async (label, own, their) => {
    const before = await audit(own);
    vi.restoreAllMocks();
    const routes = label.endsWith("hangs")
      ? { ...theirs, [`${their}/.well-known/oauth-authorization-server`]: hang }
      : theirs;
    const after = await audit({ ...own, ...routes });
    expect(after.of("pkce-s256")?.status).toBe("pass");
    expect(after.outcome).toEqual(before.outcome);
    expect(
      after.requests.filter((r) => r.url.includes("oauth-authorization-server")),
    ).not.toContainEqual(expect.objectContaining({ url: expect.stringContaining(their) }));
  });

  it("uses the declared server when the website has nothing of its own", async () => {
    const { of } = await audit({
      ...theirs,
      [`${THEIR_AS}/.well-known/oauth-authorization-server`]: asMetadata(THEIR_AS),
    });
    expect(of("oauth-discovery")?.status).toBe("pass");
    expect(of("pkce-s256")?.status).toBe("pass");
  });

  it.each([
    "http://169.254.169.254/prm",
    "http://10.0.0.1/prm",
  ])("never requests the resource metadata at %s without a guard of the caller", async (url) => {
    const { asked, of } = await audit({
      ...declaring(REMOTE),
      [REMOTE]: status(401, { "www-authenticate": `Bearer resource_metadata="${url}"` }),
      [url]: prm(REMOTE, THEIR_AS),
    });
    expect(of("mcp-auth")?.status).toBe("partial");
    expect(asked(url)).toBe(0);
  });

  it("never requests an authorization server at a private address", async () => {
    const server = "http://10.0.0.1";
    const { requests } = await audit({ ...theirs, [THEIR_PRM]: prm(REMOTE, server) });
    expect(requests.map((r) => r.url)).toContain(THEIR_PRM);
    expect(requests.filter((r) => r.url.startsWith(server))).toEqual([]);
  });

  it("writes no MCP line into AGENTS.md for a declared server", async () => {
    const answer = json({ jsonrpc: "2.0", id: 1, result: { supportedVersions: [] } });
    const line = "Model Context Protocol server available";
    const written = async (routes: Routes) => {
      const { metadata } = await probe(routes);
      expect(metadata.mcpInit?.success).toBe(true);
      return generateAgentsMd({ baseUrl: SITE, pages: [], metadata });
    };
    expect(await written({ [`${SITE}/mcp`]: answer })).toContain(line);
    vi.restoreAllMocks();
    expect(await written({ ...declaring(REMOTE), [REMOTE]: answer })).not.toContain(line);
  });
});
