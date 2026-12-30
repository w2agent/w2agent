/**
 * Scans over raw HTML and XML in time linear in the input. The obvious regular expressions
 * (`/<script[\s\S]*?<\/script>/g`, `/<[^>]+>/g`) scan to the end again for each opening tag
 * that is never closed, so a page of `<` characters takes minutes.
 */

interface RangeOptions {
  /** The content starts after the ">" of the opening tag, so the tag must have one. */
  wholeTag?: boolean;
  /** `<script` must not match `<scripts`. */
  wholeName?: boolean;
  /** Match `<name>` only, as in a sitemap. */
  bare?: boolean;
}

interface ElementRange {
  start: number;
  contentStart: number;
  contentEnd: number;
  end: number;
}

/**
 * Raw `<name ...>...</name>` ranges, each up to the first closing tag. An element with no
 * closing tag is not reported.
 */
export function* elementRanges(
  source: string,
  names: string[],
  options: RangeOptions = {},
): Generator<ElementRange> {
  const nameEnd = options.bare ? ">" : options.wholeName ? "\\b" : "";
  const open = new RegExp(`<(${names.join("|")})${nameEnd}`, "gi");
  const unclosed = new Set<string>();
  for (let match = open.exec(source); match; match = open.exec(source)) {
    const name = match[1].toLowerCase();
    if (unclosed.has(name)) continue;
    let contentStart = open.lastIndex;
    if (options.wholeTag) contentStart = source.indexOf(">", contentStart) + 1;
    const close = new RegExp(`</${name}>`, "gi");
    close.lastIndex = contentStart;
    const closing = contentStart === 0 ? null : close.exec(source);
    if (!closing) {
      // No later opening tag of this name can have one either.
      unclosed.add(name);
      if (unclosed.size === names.length) return;
      continue;
    }
    const end = close.lastIndex;
    yield { start: match.index, contentStart, contentEnd: closing.index, end };
    open.lastIndex = end;
  }
}

/**
 * The name of the first element, after only whitespace, processing instructions (the XML
 * declaration) and comments. Undefined when something else comes first, such as a doctype.
 */
export function rootElementName(source: string): string | undefined {
  let i = 0;
  while (i < source.length) {
    if (/\s/.test(source[i])) {
      i++;
      continue;
    }
    const close = source.startsWith("<?", i)
      ? "?>"
      : source.startsWith("<!--", i)
        ? "-->"
        : undefined;
    if (!close) break;
    const end = source.indexOf(close, i + 2);
    if (end < 0) return undefined;
    i = end + close.length;
  }
  return /^<([\w:.-]+)[\s>/]/.exec(source.slice(i, i + 64))?.[1];
}

/** `source` without the elements that `elementRanges` reports. */
export function removeElements(source: string, names: string[], options?: RangeOptions): string {
  let kept = "";
  let position = 0;
  for (const { start, end } of elementRanges(source, names, options)) {
    kept += source.slice(position, start);
    position = end;
  }
  return kept + source.slice(position);
}

/** The same result as `source.replace(/<[^>]+>/g, replacement)`. */
export function replaceTags(source: string, replacement: string): string {
  let result = "";
  let position = 0;
  let from = 0;
  while (true) {
    const start = source.indexOf("<", from);
    const end = start === -1 ? -1 : source.indexOf(">", start + 1);
    if (end === -1) return result + source.slice(position);
    from = end + 1;
    if (end === start + 1) continue;
    result += source.slice(position, start) + replacement;
    position = from;
  }
}

interface OpenTag {
  /** From "<" up to, and without, the next ">". Runs to the end of the input when there is none. */
  source: string;
  /** Index after the ">", or the length of the input. */
  end: number;
}

/**
 * Raw `<name` tags. `name` is regular expression source. A tag that starts inside another one (`<div <div id=x>`) is part of it and
 * is not reported again.
 */
export function* openTags(source: string, name: string): Generator<OpenTag> {
  const open = new RegExp(`<${name}`, "gi");
  for (let match = open.exec(source); match; match = open.exec(source)) {
    const close = source.indexOf(">", open.lastIndex);
    const end = close === -1 ? source.length : close + 1;
    yield { source: source.slice(match.index, close === -1 ? end : close), end };
    open.lastIndex = end;
  }
}
