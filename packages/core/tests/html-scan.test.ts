import { describe, expect, it } from "vitest";
import { elementRanges, openTags, removeElements, replaceTags } from "../src/shared/html-scan.js";

// Each scan replaces a regular expression that took quadratic time. The results must stay the same.
const PARTS = [
  "<script",
  "<SCRIPT>",
  "<scripts>",
  "</script>",
  "</Script>",
  "<style>",
  "</style>",
  "<div",
  "<div id='root'>",
  ' id="root"',
  "</div>",
  "<a href=x>",
  "<a ",
  "href=",
  "<>",
  "<",
  ">",
  " ",
  "\n",
  "x",
  "İ",
];

function* samples(count: number): Generator<string> {
  let state = 1;
  const next = (limit: number) => {
    state = (Math.imul(state, 48271) >>> 0) % 2147483647;
    return state % limit;
  };
  for (let i = 0; i < count; i++) {
    let text = "";
    for (let left = 1 + next(14); left > 0; left--) text += PARTS[next(PARTS.length)];
    yield text;
  }
}

describe("html-scan", () => {
  it("gives the results of the regular expressions it replaces", () => {
    let changed = 0;
    for (const html of samples(20_000)) {
      const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gi, "");
      if (withoutScripts !== html) changed++;
      expect(removeElements(html, ["script"]), html).toBe(withoutScripts);
      expect(removeElements(html, ["script"], { wholeTag: true }), html).toBe(
        html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ""),
      );
      expect(removeElements(html, ["script", "style"], { wholeName: true }), html).toBe(
        html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ""),
      );
      expect(replaceTags(html, "_"), html).toBe(html.replace(/<[^>]+>/g, "_"));
      expect([...openTags(html, "a\\s")].filter((t) => /href=/i.test(t.source)).length, html).toBe(
        (html.match(/<a\s+[^>]*href=/gi) ?? []).length,
      );
      const emptyMount = [...openTags(html, "div")].some(
        (tag) => /id=["']root["']/i.test(tag.source) && /^\s*<\/div>/i.test(html.slice(tag.end)),
      );
      expect(emptyMount, html).toBe(/<div[^>]*id=["']root["'][^>]*>\s*<\/div>/i.test(html));
    }
    expect(changed).toBeGreaterThan(1_000);
  });

  it("matches bare XML names only", () => {
    const xml = "<urlset><url>a</url><url x=1>b</url><URL>c</URL></urlset>";
    const content = [...elementRanges(xml, ["url"], { bare: true })].map((r) =>
      xml.slice(r.contentStart, r.contentEnd),
    );
    expect(content).toEqual(["a", "c"]);
  });
});
