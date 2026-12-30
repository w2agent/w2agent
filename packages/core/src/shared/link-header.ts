export interface HeaderLink {
  href: string;
  /** Lower case. */
  rel: string[];
  type?: string;
}

const MAX_HEADER_CHARS = 65_536;
const MAX_LINKS = 500;

const isSpace = (char: string | undefined) =>
  char === " " || char === "\t" || char === "\r" || char === "\n";

/**
 * A `Link` header (RFC 8288). It never throws: a broken entry is skipped. A link with an `anchor`
 * is about another resource and is left out.
 */
export function parseLinkHeader(value: string): HeaderLink[] {
  const input = value.slice(0, MAX_HEADER_CHARS);
  const links: HeaderLink[] = [];
  let i = 0;
  // After one quote without an end, no later quote has one. A new search for each is quadratic.
  let unclosedQuote = false;

  const skipSpace = () => {
    while (isSpace(input[i])) i++;
  };

  /** The text of the quoted string at `i`, or undefined when it has no end. */
  const quoted = (): string | undefined => {
    if (!unclosedQuote) {
      let text = "";
      for (let j = i + 1; j < input.length; j++) {
        if (input[j] === '"') {
          i = j + 1;
          return text;
        }
        if (input[j] === "\\") j++;
        text += input[j] ?? "";
      }
      unclosedQuote = true;
    }
    i++;
    return undefined;
  };

  const skipEntry = () => {
    while (i < input.length && input[i] !== ",") {
      if (input[i] === '"') quoted();
      else i++;
    }
  };

  const until = (stop: string) => {
    const start = i;
    while (i < input.length && !stop.includes(input[i])) i++;
    return input.slice(start, i).trim();
  };

  while (i < input.length && links.length < MAX_LINKS) {
    skipSpace();
    if (input[i] === ",") {
      i++;
      continue;
    }
    if (input[i] !== "<") {
      skipEntry();
      continue;
    }

    let end = i + 1;
    while (end < input.length && input[end] !== ">" && input[end] !== "<") end++;
    if (end === input.length) break;
    // A URI holds no "<", so the earlier one had no end.
    if (input[end] === "<") {
      i = end;
      continue;
    }
    const href = input.slice(i + 1, end).trim();
    i = end + 1;

    let rel: string | undefined;
    let type: string | undefined;
    let anchored = false;
    let broken = false;
    for (;;) {
      skipSpace();
      if (i >= input.length || input[i] === ",") break;
      if (input[i] !== ";") {
        broken = true;
        break;
      }
      i++;
      skipSpace();
      const name = until("=;,").toLowerCase();
      let param = "";
      if (input[i] === "=") {
        i++;
        skipSpace();
        if (input[i] === '"') {
          const text = quoted();
          if (text === undefined) {
            broken = true;
            break;
          }
          param = text;
        } else {
          param = until(";,");
        }
      }
      if (name === "rel") rel ??= param;
      else if (name === "type") type ??= param;
      else if (name === "anchor") anchored = true;
    }

    if (broken) skipEntry();
    else if (!anchored) {
      links.push({
        href,
        rel: (rel ?? "").toLowerCase().split(/\s+/).filter(Boolean),
        ...(type === undefined ? {} : { type }),
      });
    }
  }
  return links;
}
