import type { FetchedPage } from "../audit/types.js";
import {
  collectText,
  type ParsedPage,
  parseHTML,
  type TextWalkNode,
} from "../shared/html-parser.js";
import { jsonLength, withoutControls } from "./field-text.js";
import type { GenerateContext } from "./types.js";

export interface FaqEntry {
  question: string;
  answer: string;
}

/** Nested elements each repeat the text inside them: this bounds the total for one page. */
const MAX_PAGE_TEXT = 4_000_000;
/** JSON bytes of all entries of a site. Three files hold them. */
const MAX_SITE_TEXT = 5_000_000;

interface FaqPageSchema {
  "@context": "https://schema.org";
  "@type": "FAQPage";
  mainEntity: {
    "@type": "Question";
    name: string;
    acceptedAnswer: { "@type": "Answer"; text: string };
  }[];
}

export type FaqEntries = ReadonlyMap<FetchedPage, FaqEntry[]>;

/** Collects the question/answer entries of a site while another reader has each page parsed. */
export function faqReader(): {
  add(page: FetchedPage, parsed: ParsedPage): void;
  entries: FaqEntries;
} {
  const entries = new Map<FetchedPage, FaqEntry[]>();
  let siteTextLeft = MAX_SITE_TEXT;
  return {
    entries,
    add(page, parsed) {
      if (page.status !== 200 || !page.html || siteTextLeft < 0) return;
      const kept: FaqEntry[] = [];
      for (const entry of deduplicateByQuestion(
        filterLowQualityEntries(extractFaqEntries(parsed)),
      )) {
        if (entry.question.length + entry.answer.length > siteTextLeft) {
          siteTextLeft = -1;
          break;
        }
        const question = withoutControls(entry.question);
        const answer = withoutControls(entry.answer);
        siteTextLeft -= jsonLength(question) + jsonLength(answer);
        if (siteTextLeft < 0) break;
        kept.push({ question, answer });
      }
      if (kept.length > 0) entries.set(page, kept);
    },
  };
}

function siteFaqEntries(ctx: GenerateContext): FaqEntries {
  if (ctx.faqEntries) return ctx.faqEntries;
  const reader = faqReader();
  for (const page of ctx.rawPages) {
    if (page.status === 200 && page.html) reader.add(page, parseHTML(page.html));
  }
  return reader.entries;
}

export function generateFaq(ctx: GenerateContext): FaqPageSchema | null {
  const entries = siteFaqEntries(ctx);
  const allEntries = ctx.rawPages.flatMap((page) => entries.get(page) ?? []);

  const deduped = deduplicateByQuestion(allEntries);

  if (deduped.length === 0) return null;

  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqMainEntity(deduped),
  };
}

export function faqMainEntity(entries: FaqEntry[]): FaqPageSchema["mainEntity"] {
  return entries.map((e) => ({
    "@type": "Question",
    name: e.question,
    acceptedAnswer: {
      "@type": "Answer",
      text: e.answer,
    },
  }));
}

/** The question/answer entries of each page. */
export function pageFaqEntries(ctx: GenerateContext): (page: FetchedPage) => FaqEntry[] {
  const entries = siteFaqEntries(ctx);
  return (page) => entries.get(page) ?? [];
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractFaqEntries(parsed: ReturnType<typeof parseHTML>): FaqEntry[] {
  // Strategy 1: Existing FAQPage JSON-LD (needs no FAQ wording on the page)
  const fromJsonLd = extractFromJsonLd(parsed.jsonLd);
  if (fromJsonLd.length > 0) return fromJsonLd;

  if (!parsed.hasFaqContent) return [];

  const $ = parsed.$;

  // Strategy 2: <details>/<summary> elements
  const fromDetails: FaqEntry[] = [];
  let textLeft = MAX_PAGE_TEXT;
  $("details").each((_, el) => {
    textLeft -= $(el).text().length;
    if (textLeft < 0) return false;
    let summary: TextWalkNode | undefined;
    const answer = collectText(
      el,
      (node) => !summary && node.name === "summary",
      (node) => {
        summary = node;
      },
    );
    const question = collapse(collectText(summary, () => false));
    if (question && answer.trim()) {
      fromDetails.push({ question, answer: collapse(answer) });
    }
  });
  if (fromDetails.length > 0) return fromDetails;

  // Strategy 3: <dt>/<dd> elements whose term is a question
  const fromDl: FaqEntry[] = [];
  textLeft = MAX_PAGE_TEXT;
  $("dt").each((_, el) => {
    textLeft -= $(el).text().length + $(el).next("dd").text().length;
    if (textLeft < 0) return false;
    const question = collapse($(el).text());
    if (!question.endsWith("?")) return;
    const answer = collapse($(el).next("dd").text());
    if (question && answer) {
      fromDl.push({ question, answer });
    }
  });
  if (fromDl.length > 0) return fromDl;

  // Strategy 4: Headings ending with "?" (one is an article title, not an FAQ)
  const fromHeadings: FaqEntry[] = [];
  textLeft = MAX_PAGE_TEXT;
  $("h1, h2, h3, h4, h5, h6").each((_, el) => {
    textLeft -= $(el).text().length;
    if (textLeft < 0) return false;
    const text = collapse($(el).text());
    if (!text.endsWith("?")) return;

    const paragraphs: string[] = [];
    let next = $(el).next();
    while (next.length > 0 && !next.is("h1, h2, h3, h4, h5, h6")) {
      if (next.is("p")) {
        textLeft -= next.text().length;
        if (textLeft < 0) return false;
        const pText = collapse(next.text());
        if (pText) paragraphs.push(pText);
      }
      next = next.next();
    }

    if (paragraphs.length > 0) {
      fromHeadings.push({ question: text, answer: paragraphs.join(" ") });
    }
  });
  if (fromHeadings.length >= 2) return fromHeadings;

  return [];
}

function hasType(node: Record<string, unknown>, type: string): boolean {
  const t = node["@type"];
  return t === type || (Array.isArray(t) && t.includes(type));
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const MAX_JSONLD_DEPTH = 32;
const MAX_JSONLD_NODES = 10000;

function collectFaqPages(root: unknown, out: Record<string, unknown>[]): void {
  const stack: { node: unknown; depth: number }[] = [{ node: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop() as { node: unknown; depth: number };
    if (depth > MAX_JSONLD_DEPTH || ++visited > MAX_JSONLD_NODES) continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push({ node: node[i], depth: depth + 1 });
      continue;
    }
    if (!isRecord(node)) continue;
    if (hasType(node, "FAQPage")) out.push(node);
    if (node["@graph"] !== undefined) stack.push({ node: node["@graph"], depth: depth + 1 });
  }
}

function firstAnswerText(accepted: unknown): string {
  for (const a of asList(accepted)) {
    if (isRecord(a) && typeof a.text === "string" && a.text.trim()) return a.text;
  }
  return "";
}

function extractFromJsonLd(jsonLdItems: unknown[]): FaqEntry[] {
  const entries: FaqEntry[] = [];
  const pages: Record<string, unknown>[] = [];
  collectFaqPages(jsonLdItems, pages);

  for (const page of pages) {
    if (page.mainEntity === undefined) continue;
    for (const entity of asList(page.mainEntity)) {
      if (!isRecord(entity) || !hasType(entity, "Question")) continue;
      if (typeof entity.name !== "string") continue;
      const question = entity.name;
      const answer = firstAnswerText(entity.acceptedAnswer);
      if (question && answer) {
        entries.push({ question, answer });
      }
    }
  }

  return entries;
}

function filterLowQualityEntries(entries: FaqEntry[]): FaqEntry[] {
  return entries.filter((e) => e.question.length > 10 && e.answer.length > 20);
}

function deduplicateByQuestion(entries: FaqEntry[]): FaqEntry[] {
  const seen = new Set<string>();
  const result: FaqEntry[] = [];

  for (const entry of entries) {
    const key = entry.question.toLowerCase().trim();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(entry);
  }

  return result;
}
