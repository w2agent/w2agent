/** Compared in lower case and without "-" and "_". */
const SECRET_NAMES = new Set([
  "accesscode",
  "auth",
  "authorization",
  "credential",
  "credentials",
  "jsessionid",
  "key",
  "pass",
  "passwd",
  "password",
  "phpsessid",
  "pwd",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "vercelshare",
  "xvercelprotectionbypass",
]);
/** Such as access_token, client_secret, api_key and X-Amz-Signature. */
const SECRET_ENDING =
  /(?:token|jwt|secret|password|signature|credential|apikey|accesskey|authkey|privatekey|secretkey)$/;

function decode(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    return text;
  }
}

/** The name and the value as a server reads them. */
function readParameter(part: string): { name: string; value: string } {
  const equals = part.indexOf("=");
  if (equals === -1) return { name: decode(part), value: "" };
  return { name: decode(part.slice(0, equals)), value: decode(part.slice(equals + 1)) };
}

function isSecretName(name: string): boolean {
  const plain = name.toLowerCase().replace(/[-_\s]|\[.*$/g, "");
  return SECRET_NAMES.has(plain) || SECRET_ENDING.test(plain);
}

/** A text before a mark and the parameters after it. */
function splitAt(text: string, mark: string): { before: string; parameters?: string[] } {
  const index = text.indexOf(mark);
  if (index === -1) return { before: text };
  return { before: text.slice(0, index), parameters: text.slice(index + 1).split("&") };
}

/** The query and the fragment. A fragment can hold a route with a query of its own: `#/docs?a=1`. */
function split(url: string) {
  const { before, parameters } = splitAt(url, "#");
  const fragment = parameters?.join("&");
  const route = fragment === undefined ? undefined : splitAt(fragment, "?");
  return {
    ...splitAt(before, "?"),
    fragment: route && !route.parameters ? { before: "", parameters: fragment?.split("&") } : route,
  };
}

export interface SecretParameter {
  name: string;
  value: string;
}

/** The parameters in the query or fragment of a URL whose values are known to be secrets. */
export function secretParameters(url: string): SecretParameter[] {
  const { parameters = [], fragment } = split(url);
  return [...parameters, ...(fragment?.parameters ?? [])]
    .map(readParameter)
    .filter(({ name, value }) => value !== "" && isSecretName(name));
}

/**
 * The URL without these parameters. All other characters stay as they are. The same name with
 * another value stays too: `?key=2` can be another page than `?key=1`.
 */
export function withoutParameters(url: string, secrets: SecretParameter[]): string {
  const { before, parameters, fragment } = split(url);
  const isSecret = (part: string) => {
    const { name, value } = readParameter(part);
    return secrets.some((secret) => secret.name === name && secret.value === value);
  };
  const keep = (mark: string, parts: string[] | undefined) => {
    const kept = parts?.filter((part) => !isSecret(part));
    if (!parts || !kept || (kept.length === 0 && parts.length > 0)) return "";
    return mark + kept.join("&");
  };
  let result = before + keep("?", parameters);
  if (fragment) {
    result += fragment.before
      ? `#${fragment.before}${keep("?", fragment.parameters)}`
      : keep("#", fragment.parameters);
  }
  return result;
}
