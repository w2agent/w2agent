import { type HtmlQuery, loadHtml, type ParseBudget } from "./dom.js";

export interface ParsedPage {
  $: HtmlQuery;
  title: string;
  metaDescription: string;
  h1: string[];
  headings: { level: number; text: string }[];
  jsonLd: unknown[];
  ogTags: Record<string, string>;
  links: { href: string; text: string; rel?: string }[];
  text: string;
  wordCount: number;
  noscriptWordCount: number;
  htmlLength: number;
  textLength: number;
  semanticElements: string[];
  hasFaqContent: boolean;
  lists: number;
  tables: number;
  images: { src: string; alt: string }[];
  canonical?: string;
  charset?: string;
  viewport?: string;
  alternateLinks: { type: string; href: string }[];
  /** True when the page is over a parse limit and only a part of it was read. */
  truncated: boolean;
}

const JS_SCRIPT_TYPE =
  /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|module|text\/(?:rocketscript|partytown))$/i;
const NEXT_FLIGHT_PAYLOAD = /^\s*self\.__next_f\.push\(/;

const NON_RENDERED_TAGS = new Set(["script", "style", "noscript", "template"]);

export interface TextWalkNode {
  type: string;
  name?: string;
  data?: string;
  children?: TextWalkNode[];
}

export function collectText(
  root: unknown,
  skip: (node: TextWalkNode) => boolean,
  onSkip?: (n: TextWalkNode) => void,
  separator = "",
) {
  const parts: string[] = [];
  const stack: TextWalkNode[] = root ? [root as TextWalkNode] : [];
  while (stack.length > 0) {
    const node = stack.pop() as TextWalkNode;
    if (node.type === "text") {
      parts.push(node.data ?? "");
    } else if (skip(node)) {
      onSkip?.(node);
    } else if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
    }
  }
  return parts.join(separator);
}

const isNonRendered = (node: TextWalkNode) => !!node.name && NON_RENDERED_TAGS.has(node.name);

function visibleText(
  root: unknown,
  budget: ParseBudget,
): { text: string; noscriptText: string; truncated: boolean } {
  const noscriptParts: string[] = [];
  let truncated = false;
  const text = collectText(root, isNonRendered, (node) => {
    if (node.name !== "noscript") return;
    // The parser keeps noscript content as raw text: re-parse it as a fragment so entities
    // decode and template/script/style are skipped like in the main walk
    const raw = collectText(node, () => false);
    const fragment = loadHtml(raw, { fragment: true, budget });
    truncated ||= fragment.truncated;
    noscriptParts.push(collectText(fragment.$.root().get(0), isNonRendered, undefined, " "));
  });
  return { text, noscriptText: noscriptParts.join(" "), truncated };
}

/** `String(value)` for JSON from a page, where `{"toString": 1}` or deep nesting makes it throw. */
export function jsonText(value: unknown): string {
  try {
    return String(value ?? "");
  } catch {
    return "";
  }
}

export function isCodeScript(type: string | undefined, content: string): boolean {
  const t = type
    ?.split(";")[0]
    .trim()
    .replace(/^[0-9a-f]{8,}-/i, "");
  if (t && !JS_SCRIPT_TYPE.test(t)) return false;
  return !NEXT_FLIGHT_PAYLOAD.test(content);
}

/** Source of a script element. Inside `<svg>`, scripts nest and hold elements, which are no source. */
export function scriptText(node: unknown): string {
  const { children = [] } = node as TextWalkNode;
  return children.map((child) => (child.type === "text" ? (child.data ?? "") : "")).join("");
}

function jsonLdSources($: HtmlQuery): string[] {
  return $('script[type="application/ld+json"]').toArray().map(scriptText);
}

/** Values in all JSON-LD of a page. Two bytes of source can become an object of 50 bytes. */
export const MAX_JSON_LD_VALUES = 400_000;

/** About the number of values in JSON text. It stops when there are more than `max`. */
function countJsonValues(source: string, max: number): number {
  let count = 0;
  for (let i = 0; i < source.length && count <= max; i++) {
    const code = source.charCodeAt(i);
    if (code === 44 || code === 91 || code === 123) count++; // , [ {
  }
  return count;
}

function parseJsonLd(sources: string[]): { values: unknown[]; truncated: boolean } {
  const values: unknown[] = [];
  let truncated = false;
  let left = MAX_JSON_LD_VALUES;
  for (const source of sources) {
    const size = countJsonValues(source, left);
    if (size > left) {
      truncated = true;
      continue;
    }
    left -= size;
    try {
      const value: unknown = JSON.parse(source);
      if (value !== null) values.push(value);
    } catch {}
  }
  return { values, truncated };
}

export function parseHTML(html: string): ParsedPage {
  const { $, budget, truncated } = loadHtml(html);

  const title = $("title").first().text().trim();
  const metaDescription = $('meta[name="description"]').attr("content") || "";

  const h1 = $("h1")
    .map((_, el) => $(el).text().trim())
    .get();

  const headings: { level: number; text: string }[] = [];
  $("h1, h2, h3, h4, h5, h6").each((_, el) => {
    const tag = (el as unknown as { tagName: string }).tagName;
    headings.push({
      level: parseInt(tag[1], 10),
      text: $(el).text().trim(),
    });
  });

  const jsonLd = parseJsonLd(jsonLdSources($));

  const ogTags: Record<string, string> = {};
  $('meta[property^="og:"], meta[property^="article:"]').each((_, el) => {
    const prop = $(el).attr("property") || "";
    ogTags[prop] = $(el).attr("content") || "";
  });

  const links: { href: string; text: string; rel?: string }[] = [];
  $("a[href]").each((_, el) => {
    links.push({
      href: $(el).attr("href") || "",
      text: $(el).text().trim(),
      rel: $(el).attr("rel") || undefined,
    });
  });

  const visible = visibleText($("body").get(0), budget);
  const text = visible.text.replace(/\s+/g, " ").trim();
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const noscriptWordCount = visible.noscriptText.split(/\s+/).filter(Boolean).length;

  const semanticElements: string[] = [];
  for (const tag of ["article", "section", "nav", "main", "aside", "header", "footer", "figure"]) {
    if ($(tag).length > 0) semanticElements.push(tag);
  }

  const faqIndicators = [
    $('[itemtype*="FAQPage"]').length > 0,
    $("details").length >= 2,
    $("dt").length >= 2,
    text.toLowerCase().includes("frequently asked"),
    (text.match(/\?\s/g) || []).length >= 3,
  ];
  const hasFaqContent = faqIndicators.filter(Boolean).length >= 1;

  const lists = $("ul, ol").length;
  const tables = $("table").length;

  const images = $("img")
    .map((_, el) => ({
      src: $(el).attr("src") || "",
      alt: $(el).attr("alt") || "",
    }))
    .get();

  const canonical = $('link[rel="canonical"]').attr("href");
  const charset =
    $("meta[charset]").attr("charset") ||
    ($('meta[http-equiv="Content-Type"]').attr("content")?.includes("utf-8") ? "utf-8" : undefined);
  const viewport = $('meta[name="viewport"]').attr("content");

  const alternateLinks: { type: string; href: string }[] = [];
  $('link[rel="alternate"]').each((_, el) => {
    const type = $(el).attr("type") || "";
    const href = $(el).attr("href") || "";
    if (type && href) alternateLinks.push({ type, href });
  });

  return {
    $,
    title,
    metaDescription,
    h1,
    headings,
    jsonLd: jsonLd.values,
    ogTags,
    links,
    text,
    wordCount,
    noscriptWordCount,
    htmlLength: html.length,
    textLength: text.length,
    semanticElements,
    hasFaqContent,
    lists,
    tables,
    images,
    canonical,
    charset,
    viewport,
    alternateLinks,
    truncated: truncated || visible.truncated || jsonLd.truncated,
  };
}

const parsedPages = new WeakMap<{ html: string }, { html: string; parsed: ParsedPage }>();
const pagesWithoutDom = new WeakSet<{ html: string }>();
let lastJsonLd: { sources: string[]; values: unknown[] } | undefined;
let lastParsed: { page: { html: string }; html: string; parsed: ParsedPage } | undefined;

/**
 * HTML of one audit whose DOM stays in memory. A DOM can be 25 times larger than its HTML. Our own
 * checks do not need it after `readPageFacts`.
 */
export const MAX_KEPT_DOM_HTML = 4_000_000;

/**
 * Limits the memory of an audit. Pages after the first `MAX_KEPT_DOM_HTML` characters keep
 * everything `parsePage` reads except `$`, long lists and JSON-LD with many values, which are
 * parsed again when a check asks for them.
 */
export function limitKeptDoms(pages: { html: string }[]): void {
  let total = 0;
  for (const page of pages) {
    total += (page.html ?? "").length;
    if (total > MAX_KEPT_DOM_HTML && !pagesWithoutDom.has(page)) {
      pagesWithoutDom.add(page);
      parsedPages.delete(page); // an earlier audit can have parsed it with its DOM
    }
  }
}

/** Every value and entry is an object of its own, so many of them need far more memory than HTML. */
const MAX_KEPT_JSON_LD_VALUES = 5_000;
const MAX_KEPT_ENTRIES = 2_000;
const LISTS = ["h1", "headings", "links", "images", "alternateLinks", "ogTags"] as const;

/** The result of an earlier `parsePage`, or a new one that is not kept. */
export function parseOnce(page: { html: string }): ParsedPage {
  const html = page.html ?? "";
  const cached = parsedPages.get(page);
  return cached?.html === html ? cached.parsed : parseHTML(html);
}

/** `parseHTML` once per page object. The result is shared: callers must not change `$`. */
export function parsePage(page: { html: string }): ParsedPage {
  const html = page.html ?? "";
  const cached = parsedPages.get(page);
  if (cached?.html === html) return cached.parsed;
  let parsed = parseHTML(html);
  if (pagesWithoutDom.has(page)) {
    lastParsed = { page, html, parsed };
    const sources = jsonLdSources(parsed.$);
    parsed = { ...parsed };
    const readAgain = (key: "$" | (typeof LISTS)[number]) =>
      Object.defineProperty(parsed, key, {
        enumerable: true,
        get() {
          // A check reads one page after the other, so the last page is enough.
          if (lastParsed?.page !== page || lastParsed.html !== html) {
            lastParsed = { page, html, parsed: parseHTML(html) };
          }
          return lastParsed.parsed[key];
        },
      });
    readAgain("$");
    for (const key of LISTS) {
      if (Object.keys(parsed[key]).length > MAX_KEPT_ENTRIES) readAgain(key);
    }
    const values = sources.reduce(
      (sum, source) => sum + countJsonValues(source, MAX_KEPT_JSON_LD_VALUES),
      0,
    );
    if (values > MAX_KEPT_JSON_LD_VALUES) {
      lastJsonLd = { sources, values: parsed.jsonLd };
      Object.defineProperty(parsed, "jsonLd", {
        enumerable: true,
        get() {
          if (lastJsonLd?.sources !== sources) {
            lastJsonLd = { sources, values: parseJsonLd(sources).values };
          }
          return lastJsonLd.values;
        },
      });
    }
  }
  parsedPages.set(page, { html, parsed });
  return parsed;
}
