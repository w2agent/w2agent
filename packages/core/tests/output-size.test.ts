import { afterEach, describe, expect, it, vi } from "vitest";
import { extractProducts } from "../src/generate/ecommerce.js";
import { generateFaq } from "../src/generate/faq.js";
import { fieldText, jsonLength } from "../src/generate/field-text.js";
import { htmlToMarkdown, siteBudget } from "../src/generate/html-to-markdown.js";
import { generateMcpServer } from "../src/generate/mcp-server.js";
import type { GenerateContext, GeneratedFile } from "../src/generate/types.js";
import { generateWebMcp } from "../src/generate/webmcp.js";
import { runGenerate } from "../src/index.js";
import { parseOpenAPISpec } from "../src/shared/openapi.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const URL = "https://a.test/";
const SIZE = 200_000;
/** Every C0 control except tab and newline, DEL, and the C1 controls. */
const isControl = (code: number) => (code < 32 && code !== 9 && code !== 10) || code >= 127;
const CONTROLS = String.fromCharCode(...[...Array(160).keys()].filter(isControl));
const fill = (text: string, size = SIZE) => text.repeat(Math.ceil(size / text.length));
const numbered = (make: (i: number) => string, count: number) =>
  Array.from({ length: count }, (_, i) => make(i)).join("");

const total = (files: GeneratedFile[]) => files.reduce((sum, { size }) => sum + size, 0);
const context = (html: string, pages = 1) => {
  const budget = siteBudget();
  return {
    baseUrl: "https://a.test",
    pages: Array.from({ length: pages }, (_, i) =>
      htmlToMarkdown(html.replaceAll("PAGE", String(i)), `${URL}p${i}`, {}, budget),
    ),
    rawPages: [],
    metadata: {},
  } as unknown as GenerateContext;
};

async function generate(body: string) {
  vi.stubGlobal("fetch", async (input: string) => {
    if (new globalThis.URL(input).pathname !== "/") return new Response("", { status: 404 });
    return new Response(`<title>Home</title><p>Some words.</p>${body}`, {
      headers: { "content-type": "text/html" },
    });
  });
  const { files } = await runGenerate(URL, {
    formats: ["llms-txt", "full", "markdown", "faq", "schema-org", "mcp-server", "webmcp"],
  });
  return files;
}

describe("form text that a site makes long", () => {
  const long = fill("<");
  it.each([
    ["name", `<input required name="${long}">`],
    ["label", `<input name=q aria-label="${long}">`],
    ["label element", `<input name=q id=x><label for=x>${fill("&lt;")}</label>`],
    ["type", `<input name=q type="${long}">`],
    ["option", `<select name=q><option value="${long}"><option value=a></select>`],
    ["pattern", `<input name=q pattern="${long}" min="${long}" max="${long}">`],
  ])("%s: the files stay small", async (_name, control) => {
    const files = await generate(`<form action=/s method=post>${control}</form>`);
    expect(total(files)).toBeLessThan(250_000);
  });

  it.each([
    ["action", `<form action="/s${long}"><input name=q></form>`],
    ["form name and id", `<form action=/s name="${long}" id="${long}"><input name=q></form>`],
  ])("%s: the files stay small", async (_name, form) => {
    expect(total(await generate(form))).toBeLessThan(250_000);
  });

  it("offers a form without its long options, and cuts its labels", () => {
    const [form] =
      htmlToMarkdown(
        `<form action=/s><select name=q aria-label="${long}"><option value="${long}"><option value=a></select></form>`,
        URL,
      ).forms ?? [];
    expect(form.fields[0].options).toEqual(["a"]);
    expect(form.fields[0].label).toBe("<".repeat(1_000));
  });

  it("does not offer a form when it cannot name one of its controls", () => {
    const html = `<form action=/s><input name=q><input name="${"n".repeat(1_001)}"></form><form action=/t><input name="${"n".repeat(1_000)}"></form>`;
    expect(htmlToMarkdown(html, URL).forms?.map((form) => form.action)).toEqual(["/t"]);
  });
});

describe("many forms", () => {
  const named = (text: string) => (i: number) =>
    `<form method=post action="/PAGE/${i}"><input required name="${i}${text.repeat(900)}"></form>`;
  it.each([
    ["names of <", named("<")],
    ["names of quotes", named("&quot;")],
    ["short names", (i: number) => `<form method=post action=/PAGE/${i}><input name=b></form>`],
    [
      "long actions",
      (i: number) => `<form method=post action="/PAGE/${i}${"'".repeat(1_900)}"><input name=b>`,
    ],
  ])("%s: the tools stay within their limits", (_name, form) => {
    const ctx = context(
      `${numbered(form, 400).replaceAll("<input name=b>", "<input name=b></form>")}`,
      12,
    );
    const webmcp = generateWebMcp(ctx);
    expect(webmcp).toHaveLength(2);
    expect(total(webmcp)).toBeLessThan(8_100_000);
    for (const target of [undefined, "vercel", "cf"] as const) {
      const code = generateMcpServer(ctx, target as never).filter(
        ({ filename }) => !filename.includes("/data/"),
      );
      expect(total(code), String(target)).toBeLessThan(10_100_000);
    }
  });

  it("leaves out only the forms that do not fit", () => {
    const wide = `<form action=/wide method=post>${numbered((i) => `<input name="${i}${"<".repeat(900)}">`, 900)}</form>`;
    const ctx = context(`${wide}<form action=/small method=post><input name=q></form>`);
    expect(ctx.pages[0].forms).toHaveLength(2);
    const [html, script] = generateWebMcp(ctx);
    expect(html.content).toContain('action="/small"');
    expect(script.content).toContain("/small");
    expect(html.content).not.toContain('action="/wide"');
  });
});

describe("control characters in page text", () => {
  const text = fill(CONTROLS);
  it.each([
    ["code", `<pre>x${text}</pre>`],
    ["heading", `<h1>x${text}</h1>`],
    ["table", `<table><tr><td>x${text}</table>`],
    ["title", `<title>x${text}</title>`],
    [
      "answer",
      `<p>frequently asked</p><dl><dt>What is this page?<dd>It is a page of words.${text}`,
    ],
    [
      "answer in JSON-LD",
      `<p>frequently asked</p><script type="application/ld+json">${JSON.stringify({
        "@type": "FAQPage",
        mainEntity: [
          {
            "@type": "Question",
            name: "What is this page?",
            acceptedAnswer: { text: `It is a page of words.${text}` },
          },
        ],
      })}</script>`,
    ],
  ])("%s: the files do not hold them", async (_name, body) => {
    const files = await generate(body);
    expect(total(files)).toBeLessThan(250_000);
    for (const { filename, content } of files) {
      expect(
        [...content].some((c) => isControl(c.charCodeAt(0)) && c < "\u00a0"),
        filename,
      ).toBe(false);
    }
  });

  it("are the only characters that text loses", () => {
    const kept = 'a\tb\nc é \u00a0 一段 🚀 \u200b\u2028 \\ "';
    expect(fieldText(kept)).toBe(kept);
    expect(fieldText(`${CONTROLS}a${CONTROLS}`).trim()).toBe("a");
    expect(fieldText("one\ftwo\vthree\rfour\r\nfive")).toBe("one two three four\nfive");
    expect(fieldText("🚀".repeat(3), 3)).toBe("🚀");
    const { markdown } = htmlToMarkdown(`<pre><code>\tif (a) {\n\t}\n</code></pre>`, URL);
    expect(markdown).toContain("\tif (a) {\n\t}");
  });
});

describe("limits count what JSON writes", () => {
  it("for the text of a site", () => {
    const budget = { ...siteBudget(), markdown: 100_000 };
    const pages = ['"', "\\", "一", "a"].map(
      (c) =>
        htmlToMarkdown(`<main><p>${c.repeat(30_000)}</p></main>`, URL, {}, { ...budget }).markdown,
    );
    expect(pages.map(jsonLength)).toEqual([60_000, 60_000, 90_000, 30_000]);
    const shared = { ...budget };
    const both = ['"', "a", "a", "a"].map(
      (c) => htmlToMarkdown(`<main><p>${c.repeat(30_000)}</p></main>`, URL, {}, shared).markdown,
    );
    // The third page gets what is left, the fourth nothing.
    expect(both.map(jsonLength)).toEqual([60_000, 30_000, expect.closeTo(10_000, -3), 0]);
  });

  it("and keep the start of every page of a large site", () => {
    const budget = siteBudget(40);
    const html = `<main>${numbered((i) => `<p>${i} ${"words ".repeat(20)}</p>`, 8_000)}</main>`;
    const sizes = Array.from({ length: 40 }, () =>
      jsonLength(htmlToMarkdown(html, URL, {}, budget).markdown),
    );
    expect(sizes[0]).toBeGreaterThan(900_000);
    expect(Math.min(...sizes)).toBeGreaterThan(15_000);
    expect(sizes.reduce((sum, size) => sum + size)).toBeLessThan(15_000_000);
  });

  it("and cut a long block of a later page, not leave it out", () => {
    const code = `<pre><code>${"line of an example\n".repeat(20_000)}</code></pre>`;
    const table = `<table><tr><td>${"word ".repeat(80_000)}</td></tr></table>`;
    for (const block of [code, `<p>${"word 🚀 ".repeat(50_000)}</p>`, table]) {
      const budget = siteBudget(100);
      budget.markdown = budget.perPage * 100;
      const { markdown } = htmlToMarkdown(`<main>${block}<p>AFTER</p></main>`, URL, {}, budget);
      expect(jsonLength(markdown), block.slice(0, 12)).toBeGreaterThan(70_000);
      expect(jsonLength(markdown), block.slice(0, 12)).toBeLessThan(76_000);
      expect(markdown.isWellFormed()).toBe(true);
      if (block === code) expect(markdown).toMatch(/\nline of an example\n```$/);
    }
  });

  it("and close every code block that they cut", () => {
    for (let limit = 1; limit < 110; limit++) {
      const budget = { ...siteBudget(), markdown: limit };
      const html =
        '<main><p>text</p><pre><code class="language-javascript">a b c d e f</code></pre></main>';
      const { markdown } = htmlToMarkdown(html, URL, {}, budget);
      expect((markdown.match(/`+/g) ?? []).join(" "), String(limit)).toMatch(/^(``` ```)?$/);
    }
  });

  it("and put a longer fence around code that shows a fence", () => {
    const page = (code: string) =>
      htmlToMarkdown(`<main><pre>${code}</pre><p>after</p></main>`, URL).markdown;
    expect(page("```js\nx\n```")).toContain("````\n```js\nx\n```\n````\n\nafter");
    for (const hidden of ["\u0001```", "`\u0001``", "\f```", "\u009b```"]) {
      expect(page(`${hidden}\nx`), JSON.stringify(hidden)).toMatch(
        /^````\n[\s\S]*\n````\n\nafter/m,
      );
    }
    const joined = page(Array(4).fill("`".repeat(50)).join("\u0001"));
    expect(joined.match(/`+/g)?.map((run) => run.length)).toEqual([51, 50, 51]);
    expect(page("`".repeat(100_000)).length).toBeLessThan(200);
  });

  it("and do not read code blocks that do not fit", () => {
    const code = `${"`".repeat(50)}a`.repeat(156);
    const page = (blocks: number) => {
      const nested = "<code>".repeat(169) + code + "</code>".repeat(170);
      const block = `<div><pre><code class=language-${"l".repeat(1500)}>${nested}</pre></div>`;
      return `<main><p>${"x ".repeat(37_000)}</p>${block.repeat(blocks)}</main>`;
    };
    const budget = () => ({ ...siteBudget(100), markdown: 75_000, pages: 0, perPage: 75_000 });
    htmlToMarkdown(page(5), URL, {}, budget());
    const start = process.cpuUsage();
    const { markdown } = htmlToMarkdown(page(100), URL, {}, budget());
    const { user } = process.cpuUsage(start);
    expect(markdown).not.toContain("`");
    // About 0.1 s. It was more than 10 s when each block was read before the limit was checked.
    expect(user / 1e6).toBeLessThan(5);
  });

  it("and let no text outside a code block open one", () => {
    const fence = /^[ \t>*+\-\d.)]*(`{3,}|~{3,})/gm;
    for (const text of [
      "<p>```</p>",
      "<p>~~~</p>",
      "<p>\u0001```</p>",
      "<p><code>``</code></p>",
      "<h2>a\n```\nb</h2>",
      "<code>a\n```\nb</code>",
      "<blockquote>```</blockquote>",
      "<table><tr><td>a\n```\nb</td></tr></table>",
      "<ul><li>```</li><li><pre>```\nx</pre></li></ul>",
      "<ol><li>~~~~</li></ol>",
      "<div>```</div>",
    ]) {
      const { markdown } = htmlToMarkdown(`<main>${text}<pre># code</pre></main>`, URL);
      expect(markdown.match(fence), text).toEqual(["```", "```"]);
      expect(markdown.endsWith("\n```\n# code\n```"), text).toBe(true);
    }
    const plain = "<p>Use <code>a`b</code> - or ``this`` ~~now~~</p>";
    expect(htmlToMarkdown(`<main>${plain}</main>`, URL).markdown).toBe(
      "Use `a`b` - or ``this`` ~~now~~",
    );
  });

  it("and count the characters that a code block loses", () => {
    for (const lost of ["\u0001", "`"]) {
      const page = (size: number) =>
        htmlToMarkdown(
          `<main><pre>${lost.repeat(size)}</pre><p>after</p></main>`,
          URL,
          {},
          { ...siteBudget(), markdown: 50_000 },
        ).markdown;
      expect(page(40_000)).toMatch(/after$/);
      expect(page(60_000)).toMatch(/^(`+)\n(`+\n)?\1$/);
    }
  });

  it("and read every small cell of a site with large tables", () => {
    const budget = siteBudget(100);
    const html = `<table>${`<tr>${"<td>1</td>".repeat(10)}</tr>`.repeat(3_000)}</table>`;
    const page = htmlToMarkdown(html, URL, {}, budget).markdown;
    expect(page.match(/1/g)).toHaveLength(30_000);
    expect(budget.cellText).toBeGreaterThan(50_000_000 * 0.99);
  });

  it("for the titles of a site", () => {
    const budget = { ...siteBudget(), markdown: 20_005 };
    const pages = [1, 2, 3].map((i) =>
      htmlToMarkdown(`<title>${"t".repeat(20_000)}</title><p>page ${i}</p>`, URL, {}, budget),
    );
    expect(pages.map(({ markdown }) => markdown)).toEqual(["page 1", "page 2", ""]);
  });

  it.each(["\ud800", "一", '"'])("for the products of a site, in %j", (char) => {
    const text = char.repeat(10_000);
    const rawPages = Array.from({ length: 100 }, (_, i) => ({
      url: `${URL}p${i}`,
      status: 200,
      html: `<script type="application/ld+json">${JSON.stringify({
        "@type": "Product",
        name: `${i}${text}`,
        description: text,
        sku: `${i}${text}`,
        offers: { price: "1" },
      })}</script>`,
      headers: {},
    }));
    const products = extractProducts({ rawPages } as unknown as GenerateContext);
    expect(products.length).toBeGreaterThan(5);
    expect(Buffer.byteLength(JSON.stringify(products))).toBeLessThan(3_100_000);
  });

  it("for the text of an API file", () => {
    const get = { description: fill("\u0001", 300_000), parameters: [] };
    const paths = Object.fromEntries([...Array(20).keys()].map((i) => [`/p${i}`, { get }]));
    const spec = parseOpenAPISpec({ openapi: "3.0.0", paths }, `${URL}openapi.json`);
    expect(JSON.stringify(spec).length).toBeLessThan(4_100_000);
  });
});

describe("measuring costs no more than the limit", () => {
  /** Characters that a call to `run` gives to JSON.stringify and to the control character filter. */
  const measured = (run: () => unknown) => {
    let characters = 0;
    const stringify = JSON.stringify;
    const replace = String.prototype.replace;
    vi.spyOn(JSON, "stringify").mockImplementation((...args: unknown[]) => {
      const text = stringify(...(args as Parameters<typeof stringify>));
      characters += text?.length ?? 0;
      return text;
    });
    vi.spyOn(String.prototype, "replace").mockImplementation(function (
      this: string,
      ...args: unknown[]
    ) {
      if (String(args[0]).includes("\\u007f-\\u009f")) characters += this.length;
      return Reflect.apply(replace, this, args);
    });
    run();
    vi.restoreAllMocks();
    return characters;
  };

  it.each(["d", "\u0001"])("parameters that share one long description of %j", (char) => {
    const parameters = Array.from({ length: 5_000 }, () => ({ $ref: "#/components/parameters/p" }));
    const components = {
      parameters: { p: { name: "p", in: "query", description: char.repeat(80_000) } },
    };
    const spec = {
      openapi: "3.0.0",
      paths: { "/small": { get: {} }, "/a": { get: { parameters } } },
      components,
    };
    let result: ReturnType<typeof parseOpenAPISpec> = null;
    const work = measured(() => {
      result = parseOpenAPISpec(spec, `${URL}openapi.json`);
    });
    expect(work).toBeGreaterThan(1_000);
    expect(work).toBeLessThan(5_000_000);
    expect(JSON.stringify(result)).toContain('"path":"/small"');
  });

  it.each([
    [
      "a label in nested forms",
      `${"<form action=/a><div></form>".repeat(200)}<input name=q aria-label="${fill("\u0001")}">`,
    ],
    [
      "a line of control characters in nested lists",
      `<main>${"<ul><li>".repeat(200)}${fill("\u0001")}</main>`,
    ],
  ])("%s", (_name, html) => {
    expect(measured(() => htmlToMarkdown(html, URL))).toBeLessThan(10_000_000);
  });

  it("a select without values that many forms share", async () => {
    const page = (n: number) =>
      `${"<form id=x action=/a></form>".repeat(n)}<select form=x name=s>${"<option>".repeat(n)}</select>`;
    await expectLinearCost((html) => htmlToMarkdown(html, URL), page, 2_000);
  });

  it("the FAQ of pages after the limit", () => {
    const answer = fill("answer ", 3_000_000);
    const html = `<dl><dt>What is this page?<dd>${answer}<dt>x<dd>y</dl>`;
    const rawPages = Array.from({ length: 12 }, () => ({
      url: URL,
      status: 200,
      html,
      headers: {},
    }));
    const ctx = { rawPages } as unknown as GenerateContext;
    expect(measured(() => generateFaq(ctx))).toBeLessThan(13_000_000);
  });
});

it("tables inside tables: the text of the inner cells is not read again without a limit", () => {
  const trim = String.prototype.trim;
  let read = 0;
  vi.spyOn(String.prototype, "trim").mockImplementation(function (this: string) {
    read += this.length;
    return Reflect.apply(trim, this, []);
  });
  htmlToMarkdown(`${"<table><tr><td>".repeat(120)}${" ".repeat(1_000_000)}`, URL);
  vi.restoreAllMocks();
  expect(read).toBeGreaterThan(1_000_000);
  expect(read).toBeLessThan(60_000_000);
});
