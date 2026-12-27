import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ecommerceChecks } from "../src/audit/checks/ecommerce.js";
import { localBusinessChecks } from "../src/audit/checks/local-business.js";
import { crawlPages } from "../src/audit/crawler.js";
import { buildMcpCandidates } from "../src/audit/shared/mcp-probe.js";
import { robotsAccessFixSnippet } from "../src/audit/shared/robots-fix.js";
import { DEFAULT_OPTIONS, type FetchedPage } from "../src/audit/types.js";
import { generateFaq } from "../src/generate/faq.js";
import { htmlToMarkdown } from "../src/generate/html-to-markdown.js";
import { detectTools, generateMcpServer } from "../src/generate/mcp-server.js";
import { generateRobotsTxt } from "../src/generate/robots-txt.js";
import type { GenerateContext, GenerateFormat } from "../src/generate/types.js";
import { generateWebMcp } from "../src/generate/webmcp.js";
import {
  allAdapters,
  allChecks,
  clearChecks,
  detectPlatform,
  registerChecks,
  runAudit,
  runGenerate,
} from "../src/index.js";
import { limitKeptDoms, MAX_KEPT_DOM_HTML, parsePage } from "../src/shared/html-parser.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/shared/dom.js", async (importOriginal) => {
  const dom = await importOriginal<typeof import("../src/shared/dom.js")>();
  return {
    ...dom,
    loadHtml: (...args: Parameters<typeof dom.loadHtml>) => {
      loads.count++;
      return dom.loadHtml(...args);
    },
  };
});

// Vitest wraps imported functions, which is slow on a busy runner. Cost tests compare growth.
vi.setConfig({ testTimeout: 240_000 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const URL = "https://a.test/";
const context = (html: string, metadata: object = {}) =>
  ({
    url: URL,
    baseUrl: "https://a.test",
    pages: [htmlToMarkdown(html, URL)],
    rawPages: [],
    sections: [],
    options: {},
    metadata,
  }) as unknown as GenerateContext;

const openapi = (endpoints: object[]) => ({ openapi: { endpoints } });
const operation = (path: string, operationId?: string) => ({
  path,
  method: "GET",
  operationId,
  parameters: [],
});

describe("form text in generated scripts", () => {
  const LABELS = [
    "<?php system(1); ?>",
    "</script><script>hit()</script>",
    "{{ settings.secret }}",
    "{% render 'x' %}",
    'Say "hi"',
    'x"+hit()+"',
    "a\\",
    "`${hit()}`",
    "\u2028 & more",
  ];
  const escaped = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

  it.each(LABELS)("%s", (label) => {
    const ctx = context(`<form action="/a"><input name="b" aria-label="${escaped(label)}"></form>`);
    const core = generateWebMcp(ctx);
    const script = core.find((f) => f.filename === "webmcp/webmcp.js")?.content as string;
    // No tag of HTML, PHP or Liquid anywhere in it, so it is inert in all the hosts below.
    expect(script).not.toMatch(/<|\{[{%]/);

    const tools: { inputSchema: { properties: { b: { description: string } } } }[] = [];
    const run = (source: string) =>
      new Function("document", "navigator", "hit", source)(
        { modelContext: { registerTool: (tool: (typeof tools)[number]) => tools.push(tool) } },
        {},
        () => expect.unreachable("a label ran as code"),
      );
    run(script);

    const inScriptTag = `<script>\n${script}\n</script>`;
    const hosts: Record<string, (content: string) => void> = {
      // The Next.js component holds the script as a string literal.
      "nextjs/components/WebMcpScript.tsx": (content) => {
        const literal = content.match(/^ {6}\{(".*")\}$/m)?.[1] as string;
        expect(JSON.parse(literal)).toBe(script);
        run(JSON.parse(literal));
      },
      "nuxt/plugins/w2agent-webmcp.client.ts": (content) =>
        expect(content).toContain(`\n    ${script.split("\n").join("\n    ")}\n`),
      "astro/src/components/WebMcpScript.astro": (content) =>
        expect(content).toContain(inScriptTag),
      "docusaurus/w2agent-webmcp-module.js": (content) => expect(content).toContain(script),
      // Outside PHP mode, so "$" and quotes mean nothing to PHP.
      "wordpress/w2agent-webmcp.php": (content) =>
        expect(content).toContain(`\n?>\n${inScriptTag}\n<?php\n`),
      "shopify/snippets/w2agent-webmcp.liquid": (content) => expect(content).toContain(inScriptTag),
    };
    const seen: string[] = [];
    for (const file of allAdapters().flatMap((a) => a.generateIntegration(ctx, core))) {
      if (!file.content.includes("registerForm(")) continue;
      seen.push(file.filename);
      hosts[file.filename]?.(file.content);
      if (/\.(?:tsx?|js)$/.test(file.filename)) {
        const { diagnostics } = ts.transpileModule(file.content, {
          fileName: file.filename,
          reportDiagnostics: true,
          compilerOptions: { jsx: ts.JsxEmit.React },
        });
        expect(diagnostics).toEqual([]);
      }
    }
    // Every adapter file that registers the forms is one of the checked hosts.
    expect(seen.sort()).toEqual(Object.keys(hosts).sort());
    // Twice: the script itself and the Next.js copy of it.
    expect(tools.map((t) => t.inputSchema.properties.b.description)).toEqual([label, label]);
  });
});

describe("forms whose action is a script", () => {
  const form = (action: string, field: string) =>
    `<form action="${action}"><input name=${field}></form>`;

  it("are left out of every generated file", () => {
    const actions = [
      " java\nscript:alert(1)",
      "\u0001JavaScript:alert(2)",
      "VBSCRIPT:msgbox(3)",
      "da\tta:text/html,4",
    ];
    const ctx = context(
      actions.map((a, i) => form(a, `bad${i}`)).join("") +
        form("/find", "q") +
        form("mailto:a@example.com", "m"),
    );
    const core = [...generateWebMcp(ctx), ...generateMcpServer(ctx)];
    const files = [...core, ...allAdapters().flatMap((a) => a.generateIntegration(ctx, core))];
    for (const file of files) {
      expect(file.content, file.filename).not.toMatch(
        /script:(?:alert|msgbox)|data:text\/html|\bbad\d/i,
      );
    }
    const html = core.find((f) => f.filename === "webmcp/declarative.html")?.content;
    expect(html).toContain('action="/find"');
    expect(html).toContain('action="mailto:a@example.com"');
    expect(detectTools(ctx).tools.map((t) => t.name)).toContain("submit-find");
  });
});

describe("names from a site", () => {
  // Distinct contracts, one last path segment, so no form is removed as a duplicate.
  const forms = (n: number) => {
    let html = "";
    for (let i = 0; html.length < n; i++) html += `<form action=/p${i}/a><input name=b></form>`;
    return html;
  };
  const webmcpNames = (ctx: GenerateContext) =>
    [...generateWebMcp(ctx)[0].content.matchAll(/toolname="([^"]*)"/g)].map((m) => m[1]);
  const serverNames = (ctx: GenerateContext) =>
    detectTools(ctx)
      .tools.filter((t) => t.condition === "hasForm")
      .map((t) => t.name);

  it("keep their numbers", () => {
    const html = ["a", "a", "a-3", "a", "a", "constructor", "constructor"]
      .map((segment, i) => `<form action=/p${i}/${segment}><input name=b></form>`)
      .join("");
    expect(webmcpNames(context(html))).toEqual([
      "a",
      "a-2",
      "a-3",
      "a-4",
      "a-5",
      "constructor",
      "constructor-2",
    ]);
    expect(serverNames(context(html))).toEqual([
      "submit-a",
      "submit-a-2",
      "submit-a-3",
      "submit-a-4",
      "submit-a-5",
      "submit-constructor",
      "submit-constructor-2",
    ]);
  });

  it.each([
    ["WebMCP", webmcpNames, "a-"],
    ["agent server", serverNames, "submit-a-"],
  ])("cost %s tools linear time for forms with one name", async (_name, names, prefix) => {
    const small = names(context(forms(20_000)));
    expect(small.length).toBeGreaterThan(400);
    expect(small.at(-1)).toBe(`${prefix}${small.length}`);
    // Parse once per size: only the naming is measured.
    const contexts = new Map<string, GenerateContext>();
    const of = (html: string) => {
      const known = contexts.get(html) ?? context(html);
      contexts.set(html, known);
      return known;
    };
    await expectLinearCost((html) => names(of(html)), forms, 80_000);
  });

  it("splits a long operationId in linear time", async () => {
    const run = (id: string) => detectTools(context("", openapi([operation("/a", id)])));
    const name = (id: string) => run(id).tools.at(-1)?.name;
    expect(
      ["getHTTPStatus", "XMLHTTPRequestID", "listABCs", "getAPIv2Keys", "ABCd"].map(name),
    ).toEqual(["get-http-status", "xmlhttp-request-id", "list-ab-cs", "get-ap-iv2keys", "ab-cd"]);
    await expectLinearCost(run, (n) => "A".repeat(n), 20_000);
  });
});

describe("long runs of slashes", () => {
  const slashes = (n: number) => `/x${"/".repeat(n)}y`;

  it.each([
    ["an MCP link", (path: string) => buildMcpCandidates("https://a.test", `<a href="${path}">`)],
    [
      "an OpenAPI server URL",
      (path: string) => {
        const url = `https://a.test${path}`;
        return detectTools(
          context("", { openapi: { serverUrl: url, endpoints: [operation("/a")] } }),
        );
      },
    ],
    [
      "a page URL at platform detection",
      (path: string) =>
        detectPlatform(
          [{ url: `https://a.test${path}`, status: 200, html: "", headers: {}, responseTime: 1 }],
          { baseUrl: "https://a.test", wellKnown: {} },
        ),
    ],
  ])("in %s", async (_name, run) => {
    await expectLinearCost(run, slashes, 20_000);
  });
});

describe("lists longer than a call can have arguments", () => {
  const rules = Array.from({ length: 200_000 }, (_, i) => `Disallow: /x${i}`);

  it("in the robots.txt snippet", () => {
    const snippet = robotsAccessFixSnippet({
      openGroup: false,
      named: [],
      wildcard: ["GPTBot"],
      groups: [rules],
    });
    expect(snippet.split("\n")).toHaveLength(rules.length + 1);
  });

  it("in the generated robots.txt", () => {
    const robotsTxt = ["User-agent: *", "Disallow: /", ...rules.slice(0, 140_000)].join("\n");
    const out = generateRobotsTxt(context("", { robotsTxt }));
    expect(out).toContain("User-agent: ChatGPT-User\n");
    expect(out.match(/^Disallow: \/x139999$/gm)?.length).toBeGreaterThan(1);
  });

  it("in the generated agent server", () => {
    const forms = Array.from(
      { length: 20_000 },
      (_, i) => `<form action=/f${i}><input name=b></form>`,
    );
    const files = generateMcpServer(context(forms.join("")));
    const server = files.find((f) => f.filename.endsWith("server.ts"))?.content;
    expect(server).toContain('"submit-f19999"');
  });

  it("in the handlers of one endpoint", () => {
    const parameters = Array.from({ length: 200_000 }, (_, i) => ({ name: `p${i}`, in: "query" }));
    const endpoint = { ...operation("/a"), parameters };
    const files = generateMcpServer(context("", openapi([endpoint])));
    expect(files.find((f) => f.filename.endsWith("server.ts"))?.content).toContain('"p199999"');
  });

  // More than a page of 2 MB can hold.
  it("in the FAQ of one page", () => {
    const entries = Array.from({ length: 50_000 }, (_, i) => ({
      "@type": "Question",
      name: `What is number ${i}?`,
      acceptedAnswer: { text: `It is the number ${i} of this long list.` },
    }));
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "FAQPage",
      mainEntity: entries,
    })}</script>`;
    const ctx = {
      rawPages: [{ url: URL, status: 200, html, headers: {}, responseTime: 1 }],
    } as unknown as GenerateContext;
    expect(generateFaq(ctx)?.mainEntity).toHaveLength(entries.length);
  });
});

describe("generate and the parsed pages of a large site", () => {
  const PAGES = 100;

  async function generate(
    formats: GenerateFormat[] = ["llms-txt"],
    head = "",
  ): Promise<{ parses: number; kept: number; platform?: string }> {
    const links = Array.from({ length: PAGES - 1 }, (_, i) => `/s${i}/page`);
    const sitemap = `<urlset>${links.map((l) => `<url><loc>https://a.test${l}</loc></url>`).join("")}</urlset>`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const { pathname } = new globalThis.URL(String(input));
      if (pathname === "/sitemap.xml") return new Response(sitemap);
      if (pathname !== "/" && !links.includes(pathname)) return new Response("", { status: 404 });
      // The marker is on the last page only, so detection reads every page.
      const marker = pathname === links.at(-1) ? "<astro-island></astro-island>" : "";
      return new Response(
        `<title>${pathname}</title>${head}<p>Words on ${pathname}.</p>${marker}`,
        {
          headers: { "content-type": "text/html" },
        },
      );
    });
    // A page cache that holds a DOM puts `$`, or the whole parsed page, into a WeakMap.
    // Not vi.spyOn: a spy records its calls and uses WeakMap itself.
    let kept = 0;
    const set = WeakMap.prototype.set;
    WeakMap.prototype.set = function (key, value) {
      const held = value as { $?: unknown; parsed?: unknown } | null | undefined;
      if (held?.$ || held?.parsed) kept++;
      return set.call(this, key, value);
    };
    loads.count = 0;
    vi.useFakeTimers();
    let result: Awaited<ReturnType<typeof runGenerate>>;
    try {
      const run = runGenerate("https://a.test", { maxPages: PAGES, formats });
      await vi.runAllTimersAsync();
      result = await run;
    } finally {
      WeakMap.prototype.set = set;
    }
    expect(result.pagesProcessed).toBeGreaterThan(20);
    return { parses: loads.count, kept, platform: result.platform?.platform };
  }

  it("parses each page twice (text and detection) and keeps no DOM", async () => {
    const { parses, kept, platform } = await generate();
    console.log(`parses for ${PAGES} pages: ${parses}, cache entries with a DOM: ${kept}`);
    expect(platform).toBe("astro");
    expect(kept).toBe(0);
    // One parse for the text, one for detection, and the two the start page always had.
    expect(parses).toBeLessThanOrEqual(2 * PAGES + 2);
  });

  it.each([
    ["shop", '<meta property="og:type" content="product"><a href="/cart">x</a>'],
    ["local business", '<a href="tel:1">x</a><a href="/menu">x</a><i itemprop="telephone">1</i>'],
  ])("does not parse the pages of a %s again for each file", async (_name, head) => {
    const formats: GenerateFormat[] = [
      "llms-txt",
      "schema-org",
      "agent-card",
      "agents-md",
      "faq",
      "mcp-server",
      "skill-md",
      "webmcp",
    ];
    const { parses, kept } = await generate(formats, head);
    expect(kept).toBe(0);
    expect(parses).toBeLessThanOrEqual(2 * PAGES + 2);
  });
});

describe("pages that never finish", () => {
  const paths = Array.from({ length: 99 }, (_, i) => `/s${i}/page`);
  const sitemapXml = `<urlset>${paths.map((p) => `<url><loc>https://a.test${p}</loc></url>`).join("")}</urlset>`;
  const home: FetchedPage = { url: URL, status: 200, html: "", headers: {}, responseTime: 1 };
  const ok = () => new Response("<p>x</p>", { headers: { "content-type": "text/html" } });

  const silent = (signal: AbortSignal) =>
    new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  const stalledBody = () =>
    new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), {
      headers: { "content-type": "text/html" },
    });
  const answerAfter = (ms: number) =>
    new Promise<Response>((done) => setTimeout(() => done(ok()), ms));

  async function crawl(
    answer: (signal: AbortSignal, path: string) => Response | Promise<Response>,
    opts: {
      robotsTxt?: string;
      maxPages?: number;
      cached?: (url: string) => FetchedPage | undefined;
    } = {},
  ) {
    const requested: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname } = new globalThis.URL(String(input));
      requested.push(pathname);
      return answer(init?.signal as AbortSignal, pathname);
    });
    vi.useFakeTimers();
    const start = Date.now();
    const run = crawlPages(
      URL,
      home,
      { baseUrl: "https://a.test", wellKnown: {}, sitemapXml, robotsTxt: opts.robotsTxt },
      { ...DEFAULT_OPTIONS, maxPages: opts.maxPages ?? 100 },
      { cached: opts.cached },
    );
    await vi.runAllTimersAsync();
    const { pages } = await run;
    const ms = Date.now() - start;
    vi.useRealTimers();
    return {
      ms,
      pages: pages.map((p) => p.url),
      requested: new Set(requested).size,
    };
  }

  it.each([
    ["never answer", silent],
    ["send headers and no body", stalledBody],
  ])("stop costing requests when they %s", async (_name, answer) => {
    const { requested } = await crawl(answer);
    expect(requested).toBeGreaterThan(0);
    expect(requested).toBeLessThan(15);
  });

  it("keep the pages that were read", async () => {
    const { pages, requested } = await crawl((signal, path) =>
      path.startsWith("/s1/") || path.startsWith("/s2/") ? ok() : silent(signal),
    );
    expect(pages).toContain("https://a.test/s1/page");
    expect(pages).toContain("https://a.test/s2/page");
    expect(requested).toBeLessThan(20);
  });

  it("do not limit a site that answers, however politely slow", async () => {
    const fast = (await crawl(ok)).pages;
    expect(fast.length).toBeGreaterThan(20);
    expect((await crawl(() => answerAfter(9_000))).pages.sort()).toEqual([...fast].sort());
    const delayed = await crawl(ok, { robotsTxt: "User-agent: *\nCrawl-delay: 10" });
    expect(delayed.pages).toEqual(fast);
  });

  it("do not count cached pages, and keep them after the budget is spent", async () => {
    const all = (await crawl(ok)).pages;
    const slowCache = (url: string) => ({ ...home, url, responseTime: 60_000 });
    expect((await crawl(ok, { cached: slowCache })).pages.sort()).toEqual([...all].sort());

    // The first uncached pages spend the budget; the cached ones after them still count.
    const uncached = new Set(all.slice(1, 11));
    const { pages } = await crawl(silent, {
      cached: (url) => (uncached.has(url) ? undefined : slowCache(url)),
    });
    expect(pages).toHaveLength(all.length - uncached.size);
  });

  it("start nothing more once a page has waited its turn", async () => {
    // Three workers, and nine pages that are always read. The next pages start 10 s apart and the
    // third of them to end spends the budget after 62 s, while the fifth waits for its turn at 65 s.
    let started = 0;
    const answer = () => {
      started++;
      if (started <= 9) return ok();
      return answerAfter(started === 12 ? 42_000 : 45_000);
    };
    const { requested, ms } = await crawl(answer, {
      robotsTxt: "User-agent: *\nCrawl-delay: 10",
    });
    expect(requested).toBe(13);
    // The other 80 URLs are dropped without waiting 10 s for each.
    expect(ms).toBeLessThan(250_000);
  });

  it("are all read by an audit, which asks for ten pages", async () => {
    const waits = () => answerAfter(45_000);
    expect((await crawl(waits, { maxPages: 10 })).pages).toHaveLength(10);
    const { pages } = await crawl(waits);
    expect(pages.length).toBeGreaterThanOrEqual(10);
    expect(pages.length).toBeLessThan(15);
  });

  it("stop the link crawl of generate", async () => {
    const links = paths.map((p) => `<a href="${p}">x</a>`).join("");
    const requested = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const { pathname } = new globalThis.URL(String(input));
      if (pathname === "/") return new Response(`<p>Home.</p>${links}`);
      if (!paths.includes(pathname)) return new Response("", { status: 404 });
      requested.add(pathname);
      return silent(init?.signal as AbortSignal);
    });
    vi.useFakeTimers();
    // The agent user-agent fetches use this, which fake timers do not reach.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const run = runGenerate("https://a.test", { maxPages: 100, formats: ["llms-txt"] });
    await vi.runAllTimersAsync();
    expect((await run).pagesFetched).toBe(1);
    expect(requested.size).toBeGreaterThan(0);
    expect(requested.size).toBeLessThan(20);
  });
});

describe("DOMs that an audit keeps", () => {
  const html = `<p>${"x".repeat(MAX_KEPT_DOM_HTML / 10)}</p><i id=a></i>`;

  it("keeps those of the first pages and reads the others again", () => {
    const pages = Array.from({ length: 12 }, () => ({ html }));
    limitKeptDoms(pages);
    const parsed = pages.map(parsePage);
    const doms = parsed.map((p) => p.$);
    const again = parsed.map((p) => p.$);
    expect(again.map((dom, i) => dom === doms[i])).toEqual(pages.map((_, i) => i < 9));
    for (const [i, dom] of again.entries()) {
      expect(dom("#a").length).toBe(1);
      expect(parsePage(pages[i])).toBe(parsed[i]);
      expect(parsed[i].wordCount).toBe(1);
    }
  });

  it("do not parse a page again for a check, however many pages there are", async () => {
    const json = JSON.stringify({
      "@type": ["Product", "Restaurant"],
      name: "x",
      offers: { price: 1 },
      telephone: "1",
      items: Array(6_000).fill({}),
    });
    const jsonLd = `<script type="application/ld+json">${json}</script>`;
    const page = (i: number): FetchedPage => ({
      url: i === 0 ? URL : `${URL}p${i}`,
      status: 200,
      html: `<title>${i}</title><a href="/cart">x</a><form></form>${jsonLd}${"x ".repeat(MAX_KEPT_DOM_HTML / 4)}`,
      headers: {},
      responseTime: 1,
    });
    const pages = Array.from({ length: 14 }, (_, i) => page(i));
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 404 }));
    clearChecks();
    registerChecks([...allChecks, ...ecommerceChecks, ...localBusinessChecks]);
    const parse = vi.spyOn(JSON, "parse");
    loads.count = 0;
    const report = await runAudit(URL, {
      maxPages: pages.length,
      prefetchedPages: pages,
      prefetchedMetadata: { baseUrl: "https://a.test", wellKnown: {} },
    });
    clearChecks();
    expect(report.pagesScanned).toBe(pages.length);
    const ids = report.categories.flatMap(({ checks }) => checks.map(({ id }) => id));
    expect(ids).toContain("ecommerce-product-schema");
    expect(ids).toContain("local-business-hours-jsonld");
    expect(loads.count).toBeLessThanOrEqual(pages.length + 2);
    // Once in `parseHTML` and once for the facts of a page that keeps only the source.
    const reads = parse.mock.calls.filter(([text]) => text === json).length;
    expect(reads).toBeLessThanOrEqual(2 * pages.length + 2);
  });

  it("lose the DOM that an earlier audit kept", () => {
    const page = { html: "<p>x</p>" };
    const { $ } = parsePage(page);
    limitKeptDoms([{ html: "x".repeat(MAX_KEPT_DOM_HTML) }, page]);
    expect(parsePage(page).$).not.toBe($);
  });

  it("read long lists and JSON-LD with many values again, and keep the rest", () => {
    const filler = "x".repeat(MAX_KEPT_DOM_HTML);
    const jsonLd = (value: unknown) =>
      `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
    const read = (head: string) => {
      const first = { html: filler };
      const second = { html: head };
      limitKeptDoms([first, second]);
      const parsed = parsePage(second);
      return parsed;
    };
    const small = read(`<a href="/a">x</a>${jsonLd({ name: "n".repeat(1_000_000) })}`);
    expect(small.links).toBe(small.links);
    expect(small.jsonLd).toBe(small.jsonLd);

    const large = read(`${'<a href="/a">x</a>'.repeat(6_000)}${jsonLd(Array(6_000).fill({}))}`);
    const other = { html: "<p>x</p>" };
    limitKeptDoms([{ html: filler }, other]);
    const { links } = large;
    expect(links).toHaveLength(6_000);
    void parsePage(other).$;
    expect(large.links).not.toBe(links);
    expect(large.links).toEqual(links);
    expect(large.jsonLd).toEqual([Array(6_000).fill({})]);
  });

  it("gives one DOM while a check works on one page", () => {
    const pages = Array.from({ length: 11 }, () => ({ html }));
    limitKeptDoms(pages);
    const last = parsePage(pages[10]);
    expect(last.$).toBe(last.$);
  });
});
