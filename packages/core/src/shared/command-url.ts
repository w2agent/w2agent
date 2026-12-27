/** Stands in for a URL that cannot go into a command. */
export const COMMAND_URL_PLACEHOLDER = "https://your-site.example";

// No character here has a meaning in sh, zsh, cmd.exe or PowerShell, so the URL needs no quotes.
// Quotes cannot do this: cmd.exe does not read '…' as quotes, and a host may hold `&` and `'`.
const COMMAND_SAFE_URL = /^https?:\/\/[\w.-]+(?::\d+)?(?:\/[\w./-]*)?$/;
const MAY_HOLD_USERINFO = /@|%(?:25)*40|\\/i;
const W2AGENT_KEY = /w2a_[\w-]/i;

const isSafe = (url: string) => COMMAND_SAFE_URL.test(url) && !W2AGENT_KEY.test(url);

/**
 * The URL as it may appear in a command that is shown, copied or generated: the URL itself, or a
 * placeholder. It is never shortened to its origin, because that would be a different target.
 */
export function commandUrl(url: string): string {
  if (MAY_HOLD_USERINFO.test(url) || !URL.canParse(url)) return COMMAND_URL_PLACEHOLDER;
  if (isSafe(url)) return url;
  // The parsed form writes an international domain name in ASCII.
  const { href, pathname } = new URL(url);
  const parsed = pathname === "/" && !url.endsWith("/") ? href.replace(/\/$/, "") : href;
  return isSafe(parsed) ? parsed : COMMAND_URL_PLACEHOLDER;
}
