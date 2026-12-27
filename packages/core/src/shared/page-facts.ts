import type { FetchedPage } from "../audit/types.js";
import { type ParsedPage, parseHTML, parsePage } from "./html-parser.js";

const readers: ((page: FetchedPage, parsed: ParsedPage) => unknown)[] = [];

/**
 * A small value read from a page's DOM and kept in place of the DOM. `extract` must not return
 * nodes or selections.
 */
export function pageFact<T>(
  extract: (page: FetchedPage, parsed: ParsedPage) => T,
): (page: FetchedPage) => T {
  const known = new WeakMap<FetchedPage, { html: string; value: T }>();
  const read = (page: FetchedPage, parsed: ParsedPage): T => {
    const value = extract(page, parsed);
    known.set(page, { html: page.html, value });
    return value;
  };
  readers.push(read);
  return (page) => {
    const hit = known.get(page);
    return hit && hit.html === page.html ? hit.value : read(page, parsePage(page));
  };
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
