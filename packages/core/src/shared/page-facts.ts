import type { FetchedPage } from "../audit/types.js";
import { type ParsedPage, parseHTML, parsePage } from "./html-parser.js";

const MAX_PAGE_LINKS = 1_000;

const readers: ((page: FetchedPage, parsed: ParsedPage) => unknown)[] = [];

/**
 * A small value read from a page's DOM and kept in place of the DOM. `extract` must not return
 * nodes or selections. Pass `parsed` to read it while the DOM is there.
 */
export function keptFact<T>(
  extract: (page: FetchedPage, parsed: ParsedPage) => T,
): (page: FetchedPage, parsed?: ParsedPage) => T {
  const known = new WeakMap<FetchedPage, { html: string; value: T }>();
  const read = (page: FetchedPage, parsed: ParsedPage): T => {
    const value = extract(page, parsed);
    known.set(page, { html: page.html, value });
    return value;
  };
  return (page, parsed) => {
    if (parsed) return read(page, parsed);
    const hit = known.get(page);
    return hit && hit.html === page.html ? hit.value : read(page, parsePage(page));
  };
}

/**
 * The different links of a page that can match `pattern` once they are resolved. A URL parser drops
 * tabs and line breaks. A page can hold 100,000 links, and more than these tell a check nothing new.
 */
export function linksLike(pattern: RegExp): (page: FetchedPage) => string[] {
  return pageFact((_page, { links }) => {
    const found = new Set<string>();
    for (const { href } of links) {
      if (found.size >= MAX_PAGE_LINKS) break;
      if (pattern.test(href.replace(/[\t\n\r]/g, ""))) found.add(href);
    }
    return [...found];
  });
}

/** A kept value that `readPageFacts` reads from every page. */
export function pageFact<T>(
  extract: (page: FetchedPage, parsed: ParsedPage) => T,
): (page: FetchedPage) => T {
  const fact = keptFact(extract);
  readers.push(fact);
  return fact;
}

/**
 * Reads every fact of every page with one parse per page. `generate` reads up to 100 pages and
 * passes `parseHTML`, so no DOM is kept: one can need tens of megabytes. An audit passes
 * `parsePage`, because its checks use the result again.
 */
export function readPageFacts(
  pages: FetchedPage[],
  parse: (page: FetchedPage) => ParsedPage = (page) => parseHTML(page.html ?? ""),
): void {
  for (const page of pages) {
    const parsed = parse(page);
    for (const read of readers) read(page, parsed);
  }
}
