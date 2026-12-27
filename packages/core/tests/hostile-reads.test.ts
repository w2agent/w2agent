import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ecommerceChecks } from "../src/audit/checks/ecommerce.js";
import { protocolChecks } from "../src/audit/checks/protocols.js";
import { DetailRows } from "../src/audit/shared/detail-rows.js";
import type { FetchedPage } from "../src/audit/types.js";
import { generateProductCatalog, generateProductId } from "../src/generate/ecommerce.js";
import { generateFaq } from "../src/generate/faq.js";
import { htmlToMarkdown, siteBudget } from "../src/generate/html-to-markdown.js";
import { generateLlmsTxt } from "../src/generate/llms-txt.js";
import { generateBusinessInfoTable } from "../src/generate/local-business.js";
import type { GenerateContext } from "../src/generate/types.js";
import { generateWebMcp } from "../src/generate/webmcp.js";
import { detectPlatform, runGenerate } from "../src/index.js";
import { loadHtml, MAX_NODE_LEVELS } from "../src/shared/dom.js";
import {
  limitKeptDoms,
  MAX_KEPT_DOM_HTML,
  parseHTML,
  parsePage,
  scriptText,
} from "../src/shared/html-parser.js";
import { parseOpenAPISpec } from "../src/shared/openapi.js";
import { isPrivateHost } from "../src/shared/url-policy.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

const limits = vi.hoisted((): { markdown?: number } => ({}));
vi.mock("../src/generate/html-to-markdown.js", async (importOriginal) => {
  const module = await importOriginal<typeof import("../src/generate/html-to-markdown.js")>();
  return {
    ...module,
    siteBudget: () => ({ ...module.siteBudget(), ...(limits.markdown ? limits : {}) }),
  };
});
const numberedPaths = (name: string, count: number) =>
  Array.from({ length: count }, (_, i) => `/${name}/${i}`);

vi.setConfig({ testTimeout: 240_000 });

const page = (html: string, url = "https://a.test/") =>
  ({ url, html, status: 200, headers: {}, responseTime: 1 }) as unknown as FetchedPage;
const context = (htmls: string[]) => {
  const rawPages = htmls.map((html, i) => page(html, `https://a.test/${i}`));
  return {
    baseUrl: "https://a.test",
    pages: rawPages.map((p) => htmlToMarkdown(p.html, p.url)),
    rawPages,
    metadata: {},
  } as unknown as GenerateContext;
};
const numbered = (count: number, part: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => part(i)).join("");
const check = (id: string) => [...protocolChecks, ...ecommerceChecks].find((c) => c.id === id);

/** Nodes below each `selector` match, added up: the work of a check that reads every match. */
function visits(html: string, selector: string): number {
  const { $ } = loadHtml(html);
  let total = 0;
  $(selector).each((_, node) => {
    total += $(node).find("*").length;
  });
  return total;
}

describe("content that is nested in many ancestors", () => {
  it.each([
    ["form", `${"<form action=/a><div></form>".repeat(250)}${"<input>".repeat(98_000)}`],
    ["details", `${"<details>".repeat(480)}${"<b></b>".repeat(95_000)}`],
    ["li", `${"<ul><li>".repeat(240)}${"<i></i>".repeat(95_000)}`],
    ["script", `<svg>${"<script>".repeat(500)}${"<g/>".repeat(97_000)}`],
  ])("bounds the work of reading every %s", (selector, html) => {
    expect(visits(html, selector)).toBeLessThanOrEqual(MAX_NODE_LEVELS);
    expect(loadHtml(html).truncated).toBe(true);
  });

  it("keeps a large page that is not nested deeply", () => {
    const html = `${"<div>".repeat(25)}${"<p>some text</p>".repeat(90_000)}`;
    const { $, truncated } = loadHtml(html);
    expect(truncated).toBe(false);
    expect($("p").length).toBe(90_000);
  });

  it("reads the source of nested SVG scripts without the elements in them", () => {
    const { $ } = loadHtml("<svg><script>a<script>b</script><g>c</g>d</script></svg>");
    expect($("script").toArray().map(scriptText)).toEqual(["ad", "b"]);
  });

  it("detects the platform of a page with nested SVG scripts in linear time", async () => {
    await expectLinearCost(
      (html) => detectPlatform([page(html)], { baseUrl: "https://a.test" } as never),
      (n) => `<svg>${"<script>".repeat(100)}${"<g/>".repeat(n)}`,
      4_000,
    );
  });
});

describe("one site that asks for a lot of work", () => {
  it("makes a product id from a long canonical URL in linear time", async () => {
    await expectLinearCost(
      (url) => generateProductId(url),
      (n) => `https://a.test/${"?".repeat(n)}\n`,
      20_000,
    );
  });

  it.each([
    "https://a.test/p?x=1",
    "https://a.test/p/",
    "https://a.test/a?b\n/c?d",
    "https://a.test/a?b\n",
    "https://a.test/a",
  ])("gives %j the product id it always had", (url) => {
    const before = url.toLowerCase().replace(/\/$/, "").replace(/\?.*$/, "");
    expect(generateProductId(url)).toBe(generateProductId("", before));
  });

  it("follows a shared OpenAPI reference once", () => {
    let reads = 0;
    const spec = {
      openapi: "3.0.0",
      components: {
        parameters: {
          get P() {
            reads++;
            return { name: "q", in: "query" };
          },
        },
      },
      paths: {
        "/a": {
          parameters: Array.from({ length: 5_000 }, () => ({ $ref: "#/components/parameters/P" })),
          get: {},
          post: {},
        },
      },
    };
    const parsed = parseOpenAPISpec(spec, "https://a.test/openapi.json");
    expect(parsed?.endpoints.map((e) => e.parameters.length)).toEqual([1, 1]);
    expect(reads).toBe(1);
  });

  it("does not follow an OpenAPI reference longer than any real one", () => {
    const spec = {
      openapi: "3.0.0",
      paths: { "/a": { get: { parameters: [{ $ref: `#/${"a/".repeat(5_000)}b` }] } } },
    };
    expect(parseOpenAPISpec(spec, "https://a.test/o.json")?.endpoints[0].parameters).toEqual([]);
  });

  it("writes the WebMCP files of a wide form in linear time", async () => {
    await expectLinearCost(
      (html) => generateWebMcp(context([html])),
      (n) => `<form action=/s method=post>${numbered(n, (i) => `<input name=n${i}>`)}</form>`,
      2_000,
    );
  });

  it("limits the rows of a report but counts all of them", async () => {
    const html = "<form toolname=t></form>".repeat(3_000);
    const result = await check("webmcp-declarative")?.run(
      [page(html, `https://a.test/${"a".repeat(500)}`)],
      {} as never,
    );
    expect(result?.message).toBe("3000/3000 task forms declare WebMCP tools");
    expect(result?.details?.length).toBeLessThan(30_000);
    expect(result?.details).toMatch(/\nand 29\d\d more$/);
  });

  it("keeps short lists of rows as they are", () => {
    const rows = new DetailRows();
    rows.add("a");
    rows.add("b");
    expect(rows.join(", ")).toBe("a, b");
  });

  it("does not report a checkout path as blocked when the rules are too costly to match", async () => {
    const robotsTxt = `User-agent: *\n${numbered(9_000, (i) => `Disallow: /*${"a*".repeat(40)}${i}$\n`)}`;
    const result = await check("ecommerce-checkout-accessible")?.run(
      [page(numbered(300, (i) => `<a href="/checkout/${"a".repeat(500)}${i}b">x</a>`))],
      { baseUrl: "https://a.test", robotsTxt } as never,
    );
    expect(result?.message).toContain("accessible to agents");
  });
});

describe("limits for a whole site", () => {
  it("skips a JSON-LD block with more values than a real page, and says so", () => {
    const block = (json: string) => `<script type="application/ld+json">${json}</script>`;
    const large = block(`[${"{},".repeat(400_000)}{}]`);
    const page = parseHTML(block('{"a":1}') + large + block('{"b":2}'));
    expect(page.jsonLd).toEqual([{ a: 1 }, { b: 2 }]);
    expect(page.truncated).toBe(true);
    expect(parseHTML(block('{"a":1}')).truncated).toBe(false);
  });

  it("keeps the text of a page that is nested deeply", () => {
    const { text } = parseHTML("<article>".repeat(480) + "word ".repeat(300_000));
    expect(text.length).toBe(1_499_999);
  });

  it("keeps large JSON-LD of pages past the DOM limit as source only", () => {
    const json = `<script type="application/ld+json">[${"{},".repeat(20_000)}{}]</script>`;
    const other = json.replaceAll("{}", "[]");
    const pages = [page("x".repeat(MAX_KEPT_DOM_HTML)), page(json), page(other)];
    limitKeptDoms(pages);
    const parsed = parsePage(pages[1]);
    const first = parsed.jsonLd;
    expect(first).toEqual(parseHTML(json).jsonLd);
    expect(parsed.jsonLd).toBe(first);
    expect(parsePage(pages[2]).jsonLd).toEqual(parseHTML(other).jsonLd);
    expect(parsed.jsonLd).not.toBe(first);
    expect(parsed.jsonLd).toEqual(first);
  });

  it("drops long attributes that are nested deeply", () => {
    const image = `<img src="data:image/png;base64,${"A".repeat(60_000)}">`.repeat(32);
    expect(parseHTML("<div>".repeat(60) + image).truncated).toBe(false);
    expect(parseHTML("<div>".repeat(300) + image).truncated).toBe(true);
  });

  const nestedQuestions = {
    terms: (text: string) =>
      `<main>${numbered(100, (i) => `<dl><dt>Is this really the case ${i}?</dt><dd>`)}${text}`,
    headings: (text: string) =>
      `<main>Frequently asked${numbered(100, (i) => `<h2>Is this really the case ${i}?</h2><p><object>`)}${text}`,
  };

  it.each([
    "terms",
    "headings",
  ] as const)("limits the FAQ text of a page with nested %s", (name) => {
    const size = (words: number) =>
      JSON.stringify(generateFaq(context([nestedQuestions[name]("word ".repeat(words))]))).length;
    expect(size(100)).toBeGreaterThan(50_000);
    expect(size(80_000)).toBeLessThan(4_500_000);
  });

  it("reads the asked sections first, up to the limit of the site", async () => {
    const text = "<p>Some words about this page.</p>".repeat(1_000);
    const paths = [...numberedPaths("docs", 4), ...numberedPaths("shop", 2)];
    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname !== "/" && !paths.includes(pathname)) return new Response("", { status: 404 });
      const body = pathname === "/" ? paths.map((p) => `<a href="${p}">x</a>`).join("") : text;
      return new Response(`<title>T</title><main>${body}</main>`, {
        headers: { "content-type": "text/html" },
      });
    });
    limits.markdown = 70_000;
    const lengths = async (sections?: string[]) => {
      const { files } = await runGenerate("https://a.test", { formats: ["markdown"], sections });
      return files.filter((f) => f.content.length > 20_000).map((f) => f.filename);
    };
    try {
      expect(await lengths()).toHaveLength(2);
      expect(await lengths(["shop"])).toEqual(["markdown/shop-0.md", "markdown/shop-1.md"]);
    } finally {
      limits.markdown = undefined;
      vi.unstubAllGlobals();
    }
  });

  it("stops at the text and form limit of the site", () => {
    const budget = siteBudget();
    budget.markdown = 1_000;
    budget.forms = 500;
    const html = `<main>${"<p>some words here</p>".repeat(30)}<form action=/a>${numbered(5, (i) => `<input name=n${i}>`)}</form></main>`;
    const pages = [1, 2, 3, 4].map((i) => htmlToMarkdown(html, `https://a.test/${i}`, {}, budget));
    expect(pages[0].forms).toHaveLength(1);
    expect(pages[3].forms).toBeUndefined();
    expect(pages.reduce((sum, p) => sum + p.markdown.length, 0)).toBeLessThanOrEqual(1_000);
  });

  it.each([
    "terms",
    "headings",
  ] as const)("limits the FAQ text of a site with nested %s", (name) => {
    const pages = Array.from({ length: 12 }, (_, i) =>
      nestedQuestions[name](`answer ${i} `.repeat(3_000)).replaceAll("the case", `case ${i}`),
    );
    const size = JSON.stringify(generateFaq(context(pages))).length;
    expect(size).toBeGreaterThan(15_000_000);
    expect(size).toBeLessThan(25_000_000);
  });
});

describe("names from a site", () => {
  const generate = async (paths: string[]) => {
    const text = "<p>Some words about this page.</p>".repeat(5);
    vi.stubGlobal("fetch", async (input: string) => {
      const { pathname } = new URL(input);
      if (pathname !== "/" && !paths.includes(pathname)) return new Response("", { status: 404 });
      const links = paths.map((p) => `<a href="${p}">x</a>`).join("");
      return new Response(`<title>T</title><main>${text}${links}</main>`, {
        headers: { "content-type": "text/html" },
      });
    });
    try {
      return await runGenerate("https://a.test/", { formats: ["llms-txt", "markdown"] });
    } finally {
      vi.unstubAllGlobals();
    }
  };

  it.each(["constructor", "__proto__", "tostring"])("accepts the section %s", (name) => {
    const text = generateLlmsTxt(
      [{ url: `https://a.test/${name}/x`, title: "T", description: "", markdown: "text" }],
      { siteName: "S", siteDescription: "" },
    );
    expect(text.toLowerCase()).toContain(`## ${name}`);
  });

  it("gives every page its own file name of a legal length", async () => {
    const long = "/".concat("a".repeat(300));
    const headline = `/blog/${"a-long-headline-".repeat(10)}end`;
    // The name that the second of "/a-b" and "/a/b" gets, taken by a page of the site.
    const hash = createHash("sha256").update("https://a.test/a/b").digest("hex").slice(0, 10);
    const paths = [`/a-b-${hash}`, "/a-b", "/a/b", "/A-B", long, `${long}b`, headline];
    const { files } = await generate(paths);
    const names = files.map((f) => f.filename).filter((n) => n.startsWith("markdown/"));
    expect(names).toHaveLength(8);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(8);
    for (const name of names) expect(name.replace("markdown/", "").length).toBeLessThan(256);
    expect(names).toContain(`markdown/${headline.slice(1).replace("/", "-")}.md`);
    expect(names).toContain("markdown/index.md");
  });
});

describe("site text in Markdown tables", () => {
  const value = "x | y\n# Heading <img src=a> [l](https://b.test)";

  it("stays in its cell of the product catalog", () => {
    const table = generateProductCatalog(
      [
        { productId: "p", name: value, availability: value, currency: value, price: 1 } as never,
        { productId: "q", name: "Plain", url: "https://a.test/p", price: 2 } as never,
      ].map((p: object) => ({ url: "https://a.test/a|b", ...p })) as never,
    );
    expect(table.split("\n")).toHaveLength(5);
    expect(table).not.toMatch(/(?<!\\)<img|(?<!\\)\]\(/);
    expect(table).toContain("| Plain | $2.00 |  |  | https://a.test/p |");
  });

  it("keeps ordinary names and addresses of products as they are", () => {
    const product = { name: "Salt & Pepper [2-pack]", url: "https://a.test/p_(1)", price: 5 };
    const table = generateProductCatalog([product] as never);
    expect(table).toContain("| Salt & Pepper [2-pack] | $5.00 |  |  | https://a.test/p_(1) |");
  });

  it("stays in its cell of the business info", () => {
    const table = generateBusinessInfoTable({ name: value, type: "Shop", menu: value } as never);
    expect(table.split("\n")).toHaveLength(6);
    expect(table).not.toMatch(/(?<!\\)<img/);
  });
});

describe("isPrivateHost", () => {
  it.each([
    "10.example.com",
    "127.0.0.1.example.com",
    "230.example.com",
    "100.64.example.com",
  ])("is false for the public name %s", (host) => {
    expect(isPrivateHost(host)).toBe(false);
  });

  it.each([
    "[::ffff:7f00:1]",
    "::ffff:10.0.0.1",
    "[64:ff9b::a9fe:a9fe]",
    "localhost.",
    "a.localhost",
    "100.64.0.1",
    "224.0.0.1",
    "[fe90::1]",
    "[febf::1]",
    "fd00:0ec2:0:0:0:0:0:254",
    "0:0:0:0:0:ffff:a00:1",
    "64:ff9b:1::a00:1",
    "64:ff9b::0.0.10.9",
    "[::ffff:0:a09]",
    "168.63.129.16",
  ])("refuses %s", (host) => expect(isPrivateHost(host)).toBe(true));

  it.each([
    "[::ffff:808:808]",
    "100.128.0.1",
    "198.18.0.1", // what some VPN and proxy tools answer for every public name
    "99.64.0.1",
    "fe80.example.com",
    "localhost.example.com",
    "[2606:4700::1]",
  ])("allows %s", (host) => expect(isPrivateHost(host)).toBe(false));
});
