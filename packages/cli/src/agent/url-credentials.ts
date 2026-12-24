export const CREDENTIALS_PLACEHOLDER = "<credentials>";
export const URL_PLACEHOLDER = "<url>";

/** The CLI's reading of a site URL argument: anything without an http(s):// prefix gets https://. */
export function normalizeSiteUrl(url: string): string {
  return url.startsWith("http://") || url.startsWith("https://") ? url : `https://${url}`;
}

// One or more schemes. URL parsers accept one slash, many, or backslashes after them.
const SCHEMES = /^(?:[a-z][a-z0-9+.-]*:(?=[\\/])[\\/]*|https?:)+/i;
const USERINFO = /^[^\\/?#]*[^\\/?#@][^\\/?#]*@/;
// Userinfo anywhere in the text, for a URL inside another URL.
const NESTED_USERINFO = /:[\\/]+([^\\/?#]*[^\\/?#@][^\\/?#]*@)/g;
const PACKAGE_SPEC = /^(?:@[\w.-]+\/)?[\w.-]+@(?:latest|next|[~^]?\d+\.\d+\.\d+(?:-[\w.]+)?)$/;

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

/** `user:pass@` as typed, with its trailing "@", or "" when there is none. */
function typedUserinfo(text: string): string {
  return text.replace(SCHEMES, "").match(USERINFO)?.[0] ?? "";
}

function mayHoldCredentials(value: string, bareHost: boolean): boolean {
  if (!value.includes("@")) return false;
  return SCHEMES.test(value.trim()) || (bareHost && !PACKAGE_SPEC.test(value.trim()));
}

/**
 * Replaces the username and password in a URL with a placeholder. A value that cannot be parsed,
 * or that still holds credentials, becomes `<url>` as a whole. `bareHost` also covers a URL
 * without a scheme, which the CLI accepts for a site.
 */
export function hideUrlCredentials(value: string, bareHost = true): string {
  if (!mayHoldCredentials(value, bareHost)) return value;
  const text = value.trim();
  const parsed = readings(text);
  if (parsed.some((url) => url === undefined)) return URL_PLACEHOLDER;
  const scheme = text.match(SCHEMES)?.[0] ?? "";
  const userinfo = typedUserinfo(text);
  const rest = text.slice(scheme.length + userinfo.length);
  if (rest.search(NESTED_USERINFO) !== -1) return URL_PLACEHOLDER;
  if (userinfo !== "") return `${scheme}${CREDENTIALS_PLACEHOLDER}@${rest}`;
  return parsed.some((url) => url?.username || url?.password) ? URL_PLACEHOLDER : value;
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export interface Secret {
  text: string;
  placeholder: string;
}

/** Every spelling of the credentials in one argument that an error message or a report could print. */
export function urlCredentialSecrets(value: string, bareHost = true): Secret[] {
  const shown = hideUrlCredentials(value, bareHost);
  if (shown === value) return [];
  const text = value.trim();
  const spellings = new Set([typedUserinfo(text)]);
  for (const match of text.matchAll(NESTED_USERINFO)) spellings.add(match[1]);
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
  if (shown === URL_PLACEHOLDER) secrets.push({ text, placeholder: URL_PLACEHOLDER });
  return secrets;
}
