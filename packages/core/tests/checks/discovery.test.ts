import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentAuthChecks } from "../../src/audit/checks/agent-auth.js";
import {
  discoveryChecks,
  findMcpServerCard,
  llmsTxtExists,
  llmsTxtLinksResolve,
  llmsTxtValid,
  markdownAlternate,
  mcpServerCard,
  wellKnownAgentCard,
} from "../../src/audit/checks/discovery.js";
import type { CheckResult, FetchedPage, SiteMetadata } from "../../src/audit/types.js";

const baseMeta: SiteMetadata = {
  baseUrl: "https://example.com",
  wellKnown: {},
};

const basePage: FetchedPage = {
  url: "https://example.com",
  status: 200,
  html: "<html><body>test</body></html>",
  headers: {},
  responseTime: 100,
};

describe("llms-txt-exists", () => {
  it("passes when llms.txt exists", () => {
    const result = llmsTxtExists.run([basePage], {
      ...baseMeta,
      llmsTxt: "# My Site\n> Description\n## Docs\n- [Page](https://example.com/page)",
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
  });

  it("fails when no llms.txt", () => {
    const result = llmsTxtExists.run([basePage], baseMeta);
    expect(result).toMatchObject({ status: "fail", score: 0 });
  });

  it("fail message does not claim LLMs can't discover the site (llms.txt is not a discovery standard)", () => {
    const result = llmsTxtExists.run([basePage], baseMeta) as CheckResult;
    expect(result.message).not.toMatch(/can't discover/i);
    expect(result.message).toMatch(/llms\.txt/);
  });
});

describe("llms.txt weights (rubric P1-12: narrow value, M3 maturity)", () => {
  const llmsIds = ["llms-txt-exists", "llms-txt-valid", "llms-txt-links-resolve"];
  const withLlms = {
    ...baseMeta,
    llmsTxt: "# My Site\n\n> Desc\n\n## Docs\n\n- [Docs](https://example.com/docs)",
  };

  it("each llms.txt check is defined at weight 0.5", () => {
    for (const id of llmsIds) {
      expect({ id, weight: discoveryChecks.find((c) => c.id === id)?.weight }).toEqual({
        id,
        weight: 0.5,
      });
    }
  });

  it("every result branch carries weight 0.5, so scoring cannot drift from the definition", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("ok", { status: 200, headers: { "content-type": "text/html" } }),
    );
    try {
      const results: CheckResult[] = [
        llmsTxtExists.run([basePage], baseMeta) as CheckResult,
        llmsTxtExists.run([basePage], withLlms) as CheckResult,
        llmsTxtValid.run([basePage], baseMeta) as CheckResult,
        llmsTxtValid.run([basePage], withLlms) as CheckResult,
        await llmsTxtLinksResolve.run([basePage], baseMeta),
        await llmsTxtLinksResolve.run([basePage], { ...baseMeta, llmsTxt: "# No links" }),
        await llmsTxtLinksResolve.run([basePage], withLlms),
      ];
      for (const r of results) {
        expect({ id: r.id, status: r.status, weight: r.weight }).toMatchObject({ weight: 0.5 });
      }
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("retired discovery checks (rubric P1-5)", () => {
  it("agents.json, ARA and ai-plugin.json are no longer audited", () => {
    const ids = discoveryChecks.map((c) => c.id);
    for (const id of ["well-known-agents-json", "well-known-ara", "well-known-ai-plugin"]) {
      expect(ids).not.toContain(id);
    }
  });
});

describe("llms-txt-valid", () => {
  it("validates spec compliance", () => {
    const result = llmsTxtValid.run([basePage], {
      ...baseMeta,
      llmsTxt:
        "# My Site\n\n> A great site for testing\n\n## Documentation\n\n- [Docs](https://example.com/docs): Main docs",
    });
    expect(result.score).toBe(100);
  });

  it("partial for incomplete llms.txt", () => {
    const result = llmsTxtValid.run([basePage], {
      ...baseMeta,
      llmsTxt: "# My Site\nSome content without proper format",
    });
    expect(result.score).toBeGreaterThan(0);
    expect(result.score).toBeLessThan(100);
  });

  it("skips when no llms.txt", () => {
    const result = llmsTxtValid.run([basePage], baseMeta);
    expect(result.status).toBe("skip");
  });
});

describe("well-known-agent-card (A2A v1.0 validation, P1-10)", () => {
  const V1_CARD = {
    name: "Recipe Agent",
    description: "Helps with recipes",
    supportedInterfaces: [
      { url: "https://example.com/a2a/v1", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    ],
    provider: { organization: "Example", url: "https://example.com" },
    version: "1.0.0",
    capabilities: {},
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "recipes", name: "Recipes", description: "Find recipes", tags: ["cooking"] }],
  };
  const V03_CARD = {
    name: "Recipe Agent",
    description: "Helps with recipes",
    url: "https://example.com/a2a",
    preferredTransport: "JSONRPC",
    version: "1.0.0",
    capabilities: {},
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "recipes", name: "Recipes", description: "Find recipes", tags: ["cooking"] }],
  };
  const run = (card: unknown) =>
    wellKnownAgentCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "agent-card.json": typeof card === "string" ? card : JSON.stringify(card) },
    }) as CheckResult;
  const withInterfaces = (...urls: string[]) => ({
    ...V1_CARD,
    supportedInterfaces: urls.map((url) => ({
      url,
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    })),
  });

  it("a card with every v1.0 required field and a real A2A interface passes", () => {
    const result = run(V1_CARD);
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("v1.0");
  });

  it("the fix points non-passing sites at a real A2A endpoint, never at an auto-generated card", () => {
    // An endpoint-less generated card is a homepage stub; suggesting one would loop forever.
    for (const card of [undefined, withInterfaces("https://example.com/"), V03_CARD]) {
      const result =
        card === undefined
          ? (wellKnownAgentCard.run([basePage], baseMeta) as CheckResult)
          : run(card);
      expect(result.status).not.toBe("pass");
      expect(result.fixSnippet).toContain("Only if this site operates an A2A agent");
      expect(result.fixSnippet).toContain("--a2a-endpoint");
      expect(result.fixSnippet).toContain("never the site homepage");
    }
    expect(run(V1_CARD).fixSnippet).toBeUndefined();
  });

  it("an interface on another origin's root is a real endpoint, not a stub", () => {
    expect(run(withInterfaces("https://agent.example.net/"))).toMatchObject({
      status: "pass",
      score: 100,
    });
  });

  it.each([
    "https://example.com",
    "https://example.com/",
  ])("a v1.0 card whose interface is the site homepage (%s) is a stub: partial 50", (url) => {
    const result = run(withInterfaces(url));
    expect(result).toMatchObject({ status: "partial", score: 50 });
    expect(result.message).toContain("stub");
  });

  it("any homepage interface caps the card at partial, even next to a real endpoint", () => {
    const result = run(withInterfaces("https://example.com/a2a", "https://example.com/"));
    expect(result).toMatchObject({ status: "partial", score: 50 });
    expect(result.message).toContain("stub");
  });

  it("a v0.3 card (url + preferredTransport) is partial 50 and names what v1.0 needs", () => {
    const result = run(V03_CARD);
    expect(result).toMatchObject({ status: "partial", score: 50 });
    expect(result.message).toContain("v0.3");
    expect(result.message).toContain("supportedInterfaces");
    expect(result.message).not.toContain("stub");
  });

  it("a v0.3 card whose url is the site homepage is partial 50 and mentions both v0.3 and stub", () => {
    const result = run({ ...V03_CARD, url: "https://example.com/" });
    expect(result).toMatchObject({ status: "partial", score: 50 });
    expect(result.message).toContain("v0.3");
    expect(result.message).toContain("stub");
  });

  it("a canonical A2A 0.3 card without preferredTransport (optional, defaults to JSONRPC) is v0.3 partial 50", () => {
    const { preferredTransport: _, ...canonical } = V03_CARD;
    const result = run(canonical);
    expect(result).toMatchObject({ status: "partial", score: 50 });
    expect(result.message).toContain("v0.3");
  });

  it("a v0.3 card with preferredTransport but no capabilities or skills is still v0.3 partial 50", () => {
    expect(
      run({ name: "Agent", url: "https://example.com/a2a", preferredTransport: "JSONRPC" }),
    ).toMatchObject({ status: "partial", score: 50 });
  });

  it.each([
    ["{name, url} alone", {}],
    ["capabilities without skills", { capabilities: {} }],
    ["skills without capabilities", { skills: [] }],
  ])("%s is not a v0.3 card: fail 0", (_label, extra) => {
    expect(run({ name: "Agent", url: "https://example.com/a2a", ...extra })).toMatchObject({
      status: "fail",
      score: 0,
    });
  });

  it.each([
    "/a2a",
    "/",
  ])("a v0.3 card whose url is relative (%s) is not an A2A card: fail 0", (url) => {
    expect(run({ ...V03_CARD, url })).toMatchObject({ status: "fail", score: 0 });
  });

  it.each([
    "/a2a",
    "/",
    "ftp://example.com/a2a",
  ])("a v1.0 card whose interface url is not an absolute http(s) URL (%s) fails 0 naming supportedInterfaces", (url) => {
    const result = run(withInterfaces(url));
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain("supportedInterfaces");
  });

  it("a name-only card fails 0 and names the missing v1.0 fields", () => {
    const result = run({ name: "Example", url: "https://example.com/a2a" });
    expect(result).toMatchObject({ status: "fail", score: 0 });
    for (const field of ["description", "supportedInterfaces", "capabilities", "skills"]) {
      expect(result.message).toContain(field);
    }
  });

  it.each([
    "name",
    "description",
    "version",
    "supportedInterfaces",
    "capabilities",
    "defaultInputModes",
    "defaultOutputModes",
    "skills",
  ])("a v1.0 card without required %s does not pass", (field) => {
    const card: Record<string, unknown> = { ...V1_CARD };
    delete card[field];
    const result = run(card);
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain(field);
  });

  it.each([
    ["empty supportedInterfaces", { ...V1_CARD, supportedInterfaces: [] }],
    [
      "interface without protocolVersion",
      {
        ...V1_CARD,
        supportedInterfaces: [{ url: "https://example.com/a2a", protocolBinding: "JSONRPC" }],
      },
    ],
    [
      "interface without protocolBinding",
      {
        ...V1_CARD,
        supportedInterfaces: [{ url: "https://example.com/a2a", protocolVersion: "1.0" }],
      },
    ],
    [
      "interface without url",
      { ...V1_CARD, supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0" }] },
    ],
    ["skill without tags", { ...V1_CARD, skills: [{ id: "a", name: "A", description: "B" }] }],
    ["skill without id", { ...V1_CARD, skills: [{ name: "A", description: "B", tags: [] }] }],
    ["capabilities as an array", { ...V1_CARD, capabilities: [] }],
    ["defaultInputModes as a string", { ...V1_CARD, defaultInputModes: "text/plain" }],
  ])("%s does not pass", (_label, card) => {
    expect(run(card)).toMatchObject({ status: "fail", score: 0 });
  });

  it("fails when not present", () => {
    const result = wellKnownAgentCard.run([basePage], baseMeta);
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toMatch(/No \/\.well-known\/agent-card\.json/);
  });

  it.each([
    "[]",
    "null",
    "1",
    "{}",
    '{"name":""}',
    '{"name":42}',
    '{"error":"not found","path":"/.well-known/agent-card.json"}',
  ])("fails when the body is not an agent card (%s)", (body) => {
    expect(run(body)).toMatchObject({ status: "fail", score: 0 });
  });
});

describe("mcp-server-card (tracked, P1-9)", () => {
  const CARD = { name: "Example MCP", version: "2.0.0", description: "Example tools" };
  const MCP_ENDPOINT = "https://mcp.example.com/mcp/";
  const GITHUB_CATALOG = {
    specVersion: "1.0",
    entries: [
      {
        identifier: "urn:air:github.com:mcp:github-mcp-server",
        type: "application/mcp-server-card+json",
        url: "https://api.githubcopilot.com/mcp/server-card",
      },
    ],
  };
  const jsonResponse = (body: unknown, type = "application/mcp-server-card+json") =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": type } });

  function serve(routes: Record<string, () => Response>) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      return routes[url]?.() ?? new Response("not found", { status: 404 });
    });
  }
  const requested = (spy: ReturnType<typeof serve>) =>
    spy.mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is a tracked agent-discovery check with weight 0, no longer in agent-auth", () => {
    expect(mcpServerCard).toMatchObject({
      tracked: true,
      weight: 0,
      category: "agent-discovery",
    });
    expect(discoveryChecks).toContain(mcpServerCard);
    expect(agentAuthChecks.map((c) => c.id)).not.toContain("mcp-server-card");
  });

  it("shape 1: <MCP endpoint>/server-card (trailing slash stripped) passes", async () => {
    const spy = serve({ "https://mcp.example.com/mcp/server-card": () => jsonResponse(CARD) });
    const result = await mcpServerCard.run([basePage], { ...baseMeta, mcpEndpoint: MCP_ENDPOINT });
    expect(result).toMatchObject({ status: "pass", score: 100, weight: 0 });
    expect(result.message).toContain("MCP endpoint");
    expect(requested(spy)).toEqual(["https://mcp.example.com/mcp/server-card"]);
  });

  it("a catch-all site that echoes card-shaped JSON on every path earns no server card from same-origin fetches", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => jsonResponse(CARD, "application/json"));
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      catchAll: true,
      mcpEndpoint: "https://example.com/mcp",
      wellKnown: {
        "ai-catalog.json": JSON.stringify({
          entries: [{ type: "application/mcp-server-card+json", url: "/cards/mcp.json" }],
        }),
      },
    });
    expect(result.status).toBe("skip");
    expect(spy).not.toHaveBeenCalled();
  });

  it("under catch-all, an off-origin endpoint and catalog entry are still fetched and credited", async () => {
    const spy = serve({
      "https://api.githubcopilot.com/mcp/server-card": () => jsonResponse(CARD),
    });
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      catchAll: true,
      mcpEndpoint: MCP_ENDPOINT,
      wellKnown: { "ai-catalog.json": JSON.stringify(GITHUB_CATALOG) },
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(requested(spy)).toEqual([
      "https://mcp.example.com/mcp/server-card",
      "https://api.githubcopilot.com/mcp/server-card",
    ]);
  });

  it("the fetched shapes share one wall-clock budget, and the legacy card is still read after it is spent", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    const started = Date.now();
    const result = await findMcpServerCard(
      {
        ...baseMeta,
        mcpEndpoint: MCP_ENDPOINT,
        wellKnown: {
          "ai-catalog.json": JSON.stringify({
            entries: [1, 2, 3].map((n) => ({
              type: "application/mcp-server-card+json",
              url: `https://cards${n}.example.net/card.json`,
            })),
          }),
          "mcp/server-card.json": JSON.stringify(CARD),
        },
      },
      undefined,
      150,
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("legacy");
  });

  it("shape 2: an ai-catalog.json entry of type application/mcp-server-card+json is fetched off-origin and passes", async () => {
    serve({ "https://api.githubcopilot.com/mcp/server-card": () => jsonResponse(CARD) });
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "ai-catalog.json": JSON.stringify(GITHUB_CATALOG) },
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("ai-catalog.json entry");
    expect(result.message).toContain("https://api.githubcopilot.com/mcp/server-card");
  });

  it("shape 2 matches the media-type essence, ignoring parameters and case", async () => {
    serve({ "https://example.com/cards/a.json": () => jsonResponse(CARD) });
    const catalog = {
      entries: [
        { type: "application/json", url: "https://example.com/other.json" },
        { type: "Application/MCP-Server-Card+JSON; charset=utf-8", url: "/cards/a.json" },
      ],
    };
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "ai-catalog.json": JSON.stringify(catalog) },
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("https://example.com/cards/a.json");
  });

  it("shape 2 ignores entries of other types without fetching them", async () => {
    const spy = serve({ "https://example.com/other.json": () => jsonResponse(CARD) });
    const catalog = {
      entries: [{ type: "application/a2a-agent-card+json", url: "https://example.com/other.json" }],
    };
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "ai-catalog.json": JSON.stringify(catalog) },
    });
    expect(result.status).toBe("skip");
    expect(spy).not.toHaveBeenCalled();
  });

  it("shape 2 tries at most 3 catalog entries", async () => {
    const spy = serve({ "https://example.com/card-4.json": () => jsonResponse(CARD) });
    const catalog = {
      entries: [1, 2, 3, 4].map((i) => ({
        type: "application/mcp-server-card+json",
        url: `https://example.com/card-${i}.json`,
      })),
    };
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "ai-catalog.json": JSON.stringify(catalog) },
    });
    expect(result.status).toBe("skip");
    expect(requested(spy)).toEqual([1, 2, 3].map((i) => `https://example.com/card-${i}.json`));
  });

  it("shape 2 entries go through the isAllowedTarget hook: a refused off-origin entry is never fetched", async () => {
    const spy = serve({
      "https://api.githubcopilot.com/mcp/server-card": () => jsonResponse(CARD),
    });
    const result = await mcpServerCard.run(
      [basePage],
      {
        ...baseMeta,
        wellKnown: {
          "ai-catalog.json": JSON.stringify(GITHUB_CATALOG),
          "mcp/server-card.json": JSON.stringify({ ...CARD, name: "Legacy" }),
        },
      },
      { isAllowedTarget: (url) => new URL(url).hostname === "example.com" },
    );
    expect(requested(spy)).not.toContain("https://api.githubcopilot.com/mcp/server-card");
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("Legacy");
  });

  it("shape 3: the crawler's legacy /.well-known/mcp/server-card.json passes without fetching", async () => {
    const spy = serve({});
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "mcp/server-card.json": JSON.stringify(CARD) },
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("legacy");
    expect(spy).not.toHaveBeenCalled();
  });

  it("precedence: endpoint card wins over ai-catalog and legacy, and later shapes are not fetched", async () => {
    const spy = serve({
      "https://mcp.example.com/mcp/server-card": () => jsonResponse({ ...CARD, name: "Endpoint" }),
      "https://api.githubcopilot.com/mcp/server-card": () =>
        jsonResponse({ ...CARD, name: "Catalog" }),
    });
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      mcpEndpoint: MCP_ENDPOINT,
      wellKnown: {
        "ai-catalog.json": JSON.stringify(GITHUB_CATALOG),
        "mcp/server-card.json": JSON.stringify({ ...CARD, name: "Legacy" }),
      },
    });
    expect(result.message).toContain("Endpoint");
    expect(requested(spy)).toEqual(["https://mcp.example.com/mcp/server-card"]);
  });

  it("precedence: ai-catalog wins over legacy when the endpoint has no card", async () => {
    serve({
      "https://api.githubcopilot.com/mcp/server-card": () =>
        jsonResponse({ ...CARD, name: "Catalog" }),
    });
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      mcpEndpoint: MCP_ENDPOINT,
      wellKnown: {
        "ai-catalog.json": JSON.stringify(GITHUB_CATALOG),
        "mcp/server-card.json": JSON.stringify({ ...CARD, name: "Legacy" }),
      },
    });
    expect(result.message).toContain("Catalog");
  });

  it("first valid wins: an endpoint card missing fields does not block a valid legacy card", async () => {
    serve({ "https://mcp.example.com/mcp/server-card": () => jsonResponse({ name: "Endpoint" }) });
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      mcpEndpoint: MCP_ENDPOINT,
      wellKnown: { "mcp/server-card.json": JSON.stringify({ ...CARD, name: "Legacy" }) },
    });
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("Legacy");
  });

  it("an endpoint card not served as JSON is not a card", async () => {
    serve({
      "https://mcp.example.com/mcp/server-card": () => jsonResponse(CARD, "text/html"),
    });
    const result = await mcpServerCard.run([basePage], { ...baseMeta, mcpEndpoint: MCP_ENDPOINT });
    expect(result.status).toBe("skip");
  });

  it.each([
    ["name", { version: "1.0.0", description: "d" }],
    ["version", { name: "n", description: "d" }],
    ["description", { name: "n", version: "1.0.0" }],
  ])("a card missing %s fails 0 and names the field and where it was found", async (field, card) => {
    serve({});
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { "mcp/server-card.json": JSON.stringify(card) },
    });
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain(field);
    expect(result.message).toContain("/.well-known/mcp/server-card.json");
  });

  it("no card in any shape → skip", async () => {
    serve({});
    const result = await mcpServerCard.run([basePage], { ...baseMeta, mcpEndpoint: MCP_ENDPOINT });
    expect(result).toMatchObject({ status: "skip", score: 0 });
  });

  const CARD_TYPE = "application/mcp-server-card+json";
  const inline = (data: unknown) => ({ type: CARD_TYPE, data });
  const linked = (url: string) => ({ type: CARD_TYPE, url });
  const run = (entries: unknown[], wellKnown: Record<string, string> = {}) =>
    mcpServerCard.run([basePage], {
      ...baseMeta,
      wellKnown: { ...wellKnown, "ai-catalog.json": JSON.stringify({ entries }) },
    });
  const INLINE = "ai-catalog.json entry (inline)";
  const FINAL = {
    ...CARD,
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "com.example/mcp",
  };

  it("reads an inline card of the catalog without a request", async () => {
    const spy = serve({});
    const result = await run([inline(FINAL)]);
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toBe(`MCP server card at ${INLINE}: com.example/mcp v2.0.0`);
    expect(spy).not.toHaveBeenCalled();
  });

  it("reads an inline card on a catch-all site: the crawler checked the catalog", async () => {
    const result = await mcpServerCard.run([basePage], {
      ...baseMeta,
      catchAll: true,
      wellKnown: { "ai-catalog.json": JSON.stringify({ entries: [inline(FINAL)] }) },
    });
    expect(result.status).toBe("pass");
  });

  it("fails an inline card that lacks a field", async () => {
    const result = await run([inline({ name: "n", version: "1" })]);
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain(`${INLINE} is missing description`);
  });

  it("keeps the order of the catalog between inline and linked cards", async () => {
    serve({ "https://example.com/a.json": () => jsonResponse({ ...CARD, name: "Linked" }) });
    const card = inline({ ...CARD, name: "Inline" });
    expect((await run([card, linked("/a.json")])).message).toContain("Inline");
    expect((await run([linked("/a.json"), card])).message).toContain("Linked");
  });

  it("three bad inline cards do not push out a linked card", async () => {
    serve({ "https://example.com/a.json": () => jsonResponse(CARD) });
    const result = await run([inline({}), inline({}), inline({}), linked("/a.json")]);
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("https://example.com/a.json");
  });

  it("reads at most 3 inline cards", async () => {
    const result = await run([inline({}), inline({}), inline({}), inline(CARD)]);
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message.split("is missing")).toHaveLength(4);
  });

  it("three linked cards do not push out an inline card", async () => {
    serve({});
    const result = await run([linked("/1"), linked("/2"), linked("/3"), inline(CARD)]);
    expect(result.status).toBe("pass");
  });

  it.each([
    ["over 256 KB", JSON.stringify({ ...CARD, padding: "x".repeat(300_000) })],
    ["deeply nested", `{"name":${"[".repeat(140_000)}${"]".repeat(140_000)}}`],
  ])("reports an inline card that is %s as found but not read", async (_label, data) => {
    const catalog = `{"entries":[{"type":"${CARD_TYPE}","data":${data}}]}`;
    const meta = { ...baseMeta, wellKnown: { "ai-catalog.json": catalog } };
    const result = await mcpServerCard.run([basePage], meta);
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toBe(
      `MCP server card found but invalid: ${INLINE} is over 256 KB or too deeply nested to read`,
    );
    const withLegacy = await mcpServerCard.run([basePage], {
      ...meta,
      wellKnown: { ...meta.wellKnown, "mcp/server-card.json": JSON.stringify(CARD) },
    });
    expect(withLegacy.status).toBe("pass");
  });

  it.each([
    ["no $schema", { $schema: undefined }, "$schema differs"],
    ["another $schema", { $schema: "https://example.com/card.json" }, "$schema differs"],
    ["a plain name", { name: "cloudflare" }, "name differs"],
    ["two slashes", { name: "a/b/c" }, "name differs"],
    ["a space in the name", { name: "com.example/my server" }, "name differs"],
    ["an underscore before the slash", { name: "com_example/a" }, "name differs"],
    ["a name of 201 characters", { name: `a/${"b".repeat(199)}` }, "name differs"],
    ["neither", { $schema: 1, name: "cloudflare" }, "$schema and name differ"],
  ])("passes an older shape with %s and says so", async (_label, over, differs) => {
    const result = await run([inline({ ...FINAL, ...over })]);
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain(`(older card shape: ${differs} from the final one)`);
  });

  it.each([
    "a/b",
    `a/${"b".repeat(198)}`,
    "io.github.user-1/my_server.v2",
  ])("takes the name %s as final", async (name) => {
    const result = await run([inline({ ...FINAL, name })]);
    expect(result.message).not.toContain("older card shape");
  });

  it("does not judge the length of the description", async () => {
    const result = await run([inline({ ...FINAL, description: "d".repeat(5000) })]);
    expect(result.message).not.toContain("older card shape");
  });

  it("cuts long strings of the website and keeps one line", async () => {
    const long = await run([
      inline({ ...CARD, name: "n".repeat(5000), version: "9".repeat(5000) }),
    ]);
    expect(long.message).toContain(`: ${"n".repeat(200)} v${"9".repeat(128)} (older`);
    const lines = await run([inline({ ...CARD, name: "a\nb", version: "1\u001b2" })]);
    expect(lines.message).toContain("a b v1 2");
    const usual = "1".repeat(70);
    expect((await run([inline({ ...FINAL, version: usual })])).message).toContain(`v${usual}`);
  });

  it("leaves the old serverInfo shape failing", async () => {
    const result = await run([inline({ serverInfo: { name: "n", version: "1" } })]);
    expect(result.status).toBe("fail");
  });
});

describe("markdown-alternate", () => {
  it("detects markdown alternate links", () => {
    const html = readFileSync(resolve(__dirname, "../fixtures/with-schema.html"), "utf-8");
    const page: FetchedPage = { ...basePage, html };
    const result = markdownAlternate.run([page], baseMeta);
    expect(result.score).toBeGreaterThan(0);
  });

  it("fails without alternate links", () => {
    const result = markdownAlternate.run([basePage], baseMeta);
    expect(result.score).toBe(0);
  });

  const POINTER = '</index.md>; rel="alternate"; type="text/markdown"';
  const TAG = '<link rel="alternate" type="text/markdown" href="/index.md">';
  const withHeader = (link: string, html = basePage.html): FetchedPage => ({
    ...basePage,
    html,
    headers: { link },
  });
  const run = (...pages: FetchedPage[]) => markdownAlternate.run(pages, baseMeta);

  it("counts a Link header without a link tag", () => {
    expect(run(withHeader(POINTER))).toMatchObject({
      status: "pass",
      score: 25,
      message: "1 page(s) have markdown alternate links (1 in the Link header)",
      fixSnippet: undefined,
    });
  });

  it("counts a page with both once and does not mention the header", () => {
    expect(run(withHeader(POINTER, TAG))).toMatchObject({
      score: 25,
      message: "1 page(s) have markdown alternate links",
    });
  });

  it("says how many pages have it only in the header", () => {
    const pages = [withHeader(POINTER), withHeader(POINTER, TAG), { ...basePage, html: TAG }];
    expect(run(...pages)).toMatchObject({
      score: 75,
      message: "3 page(s) have markdown alternate links (1 in the Link header)",
    });
  });

  it.each([
    ["wrong rel", '</index.md>; rel="canonical"; type="text/markdown"'],
    ["wrong type", '</index.html>; rel="alternate"; type="text/html"'],
    ["no type", '</index.md>; rel="alternate"'],
    ["empty href", '<>; rel="alternate"; type="text/markdown"'],
    ["anchor", `${POINTER}; anchor="/other"`],
    ["malformed", '/index.md; rel=alternate; type=text/markdown, <; rel="alternate, <'],
    ["very long", "<".repeat(200_000)],
  ])("ignores a Link header: %s", (_name, link) => {
    expect(run(withHeader(link))).toMatchObject({ status: "fail", score: 0 });
  });

  it("reads a long Link header from its start", () => {
    const link = `${POINTER}, ${"</a>; rel=next, ".repeat(20_000)}`;
    expect(run(withHeader(link)).score).toBe(25);
  });

  it("finds it among other links, in any case and with several relations", () => {
    const link =
      '</style.css>; rel=preload, </index.md>; REL="Home ALTERNATE"; Type="Text/MarkDown"';
    expect(run(withHeader(link)).score).toBe(25);
  });

  it("reads a link tag in any case", () => {
    const html = '<LINK REL="Alternate" TYPE="Text/Markdown" HREF="/index.md">';
    expect(run({ ...basePage, html }).score).toBe(25);
  });
});
