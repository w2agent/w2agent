/** Compared in lower case and without "-" and "_". */
const SECRET_NAMES = new Set([
  "auth",
  "authorization",
  "credential",
  "credentials",
  "jwt",
  "key",
  "pass",
  "passwd",
  "password",
  "pwd",
  "session",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "vercelshare",
  "xvercelprotectionbypass",
]);
/** Such as access_token, client_secret, api_key and X-Amz-Signature. */
const SECRET_ENDING =
  /(?:token|secret|password|signature|credential|apikey|accesskey|authkey|privatekey|secretkey)$/;

/** The part of a query before and after `=`, with the name decoded as a server reads it. */
function parameterName(part: string): string {
  const name = part.split("=", 1)[0].replaceAll("+", " ");
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function isSecretName(name: string): boolean {
  const plain = name.toLowerCase().replace(/[-_\s]/g, "");
  return SECRET_NAMES.has(plain) || SECRET_ENDING.test(plain);
}

/** The query and the fragment of a URL as lists of parameters. */
function split(url: string): { base: string; query?: string[]; fragment?: string[] } {
  const hash = url.indexOf("#");
  const beforeHash = hash === -1 ? url : url.slice(0, hash);
  const question = beforeHash.indexOf("?");
  return {
    base: question === -1 ? beforeHash : beforeHash.slice(0, question),
    ...(question === -1 ? {} : { query: beforeHash.slice(question + 1).split("&") }),
    ...(hash === -1 ? {} : { fragment: url.slice(hash + 1).split("&") }),
  };
}

/** The names in the query or fragment of a URL whose values are known to be secrets. */
export function secretParameters(url: string): Set<string> {
  const { query = [], fragment = [] } = split(url);
  return new Set(
    [...query, ...fragment]
      .filter((part) => part.includes("="))
      .map(parameterName)
      .filter(isSecretName),
  );
}

/** The URL without these parameters. All other characters stay as they are. */
export function withoutParameters(url: string, names: Set<string>): string {
  const { base, query, fragment } = split(url);
  const keep = (parts: string[] | undefined, mark: string) => {
    const kept = parts?.filter((part) => !names.has(parameterName(part)));
    if (kept?.length === parts?.length) return parts ? mark + parts.join("&") : "";
    return kept?.length ? mark + kept.join("&") : "";
  };
  return base + keep(query, "?") + keep(fragment, "#");
}
