import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aiCatalogManifest,
  discoveryChecks,
  evaluateAiCatalog,
} from "../../src/audit/checks/discovery.js";
import { allChecks } from "../../src/audit/checks/index.js";
import { runAudit } from "../../src/audit/engine.js";
import type { AuditReport, SiteMetadata } from "../../src/audit/types.js";
import { expectLinearCost } from "../helpers/linear-cost.js";

const SITE = "https://example.com";
const TYPE = "application/a2a-agent-card+json";
const CARD = "application/mcp-server-card+json";
const entry = (over: Record<string, unknown> = {}) => ({
  identifier: "urn:air:example.com:agent:one",
  type: TYPE,
  url: `${SITE}/agent.json`,
  ...over,
});
const catalog = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ specVersion: "1.0", entries: [entry()], ...over });
const evaluate = (raw: string | undefined) => evaluateAiCatalog(raw, SITE);
const withEntry = (e: unknown) => evaluate(catalog({ entries: [e] }));

describe("ai-catalog-manifest", () => {
  it("is a tracked weight-0 agent-discovery check registered in discoveryChecks", () => {
    expect(aiCatalogManifest).toMatchObject({
      id: "ai-catalog-manifest",
      name: "AI Catalog",
      category: "agent-discovery",
      weight: 0,
      severity: "info",
      tracked: true,
    });
    expect(discoveryChecks).toContain(aiCatalogManifest);
  });

  it("reads the well-known file of the crawler", async () => {
    const metadata: SiteMetadata = { baseUrl: SITE, wellKnown: { "ai-catalog.json": catalog() } };
    expect(await aiCatalogManifest.run([], metadata)).toMatchObject({
      status: "pass",
      score: 100,
    });
  });

  it("skips without a file", () => {
    const result = evaluate(undefined);
    expect(result).toMatchObject({ status: "skip", score: 0 });
    expect(result.fixSnippet).toBeUndefined();
  });

  it.each(["", "not json", "[]", "null", '"x"'])("fails a body %j", (raw) => {
    expect(evaluate(raw)).toMatchObject({ status: "fail", score: 0 });
  });

  it.each(["1.0", "0.9", "1.7", "0.1"])("accepts specVersion %s without a host", (specVersion) => {
    const result = evaluate(catalog({ specVersion }));
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toBe(`AI Catalog ${specVersion}: 1 of 1 entries valid`);
    expect(result.details).toBe(`urn:air:example.com:agent:one (${TYPE})`);
    expect(result.fixSnippet).toBeUndefined();
  });

  it.each([
    [1.0, '"Major.Minor"'],
    ["1", '"Major.Minor"'],
    ["1.0.0", '"Major.Minor"'],
    [" 1.0", '"Major.Minor"'],
    ["2.0", "unsupported major"],
    ["10.0", "unsupported major"],
    [undefined, "missing"],
  ])("fails specVersion %j and says why", (specVersion, why) => {
    const result = evaluate(catalog({ specVersion }));
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain("specVersion");
    expect(result.message).toContain(why);
  });

  it.each([
    [undefined, "`entries` is missing or not an array"],
    [{}, "`entries` is missing or not an array"],
    [[], "lists no entries"],
  ])("fails entries %j", (entries, why) => {
    const result = evaluate(catalog({ entries }));
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain(why);
  });

  it.each([
    ["a relative url", entry({ url: "cards/a.json" })],
    ["an http url", entry({ url: "http://other.example/a.json" })],
    ["data: null", entry({ url: undefined, data: null })],
    ["string data", entry({ url: undefined, data: "x" })],
    ["a free-text type", entry({ type: "anything" })],
    ["a nested catalog", entry({ type: "application/ai-catalog+json" })],
    ["unknown members", entry({ extra: { a: 1 } })],
  ])("accepts an entry with %s", (_, e) => {
    expect(withEntry(e)).toMatchObject({ status: "pass", score: 100 });
  });

  it.each([
    ["is not an object", "x", "not an object"],
    ["is an array", [], "not an object"],
    ["has no identifier", entry({ identifier: undefined }), "identifier"],
    ["has a blank identifier", entry({ identifier: "  " }), "identifier"],
    ["has a number as identifier", entry({ identifier: 1 }), "identifier"],
    ["has no type", entry({ type: undefined }), "type missing"],
    ["has a blank type", entry({ type: "" }), "type missing"],
    ["has url and data", entry({ data: {} }), "both url and data"],
    ["has url and data: null", entry({ data: null }), "both url and data"],
    ["has neither", entry({ url: undefined }), "neither url nor data"],
    ["has a blank url", entry({ url: "  " }), "url is not"],
    ["has a url that is no string", entry({ url: null }), "url is not"],
    ["has a mailto url", entry({ url: "mailto:a@example.com" }), "url is not"],
    ["has a javascript url", entry({ url: "javascript:alert(1)" }), "url is not"],
    ["has an unreadable url", entry({ url: "http://[" }), "url is not"],
  ])("fails an entry that %s", (_, e, why) => {
    const result = withEntry(e);
    expect(result).toMatchObject({ status: "fail", score: 0 });
    expect(result.message).toContain("entries[0]");
    expect(result.message).toContain(why);
    expect(result.fixSnippet).toContain("urn:air:example.com:mcp:server");
  });

  it("passes with some invalid entries, and says how many and which", () => {
    const bad = entry({ type: undefined });
    const result = evaluate(catalog({ entries: [bad, entry(), bad, bad, bad] }));
    expect(result).toMatchObject({ status: "pass", score: 100 });
    expect(result.message).toContain("1 of 5 entries valid; 4 not valid: entries[0]");
    expect(result.message).toContain("entries[3]");
    expect(result.message).not.toContain("entries[4]");
    expect(result.message).toContain("(+1 more)");
    expect(result.details?.split("\n")).toHaveLength(1);
  });

  it("names the first 3 problems of a failed file, the version first", () => {
    const bad = entry({ type: undefined });
    const { message } = evaluate(catalog({ specVersion: "2.0", entries: [bad, bad, bad] }));
    expect(message).toContain('specVersion "2.0"');
    expect(message).toContain("entries[1]");
    expect(message).not.toContain("entries[2]");
    expect(message).toContain("(+1 more)");
  });

  it("lists at most 10 entries and cuts long strings of the website", () => {
    const long = "a".repeat(10_000);
    const entries = Array.from({ length: 12 }, () => entry({ identifier: long, type: long }));
    const result = evaluate(catalog({ entries }));
    expect(result.details?.split("\n")).toHaveLength(10);
    expect(result.details?.length).toBeLessThan(2500);
    const invalid = evaluate(catalog({ entries: [entry({ identifier: long, type: 1 })] }));
    expect(invalid.message.length).toBeLessThan(300);
    // Digits, so that the version is well formed and the message repeats it.
    const digits = "0".repeat(10_000);
    const higher = evaluate(catalog({ specVersion: `2.${digits}` }));
    expect(higher).toMatchObject({ status: "fail" });
    expect(higher.message.length).toBeLessThan(200);
    const minor = evaluate(catalog({ specVersion: `1.${digits}` }));
    expect(minor).toMatchObject({ status: "pass" });
    expect(minor.message.length).toBeLessThan(200);
  });

  it("keeps one line for each entry", () => {
    const result = withEntry(entry({ identifier: "a\nb\u001b[31m" }));
    expect(result.details).not.toContain("\n");
    expect(result.details).not.toContain("\u001b");
  });

  it("treats prototype-like names as ordinary members", () => {
    const raw = `{"specVersion":"1.0","__proto__":{"a":1},"entries":[{"identifier":"__proto__","type":"constructor","__proto__":{"url":"https://example.com"},"data":1}]}`;
    expect(evaluate(raw)).toMatchObject({ status: "pass", score: 100 });
    const inherited = `{"specVersion":"1.0","entries":[{"identifier":"a","type":"b","__proto__":{"data":1}}]}`;
    expect(evaluate(inherited)).toMatchObject({ status: "fail" });
  });

  it("takes linear time and a short message for a file full of junk", async () => {
    const junk = (n: number) =>
      `{"specVersion":"1.0","entries":[${Array(n).fill('{"url":0}').join(",")}]}`;
    const result = evaluate(junk(200_000));
    expect(result.message).toContain("(+199997 more)");
    expect(result.message.length).toBeLessThan(500);
    await expectLinearCost(evaluate, junk, 25_000);
  }, 60_000);
});

describe("ai-catalog-manifest moves no score", () => {
  const html = `<html lang="en"><head><title>Example</title></head><body><main><h1>Example</h1><p>${"A plain sentence about the product. ".repeat(20)}</p></main></body></html>`;

  let fetchMock: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("", { status: 404 }));
  });
  afterEach(() => fetchMock.mockRestore());

  const audit = (raw: string | undefined, body = html): Promise<AuditReport> =>
    runAudit(
      SITE,
      {
        prefetchedPages: [
          {
            url: SITE,
            status: 200,
            html: body,
            headers: { "content-type": "text/html" },
            responseTime: 100,
          },
        ],
        prefetchedMetadata: {
          baseUrl: SITE,
          llmsTxt: "# Example",
          wellKnown: { "ai-catalog.json": raw },
        },
      },
      undefined,
      allChecks,
    );

  const scored = (report: AuditReport) => ({
    overallScore: report.overallScore,
    grade: report.grade,
    categories: report.categories.map((c) => ({ id: c.id, score: c.score })),
    topIssues: report.topIssues,
    warnings: report.warnings,
  });
  const found = (report: AuditReport) =>
    report.categories.flatMap((c) => c.checks).find((c) => c.id === "ai-catalog-manifest");

  it("scores absent, valid and invalid catalogs alike", async () => {
    // No MCP server card entry: that would be evidence for `mcp-discovery`.
    const absent = await audit(undefined);
    const valid = await audit(catalog());
    const invalid = await audit(catalog({ specVersion: "2.0" }));

    expect(found(absent)).toMatchObject({ status: "skip", tracked: true });
    expect(found(valid)).toMatchObject({ status: "pass", tracked: true });
    expect(found(invalid)).toMatchObject({ status: "fail", tracked: true });
    const discovery = absent.categories.find((c) => c.id === "agent-discovery")?.score;
    expect(discovery).toBeGreaterThan(0);
    expect(discovery).toBeLessThan(100);
    expect(scored(valid)).toEqual(scored(absent));
    expect(scored(invalid)).toEqual(scored(absent));
  });

  const checkOf = (report: AuditReport, id: string) =>
    report.categories.flatMap((c) => c.checks).find((c) => c.id === id);
  const expectSameScores = (reports: AuditReport[], id: string, statuses: string[]) => {
    expect(reports.map((report) => checkOf(report, id)?.status)).toEqual(statuses);
    expect(checkOf(reports[0], id)).toMatchObject({ tracked: true });
    for (const report of reports) expect(scored(report)).toEqual(scored(reports[0]));
  };

  it("scores every outcome of mcp-server-card alike", async () => {
    // Inline cards without `remotes`: nothing for `mcp-discovery`.
    const withCard = (data: Record<string, unknown>) =>
      audit(catalog({ entries: [entry(), { ...entry({ url: undefined, data }), type: CARD }] }));
    const card = { name: "n", version: "1", description: "d" };
    const reports = [
      // Not a card entry, so the catalogs differ only in what the check reads.
      await audit(catalog()),
      await withCard(card),
      await withCard({
        ...card,
        name: "com.example/n",
        $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
      }),
      await withCard({ name: "n" }),
      await withCard({ padding: "x".repeat(300_000) }),
    ];
    expectSameScores(reports, "mcp-server-card", ["skip", "pass", "pass", "fail", "fail"]);
  });

  it("scores every outcome of webmcp-imperative alike", async () => {
    // Same length, so that checks which measure the HTML see no difference.
    const token = (feature: string) => {
      const json = Buffer.from(JSON.stringify({ feature }));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(json.length);
      return Buffer.concat([Buffer.alloc(65), length, json]).toString("base64");
    };
    const withPage = (call: string, feature = "WebGPU") =>
      audit(
        undefined,
        html.replace(
          "</body>",
          `<meta http-equiv="origin-trial" content="${token(feature)}"><script>${call}</script></body>`,
        ),
      );
    const reports = [
      await withPage("window.toolManagex.registerTool({})"),
      await withPage("window.toolManager.registerTool({})"),
      await withPage("window.toolManagex.registerTool({})", "WebMCP"),
    ];
    expectSameScores(reports, "webmcp-imperative", ["skip", "pass", "pass"]);
  });

  it("is not among the checks that carry weight", () => {
    const ids = allChecks.filter((c) => !c.tracked && c.weight > 0).map((c) => c.id);
    expect(ids).not.toContain("ai-catalog-manifest");
    expect(allChecks.filter((c) => c.id === "ai-catalog-manifest")).toHaveLength(1);
  });
});
