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
  it("does not parse JSON-LD with more values than a real page", () => {
    const block = (json: string) => `<script type="application/ld+json">${json}</script>`;
    const { jsonLd } = parseHTML(block('{"a":1}') + block(`[${"{},".repeat(400_000)}{}]`));
    expect(jsonLd).toEqual([{ a: 1 }]);
  });

  it("keeps the text of a page that is nested deeply", () => {
    const { text } = parseHTML("<article>".repeat(480) + "word ".repeat(300_000));
    expect(text.length).toBe(1_499_999);
  });

  it("keeps large JSON-LD of pages past the DOM limit as source only", () => {
    const json = `<script type="application/ld+json">[${"{},".repeat(20_000)}{}]</script>`;
    const pages = [page("x".repeat(MAX_KEPT_DOM_HTML)), page(json), page(json)];
    limitKeptDoms(pages);
    const parsed = parsePage(pages[1]);
    const first = parsed.jsonLd;
    expect(first).toEqual(parseHTML(json).jsonLd);
    expect(parsed.jsonLd).not.toBe(first);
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
    ["terms", (text: string) => `${"<dl><dt>q?</dt><dd>".repeat(100)}${text}`],
    ["headings", (text: string) => `${"<h2>Is it so?</h2><p><object>".repeat(100)}${text}`],
  ])("limits the FAQ text of a site with nested %s", (_, html) => {
    const pages = Array.from({ length: 12 }, (_, i) => html(`answer ${i} `.repeat(8_000)));
    const faq = generateFaq(context(pages));
    expect(JSON.stringify(faq).length).toBeLessThan(25_000_000);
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
    const { files } = await generate([long, `${long}b`, "/a/b", "/a-b", "/A-B"]);
    const names = files.map((f) => f.filename).filter((n) => n.startsWith("markdown/"));
    expect(names).toHaveLength(6);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(6);
    for (const name of names) expect(name.length).toBeLessThan(200);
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
    expect(table).not.toMatch(/(?<!\\)<img|(?<!\\)\[l/);
    expect(table).toContain("| Plain | $2.00 |  |  | https://a.test/p |");
  });

  it("stays in its cell of the business info", () => {
    const table = generateBusinessInfoTable({ name: value, type: "Shop", menu: value } as never);
    expect(table.split("\n")).toHaveLength(6);
    expect(table).not.toMatch(/(?<!\\)<img/);
  });
});

describe("isPrivateHost", () => {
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
