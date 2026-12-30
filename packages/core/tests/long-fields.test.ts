import { afterEach, describe, expect, it, vi } from "vitest";
import { fieldText, MAX_FIELD_TEXT } from "../src/generate/field-text.js";
import { readBusiness } from "../src/generate/local-business.js";
import { runGenerate } from "../src/index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const PAGES = 5;
/** Every second character is a control character, which JSON writes as six and the files leave out. */
const LONG = "a\u0001".repeat(100_000);

async function generate(head: (i: number) => string, count = PAGES) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const { pathname } = new URL(String(input));
    const i = pathname === "/" ? 0 : Number(/^\/p\/(\d+)$/.exec(pathname)?.[1] ?? Number.NaN);
    if (Number.isNaN(i)) return new Response("", { status: 404 });
    const links = Array.from({ length: count }, (_, k) => `<a href="/p/${k}">x</a>`).join("");
    return new Response(`<head>${head(i)}</head><body>${links}<p>words ${i}</p></body>`, {
      headers: { "content-type": "text/html" },
    });
  });
  // The crawler waits 200 ms before each page.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = runGenerate("https://a.test/", {
    maxPages: count + 5,
    formats: [
      "llms-txt",
      "markdown",
      "schema-org",
      "agents-md",
      "mcp-server",
      "skill-md",
      "openclaw",
      "webmcp",
      "faq",
    ],
  });
  await vi.advanceTimersByTimeAsync(count * 1_000);
  return (await result).files;
}

const business = (extra: object) =>
  `<title>x</title><script type="application/ld+json">${JSON.stringify({
    "@type": "Restaurant",
    name: "Luigi",
    telephone: "1",
    ...extra,
  })}</script>`;

const product = (i: number, extra: object) =>
  `<title>${i}</title><script type="application/ld+json">${JSON.stringify({
    "@type": "Product",
    name: `Lamp ${i}`,
    offers: { price: "1", priceCurrency: "EUR" },
    ...extra,
  })}</script>`;

describe("a single value of a page", () => {
  it.each<[string, (i: number) => string]>([
    ["title", (i) => `<title>${i}${LONG}</title>`],
    ["description", (i) => `<title>${i}</title><meta name="description" content="${i}${LONG}">`],
    ["share image", (i) => `<title>${i}</title><meta property="og:image" content="/${i}${LONG}">`],
    [
      "publication time",
      (i) => `<title>${i}</title><meta property="article:published_time" content="${LONG}">`,
    ],
    ["product name", (i) => product(i, { name: `${i}${LONG}` })],
    ["product description", (i) => product(i, { description: LONG })],
    ["product image", (i) => product(i, { image: `/${LONG}` })],
    ["product brand", (i) => product(i, { brand: { name: LONG } })],
    ["product number", (i) => product(i, { sku: `${i}${LONG}` })],
    ["canonical URL", (i) => `<link rel="canonical" href="/${i}${LONG}">${product(i, {})}`],
    [
      "form method",
      () => `<title>x</title><form action="/a" method="${LONG}"><input name="q"></form>`,
    ],
    ["business name", () => business({ name: LONG })],
    ["business phone", () => business({ telephone: LONG })],
    ["business email", () => business({ email: LONG })],
    ["business URL", () => business({ url: `/${LONG}` })],
    ["business image", () => business({ image: `/${LONG}` })],
    ["business menu", () => business({ hasMenu: `/${LONG}` })],
    ["business booking", () => business({ reservationUrl: `/${LONG}` })],
    ["business price range", () => business({ priceRange: LONG })],
    ["business address", () => business({ address: { streetAddress: LONG, postalCode: LONG } })],
    [
      "business days",
      () =>
        business({
          openingHoursSpecification: [
            { dayOfWeek: Array(20_000).fill("Monday"), opens: LONG, closes: "1" },
          ],
        }),
    ],
    [
      "business hours",
      () =>
        business({
          openingHoursSpecification: Array(5_000).fill({
            dayOfWeek: "Monday",
            opens: "1",
            closes: "2",
          }),
        }),
    ],
    [
      "business microdata",
      () =>
        `<title>x</title><a href="tel:${LONG}">x</a><div itemtype="https://schema.org/Restaurant"><i itemprop="name" content="${LONG}"></i><i itemprop="telephone" content="${LONG}"></i></div>`,
    ],
  ])("does not fill the files when it is too long: %s", async (_name, head) => {
    const files = await generate(head);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      expect(file.content.length, file.filename).toBeLessThan(
        100_000 + (PAGES + 1) * 4 * MAX_FIELD_TEXT,
      );
    }
  });

  it("does not fill schema-org.json with the questions of all pages", async () => {
    const answer = "It is so. ".repeat(38_000);
    const files = await generate(
      () =>
        `<title>x</title><details><summary>Is it really so?</summary>${answer}</details><details></details>`,
      80,
    );
    const size = (name: string) => files.find((f) => f.filename === name)?.content.length ?? 0;
    expect(size("schema-org.json")).toBeGreaterThan(1_000_000);
    expect(size("schema-org.json")).toBeLessThan(21_000_000);
    expect(size("faq.json")).toBeGreaterThan(300_000);
  });

  it("does not use the limit of the questions for entries that no file gets", async () => {
    const faq = (question: string, answer: string) =>
      `<script type="application/ld+json">${JSON.stringify({
        "@type": "FAQPage",
        mainEntity: { "@type": "Question", name: question, acceptedAnswer: { text: answer } },
      })}</script>`;
    const files = await generate(
      (i) =>
        i < 14
          ? faq("Short?", "word ".repeat(300_000))
          : faq("Is it really so?", "Yes, it is so. ".repeat(3)),
      15,
    );
    expect(files.find((f) => f.filename === "faq.json")?.content).toContain("Is it really so?");
  });

  it("is limited in every value that is kept for a page", () => {
    const html = `<link rel="canonical" href="/${LONG}">${business({
      address: Object.fromEntries(
        ["streetAddress", "addressLocality", "addressRegion", "postalCode", "addressCountry"].map(
          (key) => [key, LONG],
        ),
      ),
      openingHoursSpecification: Array(1_000).fill({
        dayOfWeek: Array(100).fill(LONG.slice(0, 200)),
        opens: LONG.slice(0, 200),
        closes: LONG.slice(0, 200),
      }),
      email: LONG,
    })}`;
    const page = { url: "https://a.test/", status: 200, html, headers: {}, responseTime: 1 };
    const [part] = readBusiness(page);
    expect(part.url).toBe("https://a.test/");
    expect(part.hours).toHaveLength(200);
    expect(part.hours?.[0].days).toHaveLength(20);
    expect(JSON.stringify(part.hours?.[0].days[0]).length).toBeLessThan(700);
    expect(part.email).toHaveLength(MAX_FIELD_TEXT / 2);
    for (const value of Object.values(part.address ?? {}))
      expect(value).toHaveLength(MAX_FIELD_TEXT / 2);
  });

  it("is not cut in the middle of a character", () => {
    const start = "a".repeat(MAX_FIELD_TEXT - 1);
    expect(fieldText(`${start}\u{1F600}b`)).toBe(start);
    expect(fieldText(`${start.slice(1)}\u{1F600}b`)).toBe(`${start.slice(1)}\u{1F600}`);
  });

  it("stays whole up to the limit", async () => {
    const description = "d".repeat(MAX_FIELD_TEXT);
    const files = await generate((i) => product(i, { description }));
    const products = files.find((f) => f.filename.endsWith("products.json"))?.content ?? "[]";
    expect(JSON.parse(products)[0].description).toBe(description);
  });
});
