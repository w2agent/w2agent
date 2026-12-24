export const URL_PLACEHOLDER = "<url>";

/** The CLI's reading of a site URL argument: anything without an http(s):// prefix gets https://. */
export function normalizeSiteUrl(url: string): string {
  return url.startsWith("http://") || url.startsWith("https://") ? url : `https://${url}`;
}

const AT = "(?:@|%(?:25)*40)";
const HAS_AT = new RegExp(AT, "i");
export const MAY_HOLD_USERINFO = new RegExp(`${AT}|\\\\`, "i");
const OUR_PACKAGE =
  /^(?:w2agent|@w2agent\/[a-z0-9-]+)(?:@(?:latest|next|\d+\.\d+\.\d+(?:-[\w.]+)?))?$/;

function parse(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** What an argument is: a value of an option that never takes a URL is a "path" or "text". */
export type ArgKind = "url" | "path" | "text";

/**
 * An argument as it may be printed: as typed, or `<url>` as a whole.
 *
 * This does not try to find the credentials. `https://john.doe:12/rest@host` parses as a clean URL
 * with the password in its path, so any "@" (also encoded) or backslash hides the value, and so does
 * a URL with a ":" that does not parse. A filesystem path is hidden only with an "@" and
 * a ":", or when it is another option taken as the path.
 */
export function printableArg(value: string, kind: ArgKind = "url"): string {
  if (OUR_PACKAGE.test(value)) return value;
  if (kind === "path") return HAS_AT.test(value) && /^-|:/.test(value) ? URL_PLACEHOLDER : value;
  if (MAY_HOLD_USERINFO.test(value)) return URL_PLACEHOLDER;
  if (!value.includes(":") || (kind === "text" && !value.includes("//"))) return value;
  const url = parse(normalizeSiteUrl(value));
  return url && !url.username && !url.password ? value : URL_PLACEHOLDER;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * For a hidden argument, the texts that a message, a report or a parser could print from it.
 * The whole value comes first; the parts are for messages that show only a piece of the URL.
 */
export function hiddenSpellings(value: string, kind: ArgKind = "url"): string[] {
  if (printableArg(value, kind) === value) return [];
  // URL parsers drop tabs and line breaks anywhere, and spaces at the ends.
  const forms = [value, value.trim(), value.replace(/[\t\r\n]/g, "").trim()];
  const whole = forms.map(normalizeSiteUrl);
  const parts: string[] = [];
  for (const text of forms) {
    for (const url of [parse(text), parse(normalizeSiteUrl(text))]) {
      if (!url) continue;
      const path = `${url.pathname}${url.search}`;
      whole.push(url.href, `${url.protocol}//${url.host}${path}`);
      parts.push(url.username, url.password, path, url.pathname);
      // Without userinfo the host may be the username. "https" comes from a doubled scheme.
      if (HAS_AT.test(text) && !url.username && !url.password && url.hostname !== "https") {
        parts.push(url.host, url.hostname);
      }
    }
    // Everything before the last "@" may be userinfo.
    const before = text.match(new RegExp(`^([\\s\\S]*)${AT}`, "i"))?.[1];
    const userinfo = before?.replace(/^\s*(?:[a-z][a-z0-9+.-]*:)?[\\/]+/i, "") ?? "";
    const colon = userinfo.indexOf(":");
    if (colon !== -1) {
      parts.push(userinfo, userinfo.slice(colon + 1));
      parts.push(...userinfo.slice(colon + 1).split(/[\\/?#@]/));
    } else if (!/[\\/?#]/.test(userinfo)) {
      parts.push(userinfo);
    }
  }
  // Shorter parts would also match ordinary words in a message.
  const long = parts.flatMap((part) => [part, decoded(part)]).filter((part) => part.length >= 5);
  return [...new Set([...forms, ...whole, ...long])].filter((text) => text !== "");
}
