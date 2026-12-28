import { describe, expect, it } from "vitest";
import { parseLinkHeader } from "../src/shared/link-header.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

const DESC = { href: "/openapi.json", rel: ["service-desc"] };
const hrefs = (value: string) => parseLinkHeader(value).map((link) => link.href);

describe("parseLinkHeader", () => {
  it("reads rel with and without quotes, as lower case tokens", () => {
    expect(parseLinkHeader('</openapi.json>; rel="service-desc"')).toEqual([DESC]);
    expect(parseLinkHeader("</openapi.json>;rel=service-desc")).toEqual([DESC]);
    expect(parseLinkHeader('</a>; REL="Service-Desc \t describedby"')[0].rel).toEqual([
      "service-desc",
      "describedby",
    ]);
  });

  it("keeps commas and semicolons inside the address and inside quoted values", () => {
    expect(
      parseLinkHeader('</a,b;c>; title="x, <y>; rel=no"; rel=service-desc, </d>; rel=next'),
    ).toEqual([
      { href: "/a,b;c", rel: ["service-desc"] },
      { href: "/d", rel: ["next"] },
    ]);
  });

  it("reads backslash escapes in quoted values", () => {
    expect(parseLinkHeader('</a>; type="x\\"y\\\\z"; rel=service-desc')).toEqual([
      { href: "/a", rel: ["service-desc"], type: 'x"y\\z' },
    ]);
  });

  it("counts only the first rel and the first type", () => {
    expect(parseLinkHeader("</a>; rel=next; type=a/b; rel=service-desc; type=c/d")).toEqual([
      { href: "/a", rel: ["next"], type: "a/b" },
    ]);
  });

  it("reads several header lines among many preload and preconnect entries", () => {
    const preload = Array.from({ length: 40 }, (_, i) => `</f${i}.woff2>; rel=preload; as=font`);
    const value = [
      ...preload,
      '</openapi.json>; rel="service-desc"',
      "<https://cdn.test>; rel=preconnect; crossorigin",
    ].join(", ");
    expect(parseLinkHeader(value).filter((l) => l.rel.includes("service-desc"))).toEqual([DESC]);
  });

  it("leaves out a link with an anchor", () => {
    expect(hrefs('</a>; rel=service-desc; anchor="#x", </b>; rel=service-desc')).toEqual(["/b"]);
  });

  it.each([
    ["no angle bracket", "a; rel=service-desc, </b>"],
    ["an address without an end", "</a, </b>"],
    ["a quote without an end", '</a>; rel="x, </b>'],
    ["text after a value", '</a>; rel="x" junk, </b>'],
    ["text after the address", "</a> junk; rel=x, </b>"],
    ["empty entries", ",, ; , </b>,,"],
  ])("skips a broken entry and reads the next one: %s", (_, value) => {
    expect(hrefs(value)).toEqual(["/b"]);
  });

  it("never throws", () => {
    for (const value of ["", "<", ">", '"', "\\", '<a>; rel="\\', "<a>;", "<a>; =", ";;,<"]) {
      expect(() => parseLinkHeader(value)).not.toThrow();
    }
  });

  it("stops at 500 links and at 65,536 characters", () => {
    expect(parseLinkHeader("<a>,".repeat(600))).toHaveLength(500);
    expect(hrefs(`</a>,${" ".repeat(65_536)}</b>`)).toEqual(["/a"]);
  });

  it.each(["<", '"\\', '<a>; t="\\', "<a>; rel=x", "a ", ";"])("reads repeated %j in linear time", {
    timeout: 30_000,
  }, async (unit) => {
    const input = (size: number) => unit.repeat(Math.ceil(size / unit.length));
    await expectLinearCost(parseLinkHeader, input, 8000);
  });
});
