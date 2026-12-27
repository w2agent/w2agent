import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import { loadHtml, MAX_DOM_ATTRIBUTES, MAX_DOM_DEPTH, MAX_DOM_NODES } from "../src/shared/dom.js";

const TESTS = dirname(fileURLToPath(import.meta.url));
const SRC = join(TESTS, "..", "src");

const FIXTURES = ["basic-page", "faq-page", "page-with-boilerplate", "with-schema"].map(
  (name) => [name, readFileSync(join(TESTS, "fixtures", `${name}.html`), "utf-8")] as const,
);

const EDGE_CASES: [string, string][] = [
  ["template content", "<div><template><i>a</i><b><i>b</i></b></template><i>c</i></div>"],
  ["noscript is raw text", "<body><noscript><i>x &amp; y</i></noscript><p>z"],
  ["misnested formatting", "<p><b><i>1<p>2</b>3</i>4<table><b>5<tr><td>6</table>7"],
  ["option and toggle values", "<select><option>A<option value=b>B</select><input type=checkbox>"],
  [
    "boolean attributes",
    "<input required=1 checked disabled='' value=1><details open=x>a</details>",
  ],
  ["entities and comments", "<p>&lt;a&gt;&nbsp;&copy<!-- c --> <b title='\"&'>x</b></p>"],
  ["scripts", "<script>if (a < b && c) '</div>'</script><style>a > b {}</style>"],
  ["foreign content", "<svg viewBox=1 xlink:href=a><g><title>t</title></g></svg><math><mi>x"],
  ["repeated html and body", "<html a=1><body b=1><html a=2 c=3><body b=2 d=4>x"],
  ["case flags", "<link href=a as=IMAGE><link href=b as=style><meta NAME=generator content=G>"],
  ["frameset", "<frameset><frame src=a></frameset>"],
  ["empty", ""],
];

const SELECTORS = [
  "title",
  "h1, h2, h3, h4, h5, h6",
  'script[type="application/ld+json"]',
  'meta[property^="og:"], meta[property^="article:"]',
  "a[href]",
  "link[href]:not([as=image i])",
  'meta[name="generator" i]',
  "script:not([src])",
  "form button, form input[type=submit]",
  '[itemtype*="schema.org/"]',
  "[class]",
  "i",
  "b",
  "p",
  "td",
  "input, select, textarea, option",
  "details",
  "body",
  "html",
  "*",
];
const ATTRIBUTES = ["href", "content", "required", "checked", "open", "value", "class", "as", "c"];

describe("loadHtml matches cheerio", () => {
  it.each([...FIXTURES, ...EDGE_CASES])("%s", (_name, html) => {
    const ours = loadHtml(html);
    expect(ours.truncated).toBe(false);
    // biome-ignore lint/suspicious/noExplicitAny: one reader for two selection types
    const read = ($: any, selector: string) =>
      $(selector)
        .toArray()
        .map((node: never) => {
          const $el = $(node);
          return {
            text: $el.text(),
            attributes: ATTRIBUTES.map((name) => $el.attr(name)),
            inner: $el.find("i, b, option").length,
            isB: $el.is("b, p"),
            closest: $el.closest("div, p, body").text(),
            parent: $el.parent("p, body").length,
            children: $el.children().length,
            contents: $el.contents().text(),
            next: $el.next().text(),
            nextB: $el.next("b").length,
            html: $el.html(),
          };
        });
    for (const selector of SELECTORS) {
      // A new tree each time: cheerio's .html() changes the <template> elements it renders.
      const theirs = cheerio.load(html);
      expect(read(ours.$, selector), selector).toEqual(read(theirs, selector));
      expect(ours.$(selector).text(), selector).toBe(theirs(selector).text());
      expect(ours.$(selector).first().text(), selector).toBe(theirs(selector).first().text());
    }
    const theirs = cheerio.load(html);
    expect(ours.$("i").add(ours.$("b, p").toArray()).text()).toBe(
      theirs("i").add(theirs("b, p")).text(),
    );
    ours.$("script, style, b").remove();
    theirs("script, style, b").remove();
    expect(ours.$("body").html()).toBe(theirs("body").html());
    expect(ours.$("body").text()).toBe(theirs("body").text());
  });

  it("parses a fragment like cheerio", () => {
    const html = "<td>a</td><template><i>b</i></template>&amp;<li>c";
    const ours = loadHtml(html, { fragment: true }).$.root();
    expect(ours.html()).toBe(cheerio.load(html, null, false).root().html());
  });
});

describe("parse limits", () => {
  const depthOf = (html: string) => {
    const { $, truncated } = loadHtml(html);
    let depth = 0;
    for (const start of $("*").toArray()) {
      let node: typeof start | null = start;
      let own = 0;
      while (node) {
        own++;
        node = node.parent;
      }
      depth = Math.max(depth, own);
    }
    return { depth, truncated };
  };

  it("has the limits that the specification documents", () => {
    const spec = readFileSync(
      join(TESTS, "..", "..", "..", "docs", "spec", "agent-readiness-spec-v1.0.md"),
      "utf-8",
    );
    const [depth, nodes, attributes] = [MAX_DOM_DEPTH, MAX_DOM_NODES, MAX_DOM_ATTRIBUTES].map((n) =>
      n.toLocaleString("en-US"),
    );
    expect(spec).toContain(
      `up to ${depth} nested nodes, ${nodes} elements and comments, and ${attributes} attributes`,
    );
  });

  it("keeps a document at the depth limit and cuts one level more", () => {
    // Levels above the <div>s: document, html, body.
    const atLimit = MAX_DOM_DEPTH - 2;
    expect(depthOf("<div>".repeat(atLimit))).toEqual({
      depth: MAX_DOM_DEPTH + 1,
      truncated: false,
    });
    expect(depthOf("<div>".repeat(atLimit + 1))).toEqual({
      depth: MAX_DOM_DEPTH + 1,
      truncated: true,
    });
  });

  it("keeps the content after a part that is too deep", () => {
    const deep = "<div>".repeat(5_000) + "lost" + "</div>".repeat(5_000);
    const { $, truncated } = loadHtml(`${deep}<p>kept</p>`);
    expect(truncated).toBe(true);
    expect($("body").text()).toBe("kept");
  });

  it("cuts at the node limit and keeps what came before it", () => {
    // html, head, body
    const atLimit = MAX_DOM_NODES - 3;
    expect(loadHtml("<i></i>".repeat(atLimit)).truncated).toBe(false);
    const over = loadHtml(`<h1>first</h1>${"<i></i>".repeat(atLimit)}<h2>last</h2>`);
    expect(over.truncated).toBe(true);
    expect(over.$("h1").text()).toBe("first");
    expect(over.$("h2").length).toBe(0);
    expect(over.$("*").length).toBe(MAX_DOM_NODES);
  });

  it("bounds the elements that open formatting elements multiply", () => {
    const formatting = Array.from({ length: 2_000 }, (_, i) => `<b a=${i}>`).join("");
    const { $, truncated } = loadHtml(formatting + "<p>x".repeat(2_000));
    expect(truncated).toBe(true);
    expect($("*").length).toBeLessThanOrEqual(MAX_DOM_NODES);
  });

  it("bounds the attributes that copied elements multiply", () => {
    const names = Array.from({ length: 50_000 }, (_, i) => `a${i}`).join(" ");
    const { $, truncated } = loadHtml(`<p><b ${names}>${"<p>x".repeat(1_000)}`);
    expect(truncated).toBe(true);
    expect($("b").length).toBeLessThanOrEqual(MAX_DOM_ATTRIBUTES / 50_000);
  });

  it("shares one budget between a page and its fragments", () => {
    const { budget } = loadHtml("<i></i>".repeat(MAX_DOM_NODES - 10));
    expect(loadHtml("<i></i>".repeat(100), { fragment: true, budget }).truncated).toBe(true);
    expect(loadHtml("<i></i>".repeat(100), { fragment: true }).truncated).toBe(false);
  });

  it("bounds the text that nested matches repeat", () => {
    const text = "word ".repeat(20_000);
    const { $ } = loadHtml("<main>".repeat(500) + text);
    expect($("main").length).toBe(500);
    expect($("main").text().length).toBe(4_000_000);
    expect($("main").first().text()).toBe(text);
  });

  it("keeps the whole text of matches that are not nested", () => {
    const { $ } = loadHtml(`<p>${"a".repeat(3_000_000)}</p><p>${"b".repeat(3_000_000)}</p>`);
    expect($("p").text().length).toBe(6_000_000);
  });

  it.each([
    "<head>",
    "<table>",
    "<template>",
    "<select>",
    "<svg>",
  ])("returns a readable tree when the limit falls inside %s", (open) => {
    const { $, truncated } = loadHtml(open + "<!---->".repeat(MAX_DOM_NODES + 1));
    expect(truncated).toBe(true);
    expect($("*").length).toBeGreaterThan(0);
    expect(typeof $("html").html()).toBe("string");
  });

  it("is the only place that parses HTML", () => {
    const parsers = /from "(?:parse5|parse5-htmlparser2-tree-adapter|htmlparser2|cheerio)"/;
    const users = readdirSync(SRC, { recursive: true, encoding: "utf-8" })
      .filter(
        (file) => file.endsWith(".ts") && parsers.test(readFileSync(join(SRC, file), "utf-8")),
      )
      .map((file) => file.replaceAll("\\", "/"));
    expect(users).toEqual(["shared/dom.ts"]);
  });
});

describe("a search of the whole document", () => {
  const { $ } = loadHtml(
    `<title>t</title><link href=a as=image><link href=b><main><a href=1 class=x>1</a><p><a>2</a></p>
    <template><a href=3>3</a></template><svg><a href=4></a><linearGradient id=g></linearGradient></svg>
    <h2>h</h2><h1>h</h1><form id=f><button>b</button></form></main><astro-island></astro-island>`,
  );
  const SELECTORS = [
    "*",
    "a",
    "a[href]",
    "a.x",
    "a:not([href])",
    "h1, h2",
    "form button",
    "form > button",
    "a.x<main",
    "#g",
    "[href]",
    "link[href]:not([as=image i])",
    "astro-island",
    "table",
  ];

  it.each(SELECTORS)("gives the same elements as a walk through the tree: %s", (selector) => {
    const walk = $("*").filter(selector).toArray();
    expect($(selector).toArray()).toEqual(walk);
    if (selector !== "table") expect(walk.length).toBeGreaterThan(0);
  });

  it("does not give an element that was removed", () => {
    const page = loadHtml("<main><a>1</a><b><a>2</a></b></main>");
    expect(page.$("a").length).toBe(2);
    page.$("b").remove();
    expect(page.$("a").text()).toBe("1");
    expect(page.$("*").length).toBe(5);
  });
});
