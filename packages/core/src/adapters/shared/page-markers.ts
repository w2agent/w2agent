import { isCodeScript, scriptText } from "../../shared/html-parser.js";
import { pageFact } from "../../shared/page-facts.js";

/** What platform detection needs from a page. It holds no DOM: see `pageFact`. */
export interface PageMarkers {
  assetUrls: string[];
  imageUrls: string[];
  generators: string[];
  /** Present when the page has a `__NEXT_DATA__` script. */
  nextData: { version: string | undefined } | undefined;
  nuxtData: boolean;
  nuxtGlobal: boolean;
  astroIsland: boolean;
  astroCid: boolean;
  docusaurusHtmlClass: boolean;
  docusaurusTheme: boolean;
  wordpressApiLink: boolean;
  shopifyThemeScript: boolean;
  shopifyFeatures: boolean;
}

export function stripStringsAndComments(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      const end = code.indexOf("\n", i);
      i = end < 0 ? code.length : end;
    } else if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 ? code.length : end + 2;
      out += " ";
    } else if (ch === '"' || ch === "'" || ch === "`") {
      i++;
      while (i < code.length && code[i] !== ch) i += code[i] === "\\" ? 2 : 1;
      i++;
      out += `${ch}${ch}`;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** Far above the scripts, styles and images of a real page. The markers of all pages are kept. */
const MAX_MARKER_URLS = 10_000;

export const pageMarkers = pageFact((_page, { $ }): PageMarkers => {
  const assetUrls = [
    ...$("script[src]")
      .toArray()
      .map((el) => $(el).attr("src") ?? ""),
    ...$("link[href]:not([as=image i])")
      .toArray()
      .map((el) => $(el).attr("href") ?? ""),
  ].slice(0, MAX_MARKER_URLS);
  const imageUrls = $("img")
    .toArray()
    .flatMap((el) => [
      $(el).attr("src") ?? "",
      ...($(el).attr("srcset") ?? "").split(",").map((c) => c.trim().split(/\s+/)[0] ?? ""),
    ])
    .filter(Boolean)
    .slice(0, MAX_MARKER_URLS);
  const codeScripts = $("script:not([src])")
    .toArray()
    .map((el) => ({ type: $(el).attr("type"), code: scriptText(el) }))
    .filter((s) => isCodeScript(s.type, s.code))
    .map((s) => s.code);
  // Stripping is slow on a large script, and it never joins text into one of these names.
  const codeHas = (name: string, pattern: RegExp) =>
    codeScripts.some((c) => c.includes(name) && pattern.test(stripStringsAndComments(c)));
  const generators = $('meta[name="generator" i]')
    .toArray()
    .slice(0, 100)
    .map((el) => ($(el).attr("content") ?? "").trim());

  const nextData = $("script#__NEXT_DATA__");
  const elements = $("*").toArray() as { attribs?: Record<string, string> }[];
  return {
    assetUrls,
    imageUrls,
    generators,
    nextData:
      nextData.length > 0
        ? { version: scriptText(nextData.get(0)).match(/"nextVersion":"([^"]{1,100})"/)?.[1] }
        : undefined,
    nuxtData: $("script#__NUXT_DATA__").length > 0,
    nuxtGlobal: codeHas("window.__NUXT__", /\bwindow\.__NUXT__\s*=(?!=)/),
    astroIsland: $("astro-island").length > 0,
    astroCid: elements.some((el) =>
      Object.keys(el.attribs ?? {}).some((a) => a.startsWith("data-astro-cid-")),
    ),
    docusaurusHtmlClass: hasClassToken($("html").attr("class"), "docusaurus"),
    docusaurusTheme:
      $("#__docusaurus").length > 0 ||
      $("[class]")
        .toArray()
        .some((el) => {
          const cls = $(el).attr("class");
          return hasClassToken(cls, "theme-doc-") || hasClassToken(cls, "docusaurus");
        }),
    wordpressApiLink: $('link[rel~="https://api.w.org/"]').length > 0,
    shopifyThemeScript: codeHas("Shopify.theme", /\bShopify\.theme\s*=(?!=)/),
    shopifyFeatures: $("script#shopify-features").length > 0,
  };
});

export function generatorVersion(
  markers: PageMarkers,
  name: RegExp,
): { version: string | undefined } | null {
  for (const content of markers.generators) {
    const match = content.match(name);
    if (match) return { version: match[1] || undefined };
  }
  return null;
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

export function isRelativeOrSameHost(url: string, pageUrl: string): boolean {
  try {
    return bareHost(new URL(url, pageUrl).host) === bareHost(new URL(pageUrl).host);
  } catch {
    return false;
  }
}

export function urlPathname(url: string, pageUrl: string): string {
  try {
    return new URL(url, pageUrl).pathname;
  } catch {
    return "";
  }
}

export function hasPathMarker(urls: string[], pageUrl: string, marker: string): boolean {
  return urls.some((u) => urlPathname(u, pageUrl).includes(marker));
}

export function hasClassToken(classAttr: string | undefined, prefix: string): boolean {
  return (classAttr ?? "").split(/\s+/).some((token) => token.startsWith(prefix));
}
