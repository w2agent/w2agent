export const CREDENTIALS_PLACEHOLDER = "<credentials>";
export const URL_PLACEHOLDER = "<url>";

/** The CLI's reading of a site URL argument: anything without an http(s):// prefix gets https://. */
export function normalizeSiteUrl(url: string): string {
  return url.startsWith("http://") || url.startsWith("https://") ? url : `https://${url}`;
}

// One or more schemes. URL parsers accept one slash, many, or backslashes after them.
const SCHEMES = /^(?:[a-z][a-z0-9+.-]*:(?=[\\/])[\\/]*|https?:)+/i;
// Userinfo anywhere in the text, for a URL inside another URL.
const NESTED_AUTHORITY = /:[\\/]+([^\\/?#]*)/g;
// Only our own names: `name@127.0.1` is also a URL with a username.
const PACKAGE_SPEC =
  /^(?:w2agent|@w2agent\/[\w.-]+)@(?:latest|next|[~^]?\d+\.\d+\.\d+(?:-[\w.]+)?)$/;

function parse(url: string): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/** Both readings of an argument: as the URL parser sees it, and as the CLI normalizes it. */
function readings(text: string): (URL | undefined)[] {
  const normalized = parse(normalizeSiteUrl(text));
  return SCHEMES.test(text) ? [parse(text), normalized] : [normalized];
}

/** `user:pass@` with its trailing "@", or "" when there is none. */
function userinfoOf(authority: string): string {
  const end = authority.lastIndexOf("@") + 1;
  return /[^@]/.test(authority.slice(0, end)) ? authority.slice(0, end) : "";
}

function typedUserinfo(text: string): string {
  return userinfoOf(text.replace(SCHEMES, "").match(/^[^\\/?#]*/)?.[0] ?? "");
}

function nestedUserinfo(text: string): string[] {
  return [...text.matchAll(NESTED_AUTHORITY)].map((m) => userinfoOf(m[1])).filter((u) => u !== "");
}

/** URL parsers drop tabs and line breaks anywhere, and spaces at the ends. */
function clean(value: string): string {
  return value.replace(/[\t\r\n]/g, "").trim();
}

/** Decodes each valid percent sequence and leaves the others. */
function decoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

function mayHoldCredentials(text: string, bareHost: boolean): boolean {
  if (!/@|%40/i.test(text)) return false;
  if (SCHEMES.test(text) || nestedUserinfo(decoded(text)).length > 0) return true;
  return bareHost && !PACKAGE_SPEC.test(text);
}

/**
 * An unescaped "/", "?" or "#" in a password makes the parser read the username as the host:
 * `https://admin:2024#rest@host`. A one-word host that is not localhost gives that away.
 */
function usernameReadAsHost(url: URL | undefined): boolean {
  return url !== undefined && !/[.:]/.test(url.hostname) && url.hostname !== "localhost";
}

/**
 * Replaces the username and password in a URL with a placeholder. A value that cannot be parsed,
 * or that may still hold credentials, becomes `<url>` as a whole. `bareHost` also covers a URL
 * without a scheme, which the CLI accepts for a site.
 */
export function hideUrlCredentials(value: string, bareHost = true): string {
  const text = clean(value);
  if (!mayHoldCredentials(text, bareHost)) return value;
  const parsed = readings(text);
  if (parsed.some((url) => url === undefined)) return URL_PLACEHOLDER;
  const scheme = text.match(SCHEMES)?.[0] ?? "";
  const userinfo = typedUserinfo(text);
  const rest = text.slice(scheme.length + userinfo.length);
  if (nestedUserinfo(decoded(rest)).length > 0) return URL_PLACEHOLDER;
  if (/@|%40/i.test(rest.replace(/^@+/, "")) && usernameReadAsHost(parsed[0]))
    return URL_PLACEHOLDER;
  if (userinfo !== "") return `${scheme}${CREDENTIALS_PLACEHOLDER}@${rest}`;
  return parsed.some((url) => url?.username || url?.password) ? URL_PLACEHOLDER : value;
}

export interface Secret {
  text: string;
  placeholder: string;
}

/** Every spelling of the credentials in one argument that an error message or a report could print. */
export function urlCredentialSecrets(value: string, bareHost = true): Secret[] {
  const shown = hideUrlCredentials(value, bareHost);
  if (shown === value) return [];
  const text = clean(value);
  const typed = value.trim();
  const spellings = new Set(
    [typed, text].flatMap((form) => [typedUserinfo(form), ...nestedUserinfo(form)]),
  );
  for (const url of readings(text)) {
    if (!url || !(url.username || url.password)) continue;
    const userinfo = `${url.username}${url.password ? `:${url.password}` : ""}@`;
    spellings.add(userinfo).add(decoded(userinfo));
  }
  spellings.delete("");
  const secrets = [...spellings].map((s) => ({
    text: s,
    placeholder: `${CREDENTIALS_PLACEHOLDER}@`,
  }));
  // Tabs in the scheme hide the userinfo as typed, so the whole value counts as well.
  if (shown === URL_PLACEHOLDER || typed !== text) {
    const hrefs = readings(text).flatMap((url) => (url ? [url.href] : []));
    for (const form of new Set([typed, text, ...hrefs])) {
      secrets.push({ text: form, placeholder: URL_PLACEHOLDER });
    }
  }
  return secrets;
}
