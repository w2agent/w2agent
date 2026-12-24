import { MAY_HOLD_USERINFO } from "../agent/url-credentials.js";
import { isPlausibleUrl } from "./audit.js";

/**
 * Checks a URL option whose value ends up in a generated file that a site publishes. Returns the
 * error message, or undefined for a usable value. The message never holds the value.
 */
export function publishedUrlProblem(flag: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (MAY_HOLD_USERINFO.test(value)) {
    return `Invalid ${flag}: it must not contain credentials. "@", "%40" and backslashes are not allowed.`;
  }
  if (!/^https?:\/\//i.test(value) || !isPlausibleUrl(value)) {
    return `Invalid ${flag}. Use an absolute http(s) URL like https://example.com.`;
  }
  return undefined;
}
