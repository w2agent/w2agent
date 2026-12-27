import type { FetchedPage } from "../audit/types.js";
import { type ParsedPage, parseHTML, parseOnce } from "./html-parser.js";

const MAX_PAGE_LINKS = 1_000;

const readers: ((page: FetchedPage, parsed: ParsedPage) => unknown)[] = [];

/**
 * A small value read from a page's DOM and kept in place of the DOM. `extract` must not return
 * nodes or selections. Pass `parsed` to read it while the DOM is there. `readUnknown` can read
 * other facts together with one that is not known yet.
 */
export function keptFact<T>(
  extract: (page: FetchedPage, parsed: ParsedPage) => T,
  readUnknown?: (page: FetchedPage) => void,
): (page: FetchedPage, parsed?: ParsedPage) => T {
  const known = new WeakMap<FetchedPage, { url: string; html: string; value: T }>();
  const read = (page: FetchedPage, parsed: ParsedPage): T => {
    const value = extract(page, parsed);
    known.set(page, { url: page.url, html: page.html, value });
    return value;
  };
  const kept = (page: FetchedPage) => {
    const hit = known.get(page);
    return hit && hit.url === page.url && hit.html === page.html ? hit : undefined;
  };
  return (page, parsed) => {
    if (parsed) return read(page, parsed);
    if (!kept(page)) readUnknown?.(page);
    const hit = kept(page);
    return hit ? hit.value : read(page, parseOnce(page));
  };
}

/**
 * The links of a page that `matches` accepts, one for each path. A page can hold 100,000 links, and
 * more than these tell a check nothing new. Like the checks, this resolves a link against the origin
 * of the site and not against the path of the page.
 */
export function linksLike(matches: (url: URL) => boolean): (page: FetchedPage) => string[] {
  return pageFact((page, { links }) => {
    const found = new Map<string, string>();
    const base = URL.canParse(page.url) ? new URL(page.url).origin : undefined;
    for (const href of new Set(links.map((link) => link.href))) {
      if (found.size >= MAX_PAGE_LINKS) break;
      try {
        const url = new URL(href, base);
        const key = url.origin + url.pathname;
        if (!found.has(key) && matches(url)) found.set(key, href);
      } catch {
        // not a URL
      }
    }
    return [...found.values()];
  });
}

/** A kept value that `readPageFacts` reads from every page. */
export function pageFact<T>(
  extract: (page: FetchedPage, parsed: ParsedPage) => T,
): (page: FetchedPage) => T {
  const fact = keptFact(extract, (page) => readPageFacts([page], parseOnce));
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
