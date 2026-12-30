import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allChecks } from "../src/audit/checks/index.js";
import { runAudit } from "../src/audit/engine.js";
import type { SiteMetadata } from "../src/audit/types.js";
import { parseSitemapWithMetadata } from "../src/crawl/discovery.js";
import { generateFaq } from "../src/generate/faq.js";
import { htmlToMarkdown } from "../src/generate/html-to-markdown.js";
import { probeOpenAPIPaths } from "../src/shared/openapi.js";
import "../src/adapters/index.js";
import "../src/site-types/index.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

// Vitest wraps every imported function, which makes a walk over many nodes slow on a busy CI
// runner. These tests compare growth, not seconds.
vi.setConfig({ testTimeout: 240_000 });

const URL = "https://example.com/";
const METADATA: SiteMetadata = {
  baseUrl: "https://example.com",
  robotsTxtStatus: 404,
  wellKnown: {},
};

const audit = (html: string) =>
  runAudit(
    URL,
    {
      prefetchedPages: [
        { url: URL, status: 200, html, headers: { "content-type": "text/html" }, responseTime: 1 },
      ],
      prefetchedMetadata: METADATA,
    },
    undefined,
    allChecks,
  );

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("", { status: 404 }));
});
afterEach(() => vi.restoreAllMocks());

const fill = (part: string) => (size: number) => part.repeat(Math.ceil(size / part.length));
const numbered = (part: (i: number) => string) => (size: number) => {
  let html = "";
  for (let i = 0; html.length < size; i++) html += part(i);
  return html;
};
const generator = (name: string) => `<meta name="generator" content="${name}">`;

const SHAPES: [string, (size: number) => string][] = [
  ["nested blocks", fill("<div>")],
  ["nested formatting", fill("<b>")],
  ["nested text", fill("<span>x")],
  ["nested headings", fill("<h1><div>")],
  ["nested links", fill("<a href=/x>x<object>")],
  ["nested lists", fill("<ul><li>x")],
  ["nested tables", fill("<table><td>")],
  ["nested templates", fill("<template>")],
  ["nested SVG", (n) => `<svg>${fill("<g>")(n)}`],
  ["nested forms", fill("<form action=/a><div><input name=a><template>")],
  [
    "nested forms around many inputs",
    (n) =>
      `${"<form action=/a><div></form>".repeat(20)}${numbered((i) => `<input name=n${i}>`)(n)}`,
  ],
  ["nested noscript content", (n) => `<body><noscript>${fill("<div>")(n)}</noscript>`],
  ["end tags that match nothing", (n) => fill("<div>")(n / 2) + fill("</p>")(n / 2)],
  [
    "formatting elements before many blocks",
    (n) => numbered((i) => `<b a=${i}>`)(n / 2) + fill("<p>x")(n / 2),
  ],
  ["one tag with many attributes", (n) => `<div ${numbered((i) => `a${i} `)(n)}>`],
  [
    "many labelled inputs",
    (n) => `<form>${numbered((i) => `<input id=i${i}><label for=i${i}>`)(n)}`,
  ],
  ["foster parenting", (n) => `<table>${fill("<i></i>")(n)}`],
  ["tags that never end", fill("<")],
  ["divs that never end", fill("<div")],
  ["anchors that never end", fill("<a ")],
  ["scripts that never end", fill("<script")],
  ["styles in a textarea", (n) => `<textarea>${fill("<style>")(n)}`],
  ["comments that never end", fill("<!--")],
  ["mount points", (n) => `<div ${fill("id='root' ")(n)}`],
  ["weekdays", (n) => `<p>${fill("mon ")(n)}`],
  ["digits", (n) => `<p>mon${fill("1")(n)}`],
  ["Nuxt bodies", (n) => `${generator("Nuxt 3.1")}<textarea>${fill("<body")(n)}`],
  ["Nuxt scripts", (n) => `${generator("Nuxt 3.1")}${fill("<script")(n)}`],
  ["Astro scripts", (n) => `${generator("Astro v4.1")}${fill("<script")(n)}`],
  ["WordPress tags", (n) => `${generator("WordPress 6.4")}${fill("<")(n)}`],
  [
    "Next.js scripts",
    (n) => `<script src="/_next/static/a.js"></script><textarea>${fill("<script id=")(n)}`,
  ],
];

describe("audit cost of a hostile page", () => {
  it.each(SHAPES)("%s: grows with the page size", async (_name, shape) => {
    await expectLinearCost(audit, shape, 40_000);
  });

  it.each([
    ["unclosed <url>", fill("<url>")],
    ["unclosed <loc>", (n: number) => `<url>${fill("<loc>")(n)}</url>`],
    ["spaces in <loc>", (n: number) => `<url><loc>a${" ".repeat(n)}b</loc></url>`],
    ["unclosed <lastmod>", (n: number) => `<url><loc>${URL}</loc>${fill("<lastmod>")(n)}</url>`],
  ])("sitemap with %s: grows with its size", async (_name, shape) => {
    await expectLinearCost((xml) => parseSitemapWithMetadata(xml, URL), shape, 20_000);
  });
});

describe("markdown cost of a hostile page", () => {
  it.each([
    ["many scripts", fill("<script>x</script>")],
    ["nested articles", fill(`<article>${"x".repeat(100)}`)],
    ["many labelled inputs", numbered((i) => `<form><input id=i${i}><label for=i${i}>x</label>`)],
    ["nested blocks", fill("<div>x")],
    ["nested lists", fill("<ul><li>x")],
  ])("%s: grows with the page size", async (_name, shape) => {
    await expectLinearCost((html) => htmlToMarkdown(html, URL), shape, 80_000);
  });
});

describe("forms that multiply their fields", () => {
  const inputs = numbered((i) => `<input name=n${i} id=x>`);
  // The parser ignores a <form> in an open form. This end tag closes the form but not the <div>.
  const nestedForms = "<form action=/a><div></form>".repeat(200);
  const outside = numbered((i) => `<input name=n${i} form=f>`);

  it.each([
    [
      "fields and labels that share an id",
      (n: number) => `<form action=/a>${inputs(n / 2)}${fill("<label for=x>lab</label>")(n / 2)}`,
    ],
    [
      "different radio values",
      (n: number) =>
        `<form action=/a>${numbered((i) => `<input type=radio name=a value=v${i}>`)(n)}`,
    ],
  ])("%s: grows with the page size", async (_name, shape) => {
    await expectLinearCost((html) => htmlToMarkdown(html, URL), shape, 100_000);
  });

  it.each([
    ["one long label", `<form action=/a>${inputs(100_000)}<label for=x>${"word ".repeat(50_000)}`],
    [
      "forms that share an id",
      `${"<form action=/a id=f><input name=a></form>".repeat(5_000)}${outside(200_000)}`,
    ],
    [
      "nested forms",
      `${nestedForms}<select name=s>${numbered((i) => `<option value=v${i}>`)(500_000)}`,
    ],
    [
      "long radio values in nested forms",
      `${nestedForms}${numbered((i) => `<input type=radio name=a value="${i}${"x".repeat(900)}">`)(100_000)}`,
    ],
    [
      "long values that join a checkbox group in nested forms",
      `${nestedForms}${numbered((i) => `<input type=checkbox name=a value="${i}${"x".repeat(900)}">`)(100_000)}`,
    ],
    [
      "long select options in nested forms",
      `${nestedForms}<select name=a>${`<option value="${"x".repeat(1_000)}">`.repeat(100)}`,
    ],
  ])("%s: a page over the limit gets no forms", (_name, html) => {
    expect(htmlToMarkdown(html, URL).forms).toBeUndefined();
  });

  describe.each([
    ["password input", "<input type=password name=p>"],
    ["required file input", "<input type=file name=f required>"],
  ])("a form with a %s past a limit is not offered", (_name, secret) => {
    const form = (filler: string) => `<form action=/login><input name=user id=x>${filler}`;

    it.each([
      ["form data", form(`${inputs(120_000)}${secret}</form><label for=x>${"w ".repeat(100_000)}`)],
      ["elements", form("<i></i>".repeat(100_000) + secret)],
      ["depth", form("<div>".repeat(600) + secret)],
      ["attributes", form("<i a b c d e f g h i j></i>".repeat(30_000) + secret)],
    ])("%s", (_limit, html) => {
      expect(htmlToMarkdown(html, URL).forms).toBeUndefined();
    });

    it("no limit: the same form is refused for that input alone", () => {
      const { forms } = htmlToMarkdown(form(secret), URL);
      expect(forms?.some((f) => !f.fields.some((field) => field.type === "file"))).not.toBe(true);
    });
  });

  it("keeps every label of a shared id and every radio value once", () => {
    const { forms } = htmlToMarkdown(
      `<form action=/a><input name=a id=x><input name=b id=x>
       <input type=radio name=c value=1><input type=radio name=c value=2>
       <input type=radio name=c value=1></form><label for=x>One</label><label for=x> two</label>`,
      URL,
    );
    expect(forms?.[0].fields).toMatchObject([
      { name: "a", label: "One two" },
      { name: "b", label: "One two" },
      { name: "c", options: ["1", "2"] },
    ]);
  });
});

describe("text that nested elements repeat", () => {
  it.each([
    ["tables", "<table><tr><td>x".repeat(100)],
    ["articles", "<article>".repeat(400)],
    ["lists", "<ul><li>x".repeat(200)],
  ])("%s: markdown stays within its limit", (_name, open) => {
    const { markdown } = htmlToMarkdown(open + "word ".repeat(40_000), URL);
    expect(markdown.length).toBeLessThanOrEqual(4_000_000);
    expect(markdown).toContain("word word");
  });

  it("one wide table row does not pad thousands of others", () => {
    const html = `<table><tr>${"<td>x".repeat(20_000)}${"<tr><td>y".repeat(20_000)}`;
    expect(htmlToMarkdown(html, URL).markdown.length).toBeLessThanOrEqual(4_000_000);
  });

  it("FAQ: grows with the page size", async () => {
    const faq = (html: string) =>
      generateFaq({
        pages: [],
        rawPages: [{ url: URL, status: 200, html, headers: {}, responseTime: 1 }],
        metadata: METADATA,
        baseUrl: URL,
      });
    const item = "<details><summary>What is this?</summary>An answer with some words.</details>";
    expect(faq(item + item)?.mainEntity[0]).toMatchObject({
      name: "What is this?",
      acceptedAnswer: { text: "An answer with some words." },
    });
    await expectLinearCost(faq, fill(item), 60_000);
  });
});

describe("audit of a page that used to throw", () => {
  const jsonLd = (json: string) => `<script type="application/ld+json">${json}</script>`;
  const deep = "[".repeat(20_000) + "]".repeat(20_000);

  it.each([
    ["JSON-LD null", jsonLd("null")],
    ["@context that is not text", jsonLd('{"@context":{"toString":1},"@type":"Product"}')],
    ["deep @context", jsonLd(`{"@context":${deep}}`)],
    ["deep price", jsonLd(`{"@type":"Product","name":"n","offers":{"price":${deep}}}`)],
    ["deep latitude", jsonLd(`{"@type":"Restaurant","name":"n","geo":{"latitude":${deep}}}`)],
    ["wide @graph", jsonLd(`{"@graph":[${"0,".repeat(300_000)}0]}`)],
    ["null in @graph", jsonLd('{"@graph":[null]}')],
    ["input id with a quote", `<form action=/a><input name=n id='a"]'></form>`],
    ["input id with a backslash", "<form action=/a><input name=n id='a\\'></form>"],
    ["lone low surrogates", "<p>\uDC00\uDC00"],
    ["nesting deeper than the call stack", "<h1><div>".repeat(20_000)],
  ])("%s", async (_name, html) => {
    const report = await audit(html);
    expect(report.pagesScanned).toBe(1);
    expect(() => htmlToMarkdown(html, URL)).not.toThrow();
  });
});

describe("html-limits-exceeded warning", () => {
  const warningIds = async (html: string) => (await audit(html)).warnings.map((w) => w.id);

  it("names the page that was read in part", async () => {
    const report = await audit("<div>".repeat(2_000));
    const warning = report.warnings.find((w) => w.id === "html-limits-exceeded");
    expect(warning?.details).toBe(URL);
  });

  it("covers noscript content", async () => {
    const html = `<body><noscript>${"<div>".repeat(2_000)}</noscript>`;
    expect(await warningIds(html)).toContain("html-limits-exceeded");
  });

  it("is absent for a normal page", async () => {
    expect(await warningIds("<div>".repeat(100))).not.toContain("html-limits-exceeded");
  });
});

describe("OpenAPI links on the homepage", () => {
  it("fetches a bounded number of them", async () => {
    const homepageHtml = numbered((i) => `<a href="/${i}/openapi">x</a>`)(200_000);
    const requested = new Set<string>();
    vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
      requested.add(String(input));
      return new Response("", { status: 404 });
    });
    await probeOpenAPIPaths(
      "https://example.com",
      { timeout: 1000, userAgent: "test" },
      { homepageHtml },
    );
    const links = [...requested].filter((url) => /\/\d+\/openapi$/.test(url));
    expect(links.length).toBe(50);
  });
});
