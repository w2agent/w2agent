import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agentAuthChecks } from "../../src/audit/checks/agent-auth.js";
import {
  evaluateAiCatalog,
  findMcpServerCard,
  markdownAlternate,
} from "../../src/audit/checks/discovery.js";
import { apiEndpoints, mcpDiscovery } from "../../src/audit/checks/protocols.js";
import { applyNaCascade } from "../../src/audit/engine.js";
import type { CheckResult, FetchedPage, SiteMetadata } from "../../src/audit/types.js";
import { parseLinkHeader } from "../../src/shared/link-header.js";

const metadata = (over: Partial<SiteMetadata> = {}): SiteMetadata => ({
  baseUrl: "https://example.com",
  robotsTxt: null,
  sitemapXml: null,
  llmsTxt: null,
  openapi: null,
  wellKnown: {},
  ...over,
});

const run = async (id: string, meta = metadata()): Promise<CheckResult> => {
  const checks = [...agentAuthChecks, apiEndpoints, mcpDiscovery, markdownAlternate];
  const check = checks.find((c) => c.id === id);
  if (!check) throw new Error(`no check ${id}`);
  return check.run([] as FetchedPage[], meta, { isAllowedTarget: () => false } as never);
};

const json = (snippet = "") =>
  snippet
    .split("\n")
    .filter((line) => !line.startsWith("#"))
    .join("\n");

const serverCard = (card: unknown) =>
  findMcpServerCard(
    metadata({ wellKnown: { "mcp/server-card.json": JSON.stringify(card) } }),
    () => false,
  );

/** Each `Link:` example of a text, as the header value. */
const linkExamples = (text: string) =>
  [...text.matchAll(/Link: (<[^`\n]*?")(?=`| -->|$)/gm)].map((m) => m[1]);

describe("fix snippets pass the checks they are for", () => {
  it("AI Catalog, also as the snippet of mcp-discovery", async () => {
    const fromCheck = evaluateAiCatalog("[]", "https://example.com").fixSnippet;
    // Producers name the version they implement; 1.0 is reserved for the final specification.
    expect(JSON.parse(json(fromCheck)).specVersion).toBe("0.9");
    expect(evaluateAiCatalog(json(fromCheck), "https://example.com")).toMatchObject({
      score: 100,
    });
    const fromDiscovery = (await run("mcp-discovery")).fixSnippet;
    expect(json(fromDiscovery)).toBe(json(fromCheck));
  });

  it("MCP server card, with the final shape", async () => {
    const failed = await serverCard({ name: "x" });
    expect(failed.status).toBe("fail");
    const fixed = await serverCard(JSON.parse(json(failed.fixSnippet)));
    expect(fixed).toMatchObject({ status: "pass", score: 100, fixSnippet: undefined });
    expect(fixed.message).not.toContain("older card shape");

    const older = await serverCard({ name: "x", version: "1", description: "d" });
    expect(older.status).toBe("pass");
    expect(older.fixSnippet).toBe(failed.fixSnippet);
    expect((await findMcpServerCard(metadata(), () => false)).fixSnippet).toBeUndefined();
  });

  it("API catalog", async () => {
    const snippet = (await run("api-catalog-rfc9727")).fixSnippet;
    const meta = metadata({ wellKnown: { "api-catalog": json(snippet) } });
    expect(await run("api-catalog-rfc9727", meta)).toMatchObject({ score: 100 });
  });

  it("gives no snippet for an unmeasured MCP probe", async () => {
    const mcpUnchecked = { url: "https://example.com/mcp", reason: "timed out" };
    const result = await run("mcp-discovery", metadata({ mcpUnchecked }));
    expect(result.status).toBe("error");
    expect(result.fixSnippet).toBeUndefined();
  });
});

describe("Link header examples", () => {
  const guide = (name: string) =>
    readFileSync(
      resolve(import.meta.dirname, `../../../../skills/w2agent/references/checks/${name}.md`),
      "utf8",
    );

  it("names the API file and the catalog, in the snippets and in the guides", async () => {
    const texts = [guide("agent-auth"), guide("agent-protocols")];
    for (const id of ["openapi-spec", "public-api", "api-endpoints"]) {
      texts.push((await run(id)).fixSnippet ?? "");
    }
    for (const text of texts) {
      const [example] = linkExamples(text);
      expect(parseLinkHeader(example ?? "").map((l) => [l.href, ...l.rel])).toEqual([
        ["https://api.example.com/openapi.json", "service-desc"],
        ["/.well-known/api-catalog", "api-catalog"],
      ]);
    }
  });

  it("names the Markdown version, in the snippet and in the guide", async () => {
    for (const text of [
      (await run("markdown-alternate")).fixSnippet,
      guide("markdown-alternate"),
    ]) {
      const examples = linkExamples(text ?? "");
      expect(examples.length).toBeGreaterThan(0);
      for (const example of examples) {
        expect(parseLinkHeader(example)).toMatchObject([
          { rel: ["alternate"], type: "text/markdown" },
        ]);
      }
    }
  });
});

describe("a check that does not apply", () => {
  it("keeps no snippet", async () => {
    const results = await Promise.all(
      ["public-api", "openapi-spec", "api-catalog-rfc9727"].map((id) => run(id)),
    );
    const byId = new Map(applyNaCascade(results, metadata()).map((r) => [r.id, r]));
    for (const id of ["openapi-spec", "api-catalog-rfc9727"]) {
      expect(byId.get(id)).toMatchObject({ status: "skip", fixSnippet: undefined });
    }
    expect(byId.get("public-api")?.fixSnippet).toBeDefined();
  });
});
