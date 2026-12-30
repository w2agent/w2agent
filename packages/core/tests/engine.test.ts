import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentAuthChecks } from "../src/audit/checks/agent-auth.js";
import { allChecks } from "../src/audit/checks/index.js";
import { wellKnownUcp } from "../src/audit/checks/protocols.js";
import { reachChecks, reachGoogle, reachPerplexity } from "../src/audit/checks/reach.js";
import {
  applyNaCascade,
  clearChecks,
  computeCategoryScore,
  computeOverallScore,
  getRegisteredChecks,
  registerChecks,
  runAudit,
} from "../src/audit/engine.js";
import type {
  AuditReport,
  CategoryResult,
  Check,
  CheckResult,
  FetchedPage,
  MultiUaResponse,
  SiteMetadata,
} from "../src/audit/types.js";
import { RUBRIC_VERSION } from "../src/audit/types.js";
import { mapFailedChecksToFormats } from "../src/generate/from-audit.js";
import { RUBRIC_VERSION as indexRubricVersion } from "../src/index.js";

function loadFixture(name: string): string {
  return readFileSync(resolve(__dirname, "fixtures", name), "utf-8");
}

function makePage(html: string, url = "https://example.com"): FetchedPage {
  return {
    url,
    status: 200,
    html,
    headers: { "content-type": "text/html; charset=utf-8" },
    responseTime: 100,
  };
}

// Mock fetch globally so checks that probe remote URLs don't make real network
// calls (and don't hang on AbortSignal.timeout delays). Use mockImplementation
// (not mockResolvedValue) so each call gets a fresh Response body — a shared
// Response body is only readable once, which causes concurrent reads to hang.
let fetchMock: ReturnType<typeof vi.spyOn> | undefined;
beforeEach(() => {
  fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response("", { status: 404 }));
});
afterEach(() => {
  fetchMock?.mockRestore();
});

describe("check registry", () => {
  beforeEach(() => {
    clearChecks();
  });

  it("registers and retrieves checks", () => {
    registerChecks(allChecks);
    expect(getRegisteredChecks().length).toBeGreaterThan(30);
  });

  it("clears checks", () => {
    registerChecks(allChecks);
    clearChecks();
    expect(getRegisteredChecks()).toHaveLength(0);
  });
});

describe("individual check execution", () => {
  it("all checks return valid results against basic page", async () => {
    const html = loadFixture("basic-page.html");
    const page = makePage(html);
    const meta: SiteMetadata = {
      baseUrl: "https://example.com",
      robotsTxt: "User-agent: *\nAllow: /",
      sitemapXml:
        '<?xml version="1.0"?><urlset><url><loc>https://example.com/</loc></url></urlset>',
      wellKnown: {},
    };

    const validate = (r: any, checkId: string) => {
      expect(r.id).toBe(checkId);
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(100);
      expect(r.maxScore).toBe(100);
      expect(["pass", "fail", "partial", "skip", "error"]).toContain(r.status);
    };

    const promises: Promise<void>[] = [];
    for (const check of allChecks) {
      const result = check.run([page], meta);
      if (result instanceof Promise) {
        promises.push(result.then((r) => validate(r, check.id)));
      } else {
        validate(result, check.id);
      }
    }
    await Promise.all(promises);
  });

  it("well-structured page scores higher than bare page", () => {
    const richHtml = loadFixture("with-schema.html");
    const bareHtml = "<html><body><p>Hello</p></body></html>";

    const meta: SiteMetadata = {
      baseUrl: "https://example.com",
      wellKnown: {},
    };

    // Run a few key checks on both
    const schemaCheck = allChecks.find((c) => c.id === "schema-org-present")!;
    const richResult = schemaCheck.run([makePage(richHtml)], meta);
    const bareResult = schemaCheck.run([makePage(bareHtml)], meta);

    expect((richResult as any).score).toBeGreaterThan((bareResult as any).score);
  });
});

describe("check coverage", () => {
  it("has checks for all 7 categories", () => {
    const categories = new Set(allChecks.map((c) => c.category));
    expect(categories.size).toBe(7);
    expect(categories).toContain("bot-accessibility");
    expect(categories).toContain("structured-data");
    expect(categories).toContain("content-quality");
    expect(categories).toContain("agent-discovery");
    expect(categories).toContain("agent-protocols");
    expect(categories).toContain("technical");
    expect(categories).toContain("agent-auth");
  });

  it("has at least 35 checks total", () => {
    expect(allChecks.length).toBeGreaterThanOrEqual(35);
  });

  it("all checks have unique IDs", () => {
    const ids = allChecks.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("JS-heavy site warning heuristic", () => {
  // Mirror the heuristic from computeWarnings()
  function isJsHeavy(noJsScore: number, tokenScore: number): boolean {
    return noJsScore <= 30 || (noJsScore <= 50 && tokenScore <= 30);
  }

  it("detects pure SPA (no-js=0)", () => {
    expect(isJsHeavy(0, 0)).toBe(true);
  });

  it("detects SPA with no-js ≤ 30", () => {
    expect(isJsHeavy(20, 80)).toBe(true);
  });

  it("detects partial SSR with no-js ≤ 50 and token ≤ 30", () => {
    expect(isJsHeavy(40, 20)).toBe(true);
  });

  it("no warning when no-js is fine", () => {
    expect(isJsHeavy(80, 60)).toBe(false);
  });

  it("no warning when no-js is borderline but token-efficiency is fine", () => {
    expect(isJsHeavy(45, 60)).toBe(false);
  });

  it("boundary: no-js=30 triggers warning", () => {
    expect(isJsHeavy(30, 80)).toBe(true);
  });

  it("boundary: no-js=31 does not trigger via first condition", () => {
    // only triggered if tokenScore ≤ 30 too
    expect(isJsHeavy(31, 60)).toBe(false);
  });
});

function makeCheck(
  overrides: Partial<CheckResult> & { status: CheckResult["status"] },
): CheckResult {
  return {
    id: "test-check",
    name: "Test Check",
    category: "bot-accessibility",
    status: overrides.status,
    score: overrides.status === "pass" ? 100 : overrides.status === "fail" ? 0 : 50,
    maxScore: 100,
    weight: 1,
    message: "test",
    severity: "info",
    ...overrides,
  };
}

function makeCategoryResult(score: number | null, weight: number): CategoryResult {
  return {
    id: "bot-accessibility",
    name: "Bot Accessibility",
    weight,
    score,
    checks: [],
  };
}

describe("NA semantics", () => {
  it("computeCategoryScore returns null when all checks are skip", () => {
    const checks = [makeCheck({ status: "skip" }), makeCheck({ status: "skip" })];
    expect(computeCategoryScore(checks)).toBeNull();
  });

  it("computeCategoryScore excludes skip from denominator", () => {
    const checks = [
      makeCheck({ status: "pass", score: 80, weight: 1 }),
      makeCheck({ status: "skip", score: 50, weight: 1 }),
    ];
    // Only the pass check is applicable; score should be exactly 80
    expect(computeCategoryScore(checks)).toBe(80);
  });

  it("computeOverallScore re-normalizes when one category is null", () => {
    // agent-auth (weight 0.20) is null; remaining 6 categories sum to 0.80
    // Each gets score = 100; re-normalized weights sum to 1.0, so overall = 100
    const categories: CategoryResult[] = [
      makeCategoryResult(100, 0.15),
      makeCategoryResult(100, 0.15),
      makeCategoryResult(100, 0.15),
      makeCategoryResult(100, 0.12),
      makeCategoryResult(100, 0.13),
      makeCategoryResult(100, 0.1),
      makeCategoryResult(null, 0.2),
    ];
    expect(computeOverallScore(categories)).toBe(100);
  });

  it("RUBRIC_VERSION is 3.3 and the package index re-exports that same constant", () => {
    expect(RUBRIC_VERSION).toBe("3.3");
    expect(indexRubricVersion).toBe(RUBRIC_VERSION);
  });

  it("runAudit stamps RUBRIC_VERSION on report", async () => {
    const pages: FetchedPage[] = [
      makePage("<html><head><title>Test</title></head><body><p>hello</p></body></html>"),
    ];
    const metadata: SiteMetadata = {
      baseUrl: "https://example.com",
      robotsTxt: "User-agent: *\nAllow: /",
      wellKnown: {},
    };
    const report = await runAudit(
      "https://example.com",
      { prefetchedPages: pages, prefetchedMetadata: metadata },
      undefined,
      allChecks,
    );
    expect(report.rubricVersion).toBe(RUBRIC_VERSION);
  });
});

describe("runAudit prefetch bypass", () => {
  it("skips crawlSite when prefetchedPages and prefetchedMetadata are provided", async () => {
    const crawlerModule = await import("../src/audit/crawler.js");
    const crawlSpy = vi.spyOn(crawlerModule, "crawlSite");

    const pages: FetchedPage[] = [
      makePage("<html><head><title>Test</title></head><body><p>hello</p></body></html>"),
    ];
    const metadata: SiteMetadata = {
      baseUrl: "https://example.com",
      robotsTxt: "User-agent: *\nAllow: /",
      sitemapXml:
        '<?xml version="1.0"?><urlset><url><loc>https://example.com/</loc></url></urlset>',
      wellKnown: {},
    };

    const report = await runAudit(
      "https://example.com",
      { prefetchedPages: pages, prefetchedMetadata: metadata },
      undefined,
      allChecks,
    );

    expect(crawlSpy).not.toHaveBeenCalled();
    expect(report.pagesScanned).toBe(1);
    crawlSpy.mockRestore();
  });
});

function r(id: string, status: CheckResult["status"], category = "agent-auth"): CheckResult {
  return {
    id,
    name: id,
    category: category as CheckResult["category"],
    status,
    score: status === "pass" ? 100 : status === "partial" ? 50 : 0,
    maxScore: 100,
    weight: 1,
    message: "x",
    severity: "info",
  };
}

const NO_MCP = { mcpEndpoint: undefined };
const WITH_MCP = { mcpEndpoint: "https://example.com/mcp" };

describe("applyNaCascade (§5.6)", () => {
  it("A1 fail → openapi-spec/developer-portal/api-catalog become skip", () => {
    const results = [
      r("public-api", "fail"),
      r("openapi-spec", "fail"),
      r("developer-portal", "fail"),
      r("api-catalog-rfc9727", "fail"),
    ];
    applyNaCascade(results, NO_MCP);
    for (const id of ["openapi-spec", "developer-portal", "api-catalog-rfc9727"]) {
      expect(results.find((x) => x.id === id)?.status).toBe("skip");
    }
  });

  it("oauth-discovery is NA only when there is neither an API surface nor an MCP endpoint to protect", () => {
    const status = (apiStatus: CheckResult["status"], meta: typeof NO_MCP | typeof WITH_MCP) => {
      const results = [r("public-api", apiStatus), r("oauth-discovery", "fail")];
      applyNaCascade(results, meta);
      return results[1].status;
    };
    expect(status("fail", NO_MCP)).toBe("skip");
    expect(status("skip", NO_MCP)).toBe("skip");
    // An MCP server is a protected resource too: a failed chain there is a finding, not NA.
    expect(status("fail", WITH_MCP)).toBe("fail");
    // An API surface exists: a missing OAuth chain is a finding.
    expect(status("partial", NO_MCP)).toBe("fail");
    expect(status("pass", NO_MCP)).toBe("fail");
  });

  it("oauth-discovery found without an API surface (e.g. root PRM) keeps its credit — the row never demotes", () => {
    const results = [r("public-api", "fail"), r("oauth-discovery", "partial")];
    applyNaCascade(results, NO_MCP);
    expect(results[1]).toMatchObject({ status: "partial", score: 50 });
  });

  it("no confirmed MCP endpoint → mcp-auth becomes skip", () => {
    const results = [r("mcp-discovery", "fail"), r("mcp-auth", "fail")];
    applyNaCascade(results, NO_MCP);
    expect(results.find((x) => x.id === "mcp-auth")?.status).toBe("skip");
  });

  it("mcp-server-card has no cascade row: an ai-catalog or legacy card found without an MCP endpoint keeps its result", () => {
    for (const status of ["pass", "fail"] as const) {
      const [card] = applyNaCascade([r("mcp-server-card", status, "agent-discovery")], NO_MCP);
      expect(card.status).toBe(status);
    }
  });

  it("confirmed MCP endpoint → MCP-tier checks stay fail (no skip when MCP is present)", () => {
    const results = [r("mcp-discovery", "pass"), r("mcp-auth", "fail")];
    applyNaCascade(results, WITH_MCP);
    expect(results.find((x) => x.id === "mcp-auth")?.status).toBe("fail");
  });

  it("MCP-tier cascade keys on the endpoint sentinel, not mcp-discovery's status", () => {
    // A partial mcp-discovery (e.g. legacy HTTP+SSE) must not decide applicability on its own:
    // without a confirmed endpoint the MCP-tier rows are NA whatever mcp-discovery says.
    const results = [r("mcp-discovery", "partial"), r("mcp-auth", "fail")];
    applyNaCascade(results, NO_MCP);
    expect(results.find((x) => x.id === "mcp-auth")?.status).toBe("skip");
  });

  it("no MCP endpoint demotes MCP-tier rows that scored pass/partial and zeroes their score", () => {
    const results = [r("mcp-auth", "partial")];
    applyNaCascade(results, NO_MCP);
    for (const x of results) {
      expect({ id: x.id, status: x.status, score: x.score }).toEqual({
        id: x.id,
        status: "skip",
        score: 0,
      });
    }
  });

  it("with an MCP endpoint, pass/partial MCP-tier rows keep their status and score", () => {
    const results = [r("mcp-auth", "partial")];
    applyNaCascade(results, WITH_MCP);
    expect(results.map((x) => [x.status, x.score])).toEqual([["partial", 50]]);
  });

  it("A3 fail (developer-portal) → agent-auth-docs/scoped-permissions become skip", () => {
    const results = [
      r("public-api", "pass"),
      r("developer-portal", "fail"),
      r("agent-auth-docs", "fail"),
      r("scoped-permissions", "fail"),
    ];
    applyNaCascade(results, NO_MCP);
    expect(results.find((x) => x.id === "agent-auth-docs")?.status).toBe("skip");
    expect(results.find((x) => x.id === "scoped-permissions")?.status).toBe("skip");
  });

  it("does not override pass or partial", () => {
    const results = [
      r("public-api", "fail"),
      r("openapi-spec", "pass"),
      r("developer-portal", "partial"),
    ];
    applyNaCascade(results, NO_MCP);
    expect(results.find((x) => x.id === "openapi-spec")?.status).toBe("pass");
    expect(results.find((x) => x.id === "developer-portal")?.status).toBe("partial");
  });

  it("pkce-s256 is NA only when there is neither an OAuth chain to read nor a developer portal to scan", () => {
    const status = (discovery: CheckResult["status"], portal: CheckResult["status"]) => {
      const results = [
        r("oauth-discovery", discovery),
        r("developer-portal", portal),
        r("pkce-s256", "fail"),
      ];
      applyNaCascade(results, WITH_MCP);
      return results[2].status;
    };
    expect(status("partial", "fail")).toBe("fail");
    expect(status("fail", "partial")).toBe("fail");
    expect(status("fail", "fail")).toBe("skip");
    expect(status("skip", "skip")).toBe("skip");
  });

  it("oauth-discovery cascading to NA propagates to pkce-s256 in the same pass", () => {
    const results = [
      r("public-api", "fail"),
      r("oauth-discovery", "fail"),
      r("developer-portal", "fail"),
      r("pkce-s256", "fail"),
    ];
    applyNaCascade(results, NO_MCP);
    expect(results.map((x) => x.status)).toEqual(["fail", "skip", "skip", "skip"]);
  });

  it("pkce-s256 pass is never demoted", () => {
    const results = [
      r("oauth-discovery", "fail"),
      r("developer-portal", "fail"),
      r("pkce-s256", "pass"),
    ];
    applyNaCascade(results, NO_MCP);
    expect(results[2]).toMatchObject({ status: "pass", score: 100 });
  });

  it("cimd-support has no cascade row — it self-skips, so a pass is left alone", () => {
    const results = [
      r("public-api", "fail"),
      r("oauth-discovery", "fail"),
      r("cimd-support", "fail"),
    ];
    applyNaCascade(results, NO_MCP);
    expect(results[2].status).toBe("fail");
  });

  it("well-known-ucp is NA unless the site is detected as ecommerce; a found profile is never demoted", () => {
    const ucp = (status: CheckResult["status"], siteType?: "ecommerce" | "local-business") => {
      const [row] = applyNaCascade(
        [r("well-known-ucp", status, "agent-protocols")],
        WITH_MCP,
        siteType,
      );
      return row;
    };
    // UCP is a commerce protocol: a blog or a local business without one is not penalized.
    expect(ucp("fail").status).toBe("skip");
    expect(ucp("fail").message).toMatch(/not detected as ecommerce/);
    expect(ucp("fail", "local-business").status).toBe("skip");
    // A detected store without a profile is a finding.
    expect(ucp("fail", "ecommerce").status).toBe("fail");
    // The detector can miss a real store: its valid profile keeps full credit.
    expect(ucp("pass")).toMatchObject({ status: "pass", score: 100 });
  });

  describe("login rule: nothing found asks for a login", () => {
    type Status = CheckResult["status"];
    type Meta = Parameters<typeof applyNaCascade>[1];
    const ENDPOINT = "https://example.com/mcp";
    const handshake = (success: boolean, status: number): Meta => ({
      mcpEndpoint: ENDPOINT,
      mcpInit: { mcpEndpointUrl: ENDPOINT, success, status },
    });
    const OPEN = handshake(true, 200);
    const LOCKED = handshake(false, 401);
    const UNCHECKED = { url: ENDPOINT, reason: "HTTP 503" };

    const run = (
      api: Status,
      portal: Status,
      docs: Status | undefined,
      meta: Meta,
      scoped: Status = "fail",
      pkce: Status = "fail",
      oauth: Status = "fail",
      ownLogin = false,
    ) => {
      const results = [
        r("public-api", api),
        r("developer-portal", portal),
        ...(docs ? [r("agent-auth-docs", docs)] : []),
        r("oauth-discovery", oauth),
        r("scoped-permissions", scoped),
        r("pkce-s256", pkce),
      ];
      applyNaCascade(results, meta, undefined, ownLogin);
      const of = (id: string) => results.find((x) => x.id === id) as CheckResult;
      return {
        oauth: of("oauth-discovery"),
        pkce: of("pkce-s256"),
        scoped: of("scoped-permissions"),
      };
    };
    const statuses = (out: ReturnType<typeof run>) => [
      out.oauth.status,
      out.pkce.status,
      out.scoped.status,
    ];

    it.each<[string, Status, Status, Status, Meta, Status[]]>([
      ["open MCP, no API, silent docs", "fail", "pass", "fail", OPEN, ["skip", "skip", "skip"]],
      ["no API, no MCP, credential docs", "fail", "pass", "pass", NO_MCP, ["skip", "skip", "fail"]],
      ["no API, no MCP, silent docs", "fail", "partial", "fail", NO_MCP, ["skip", "skip", "skip"]],
      ["API, MCP behind a login", "pass", "pass", "fail", LOCKED, ["fail", "fail", "fail"]],
      ["API, open MCP", "pass", "pass", "fail", OPEN, ["fail", "fail", "fail"]],
      ["partial API, no MCP", "partial", "pass", "fail", NO_MCP, ["fail", "fail", "fail"]],
      ["no API, MCP behind a login", "fail", "pass", "fail", LOCKED, ["fail", "fail", "fail"]],
      [
        "no API, MCP with a protocol error",
        "fail",
        "pass",
        "fail",
        handshake(false, 200),
        ["fail", "fail", "fail"],
      ],
      [
        "no API, MCP without a recorded handshake",
        "fail",
        "pass",
        "fail",
        WITH_MCP,
        ["fail", "fail", "fail"],
      ],
      [
        "open MCP, login unknown",
        "fail",
        "pass",
        "fail",
        { ...OPEN, mcpLoginUnknown: true },
        ["fail", "fail", "fail"],
      ],
      [
        "no MCP found, a candidate unchecked",
        "fail",
        "pass",
        "fail",
        { ...NO_MCP, mcpUnchecked: UNCHECKED },
        ["skip", "fail", "fail"],
      ],
      [
        "no MCP found, login unknown",
        "fail",
        "pass",
        "fail",
        { ...NO_MCP, mcpLoginUnknown: true },
        ["skip", "fail", "fail"],
      ],
    ])("%s", (_label, api, portal, docs, meta, expected) => {
      expect(statuses(run(api, portal, docs, meta))).toEqual(expected);
    });

    it.each<[Status | undefined]>([
      ["pass"],
      ["partial"],
      ["skip"],
      [undefined],
    ])("keeps scoped-permissions when agent-auth-docs is %s", (docs) => {
      expect(run("fail", "pass", docs, NO_MCP).scoped.status).toBe("fail");
    });

    it("keeps a pass or partial result", () => {
      for (const found of ["pass", "partial"] as const) {
        const out = run("fail", "pass", "fail", OPEN, found, found);
        expect([out.pkce.status, out.scoped.status]).toEqual([found, found]);
      }
    });

    it.each([
      "pass",
      "partial",
    ] as const)("keeps a %s oauth-discovery, and then judges the other two", (found) => {
      for (const meta of [OPEN, NO_MCP]) {
        const out = run("fail", "pass", "fail", meta, "fail", "fail", found);
        expect(statuses(out)).toEqual([found, "fail", "fail"]);
      }
    });

    it("applies no new condition when the audit saw a login of the website", () => {
      const open = run("fail", "pass", "fail", OPEN, "fail", "fail", "fail", true);
      expect(statuses(open)).toEqual(["fail", "fail", "fail"]);
      // The older rule of oauth-discovery stays.
      const none = run("fail", "pass", "fail", NO_MCP, "fail", "fail", "fail", true);
      expect(statuses(none)).toEqual(["skip", "fail", "fail"]);
    });

    it("says why, and keeps the older message where the older rule applies too", () => {
      const open = run("fail", "pass", "fail", OPEN);
      expect(open.oauth.message).toBe(
        "Not applicable — nothing found asks for a login (no public API; the MCP server answers without one)",
      );
      expect(open.pkce.message).toMatch(/nothing found asks for a login/);
      expect(open.scoped.message).toMatch(/nothing found asks for a login/);
      const bare = run("fail", "fail", "fail", NO_MCP);
      for (const row of [bare.oauth, bare.pkce, bare.scoped]) {
        expect(row.message).toBe(`Not applicable — dependency unmet (${row.id} cascade)`);
      }
    });

    describe("in a full audit", () => {
      const PORTAL = `<html><body><h1>Developers</h1><p>${"Read our guides and examples. ".repeat(60)}</p></body></html>`;
      type Answer = (init?: RequestInit) => Response | Promise<Response>;
      const open: Answer = () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { supportedVersions: [] } }), {
          headers: { "content-type": "application/json" },
        });
      const bare401: Answer = () => new Response(null, { status: 401 });
      const hang: Answer = (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      const NOT_REQUIRED = "MCP endpoint does not require authorization";
      /**
       * `posts` answers MCP requests by address; `catalog` is the AI Catalog of the website;
       * `gets` answers other requests by address.
       */
      const audit = async (
        posts: Record<string, Answer>,
        catalog?: unknown,
        gets: Record<string, Answer> = {},
      ) => {
        fetchMock?.mockImplementation(async (input, init) => {
          const url = String(input);
          const html = { "content-type": "text/html" };
          if (url === "https://site.test" || url === "https://site.test/")
            return new Response("<html><body><h1>Shop</h1></body></html>", { headers: html });
          if (url === "https://site.test/developers")
            return new Response(PORTAL, { headers: html });
          if (catalog && url === "https://site.test/.well-known/ai-catalog.json")
            return Response.json(catalog);
          if (posts[url] && init?.method === "POST") return posts[url](init);
          if (gets[url]) return gets[url](init);
          return new Response("", { status: 404 });
        });
        const report = await runAudit(
          "https://site.test",
          { maxPages: 1, requestDelay: 0, timeout: 500 },
          undefined,
          agentAuthChecks,
        );
        const rows = report.categories.flatMap((c) => c.checks);
        return (id: string) => rows.find((x) => x.id === id);
      };

      it("asks for no login standard with an open MCP server and no API", async () => {
        const row = await audit({ "https://site.test/mcp": open });
        expect(row("public-api")?.status).toBe("fail");
        expect(row("developer-portal")?.status).toBe("pass");
        expect(row("agent-auth-docs")?.status).toBe("fail");
        expect(row("oauth-discovery")?.message).toMatch(/the MCP server answers without one/);
        for (const id of ["oauth-discovery", "pkce-s256", "scoped-permissions"]) {
          expect(row(id)?.status).toBe("skip");
        }
      });

      it("keeps pkce-s256 failing when /mcp answers a bare 401", async () => {
        const row = await audit({ "https://site.test/mcp": bare401 });
        expect(row("developer-portal")?.status).toBe("pass");
        expect(row("oauth-discovery")?.message).toBe(
          "Not applicable — dependency unmet (oauth-discovery cascade)",
        );
        expect(row("pkce-s256")?.status).toBe("fail");
        expect(row("scoped-permissions")?.status).toBe("fail");
      });

      const declared = {
        entries: [
          {
            identifier: "urn:air:site.test:mcp:server",
            type: "application/mcp-server-card+json",
            data: { remotes: [{ type: "streamable-http", url: "https://site.test/api/agent" }] },
          },
        ],
      };

      it.each<[string, Record<string, Answer>, unknown]>([
        [
          "a bare 401 at /mcp",
          { "https://site.test/mcp": bare401, "https://mcp.site.test/mcp": open },
          undefined,
        ],
        [
          "no answer at /mcp",
          { "https://site.test/mcp": hang, "https://mcp.site.test/mcp": open },
          undefined,
        ],
        [
          "a bare 401 at a guess, the open server declared",
          { "https://site.test/mcp": bare401, "https://site.test/api/agent": open },
          declared,
        ],
      ])("keeps the login standards with an open server after %s", async (_label, posts, list) => {
        const row = await audit(posts, list);
        // The open server was found.
        expect(row("mcp-auth")?.message).toBe(NOT_REQUIRED);
        for (const id of ["oauth-discovery", "pkce-s256", "scoped-permissions"]) {
          expect(row(id)?.status).toBe("fail");
        }
      });

      const denied: Answer = () => new Response("Unauthorized", { status: 401 });
      const brokenAs: Answer = () => Response.json({ issuer: "https://elsewhere.test" });

      it.each<[string, Record<string, Answer>]>([
        ["/api/ answers 401", { "https://site.test/api/": denied }],
        ["api.<domain> answers 401", { "https://api.site.test/": denied }],
        [
          "the website publishes authorization server metadata",
          { "https://site.test/.well-known/oauth-authorization-server": brokenAs },
        ],
        [
          "the website publishes protected resource metadata",
          { "https://site.test/.well-known/oauth-protected-resource": brokenAs },
        ],
      ])("keeps the login standards with an open server when %s", async (_label, gets) => {
        const row = await audit({ "https://site.test/mcp": open }, undefined, gets);
        expect(row("public-api")?.status).toBe("fail");
        expect(row("mcp-auth")?.message).toBe(NOT_REQUIRED);
        for (const id of ["oauth-discovery", "pkce-s256", "scoped-permissions"]) {
          expect(row(id)?.status).toBe("fail");
        }
      });

      it("keeps pkce-s256 failing without an MCP server when /api/ answers 401", async () => {
        const row = await audit({}, undefined, { "https://site.test/api/": denied });
        expect(row("oauth-discovery")?.message).toBe(
          "Not applicable — dependency unmet (oauth-discovery cascade)",
        );
        expect(row("pkce-s256")?.status).toBe("fail");
        expect(row("scoped-permissions")?.status).toBe("fail");
      });

      it("asks for none with a declared open server when every guess is a clean 404", async () => {
        const row = await audit({ "https://site.test/api/agent": open }, declared);
        expect(row("oauth-discovery")?.message).toMatch(/the MCP server answers without one/);
      });
    });
  });

  it("skip in byId is treated as NA (already cascaded checks propagate further)", () => {
    // developer-portal starts fail → cascade marks it skip (it's in cascade list as downstream of public-api)
    // agent-auth-docs depends on developer-portal → should also skip
    const results = [
      r("public-api", "fail"),
      r("developer-portal", "fail"),
      r("agent-auth-docs", "fail"),
    ];
    applyNaCascade(results, NO_MCP);
    expect(results.find((x) => x.id === "developer-portal")?.status).toBe("skip");
    expect(results.find((x) => x.id === "agent-auth-docs")?.status).toBe("skip");
  });

  describe("runAudit wires detected site type into the well-known-ucp gate", () => {
    const PRODUCT_PAGE =
      '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Wool Runner"}</script></head><body><p>shoes</p></body></html>';
    const protocolStub: Check = {
      id: "protocol-stub",
      name: "stub",
      category: "agent-protocols",
      weight: 1,
      severity: "info",
      run: () => ({
        id: "protocol-stub",
        name: "stub",
        category: "agent-protocols",
        status: "pass",
        score: 100,
        maxScore: 100,
        weight: 1,
        message: "ok",
        severity: "info",
      }),
    };
    const audit = async (html: string, ucpBody?: string) => {
      const report = await runAudit(
        "https://example.com",
        {
          prefetchedPages: [makePage(html)],
          prefetchedMetadata: { baseUrl: "https://example.com", wellKnown: { ucp: ucpBody } },
          categories: ["agent-protocols"],
        },
        undefined,
        [wellKnownUcp, protocolStub],
      );
      const cat = report.categories.find((c) => c.id === "agent-protocols");
      return { cat, ucp: cat?.checks.find((c) => c.id === "well-known-ucp"), report };
    };

    it("non-ecommerce site without UCP → skip, and the category renormalizes without it", async () => {
      const { cat, ucp, report } = await audit(loadFixture("basic-page.html"));
      expect(report.siteType?.siteType).not.toBe("ecommerce");
      expect(ucp?.status).toBe("skip");
      expect(cat?.score).toBe(100);
    });

    it("ecommerce-detected site without UCP → fail 0 counts against agent-protocols", async () => {
      const { cat, ucp, report } = await audit(PRODUCT_PAGE);
      expect(report.siteType?.siteType).toBe("ecommerce");
      expect(ucp).toMatchObject({ status: "fail", score: 0 });
      // (100 × 1 + 0 × 0.5) / 1.5
      expect(cat?.score).toBe(67);
    });

    it("non-ecommerce site with a valid profile keeps its pass", async () => {
      const profile = loadFixture("ucp-allbirds.json");
      const { ucp, report } = await audit(loadFixture("basic-page.html"), profile);
      expect(report.siteType?.siteType).not.toBe("ecommerce");
      expect(ucp).toMatchObject({ status: "pass", score: 100 });
    });
  });

  it("all-skip agent-auth category → category score null + overallScore is finite", async () => {
    const pages: FetchedPage[] = [makePage("<html><body><p>hi</p></body></html>")];
    const metadata: SiteMetadata = {
      baseUrl: "https://example.com",
      robotsTxt: "User-agent: *\nAllow: /",
      wellKnown: {},
    };
    const report = await runAudit(
      "https://example.com",
      { prefetchedPages: pages, prefetchedMetadata: metadata },
      undefined,
      allChecks,
    );
    const authCat = report.categories.find((c) => c.id === "agent-auth");
    expect(authCat).toBeDefined();
    expect(authCat?.checks.length).toBe(11);
    expect(Number.isFinite(report.overallScore)).toBe(true);
  });

  it("integration: Stripe-shaped fixture (api links + OpenAPI + oauth metadata) → agent-auth scores ≥60", async () => {
    const html = `<html><body>
      <a href="/api/">API docs</a><a href="/api/charges">Charges</a>
      <a href="/api/customers">Customers</a><a href="/developers">Developer portal</a>
    </body></html>`;
    const pages: FetchedPage[] = [makePage(html, "https://stripe.test")];
    const metadata: SiteMetadata = {
      baseUrl: "https://stripe.test",
      robotsTxt:
        "User-agent: GPTBot\nAllow: /\nUser-agent: ClaudeBot\nAllow: /\nUser-agent: PerplexityBot\nAllow: /",
      wellKnown: {
        "oauth-authorization-server": JSON.stringify({
          issuer: "https://stripe.test",
          authorization_endpoint: "https://stripe.test/oauth/authorize",
          token_endpoint: "https://stripe.test/oauth/token",
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["read:charges", "write:customers"],
        }),
        "oauth-protected-resource": JSON.stringify({ resource: "https://stripe.test/api" }),
      },
      openapi: {
        url: "https://stripe.test/openapi.json",
        endpoints: [{ path: "/charges", method: "GET" }],
      } as any,
    };
    // Mock fetch: portal paths return content (for A3/A4/B4/B5), all others 404
    const portalContent = "API key for agent bot AI rate limit OAuth scope permission ".repeat(50);
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const u = url.toString();
      if (
        u.includes("/developers") ||
        u.includes("/developer") ||
        u.includes("/api-docs") ||
        u.includes("/docs/api")
      ) {
        return new Response(`<html><body>${portalContent}</body></html>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (u.includes("/api/") || u.endsWith("/api")) {
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("", { status: 404 });
    });
    globalThis.fetch = fetchMock;
    try {
      const report = await runAudit(
        "https://stripe.test",
        { prefetchedPages: pages, prefetchedMetadata: metadata },
        undefined,
        allChecks,
      );
      const auth = report.categories.find((c) => c.id === "agent-auth")!;
      expect(auth).toBeDefined();
      expect(auth.score).not.toBeNull();
      expect(auth.score!).toBeGreaterThanOrEqual(60);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// C-3: an unmeasured check (our crawler ran out of time) must neither cost the site
// points nor raise its score by dropping out silently — it is excluded and flagged.
describe("error (unmeasured) status", () => {
  const ok = {
    token: "ChatGPT-User",
    url: "https://example.com/",
    status: 200,
    contentLength: 5000,
    finalUrl: "https://example.com/",
    reachable: true,
    headers: {},
  };
  const protocolAnchor: Check = {
    id: "anchor",
    name: "anchor",
    category: "agent-protocols",
    weight: 1,
    severity: "info",
    run: () => ({
      id: "anchor",
      name: "anchor",
      category: "agent-protocols",
      status: "partial",
      score: 50,
      maxScore: 100,
      weight: 1,
      message: "anchor",
      severity: "info",
    }),
  };

  async function audit(openai: MultiUaResponse | undefined, checks: Check[]) {
    const metadata: SiteMetadata = {
      baseUrl: "https://example.com",
      wellKnown: {},
      multiUaResponses: {
        ...(openai && { openai }),
        perplexity: { ...ok, outcome: "ok" },
        google: { ...ok, outcome: "ok" },
      },
    };
    const report = await runAudit(
      "https://example.com",
      { prefetchedPages: [makePage("<html><body>hi</body></html>")], prefetchedMetadata: metadata },
      undefined,
      checks,
    );
    const category = report.categories.find((c) => c.id === "agent-protocols");
    return { report, score: category?.score };
  }

  it("scores a budget-skipped reach check like an absent one, warns, and keeps it out of fixes", async () => {
    const skipped: MultiUaResponse = {
      token: "ChatGPT-User",
      url: "https://example.com/",
      status: 0,
      contentLength: 0,
      finalUrl: "https://example.com/",
      reachable: false,
      outcome: "budget-skipped",
      headers: {},
    };
    const blocked: MultiUaResponse = { ...ok, status: 403, reachable: false, outcome: "ok" };

    const unmeasured = await audit(skipped, [protocolAnchor, ...reachChecks]);
    const absent = await audit(undefined, [protocolAnchor, reachPerplexity, reachGoogle]);
    const failed = await audit(blocked, [protocolAnchor, ...reachChecks]);

    const row = unmeasured.report.categories
      .flatMap((c) => c.checks)
      .find((c) => c.id === "reach-openai-user-agent");
    expect(row?.status).toBe("error");
    expect(unmeasured.score).toBe(absent.score);
    expect(failed.score).toBeLessThan(unmeasured.score as number);

    const warning = unmeasured.report.warnings.find((w) => w.id === "unmeasured-checks");
    expect(warning?.details).toBe("reach-openai-user-agent");
    expect(failed.report.warnings.map((w) => w.id)).not.toContain("unmeasured-checks");
    expect(absent.report.warnings.map((w) => w.id)).not.toContain("unmeasured-checks");

    const issueIds = (r: AuditReport) => r.topIssues.map((i) => i.checkId);
    expect(issueIds(unmeasured.report)).not.toContain("reach-openai-user-agent");
    expect(issueIds(failed.report)).toContain("reach-openai-user-agent");

    const unfixableIds = (r: AuditReport) => mapFailedChecksToFormats(r).unfixable.map((c) => c.id);
    expect(unfixableIds(unmeasured.report)).not.toContain("reach-openai-user-agent");
    expect(unfixableIds(failed.report)).toContain("reach-openai-user-agent");
  });

  it("computeCategoryScore excludes error rows from the denominator", () => {
    const pass = { ...r("a", "pass", "agent-protocols") };
    const err = { ...r("b", "fail", "agent-protocols"), status: "error" as const };
    expect(computeCategoryScore([pass, err])).toBe(100);
  });
});
