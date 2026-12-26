import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as cheerio from "cheerio";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { extractLocalBusinessFromMicrodata } from "../src/index.js";

const TESTS = dirname(fileURLToPath(import.meta.url));

const CALLER = `
import * as cheerio from "cheerio";
import { extractLocalBusinessFromHtml, extractLocalBusinessFromMicrodata, parseHTML } from "../src/index.js";
const $ = cheerio.load("<p>x</p>");
extractLocalBusinessFromHtml($, "https://example.com/", "<p>x</p>");
extractLocalBusinessFromMicrodata($, "https://example.com/");
extractLocalBusinessFromMicrodata(parseHTML("<p>x</p>").$, "https://example.com/");
export const text: string = parseHTML("<p>x</p>").$("p").first().text();
`;

describe("a caller that brings its own cheerio document", () => {
  it("still type-checks", () => {
    const file = join(TESTS, "cheerio-caller.ts");
    const options: ts.CompilerOptions = {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
    };
    const host = ts.createCompilerHost(options);
    const { getSourceFile, fileExists } = host;
    host.fileExists = (name) => name === file || fileExists.call(host, name);
    host.getSourceFile = (name, ...rest) =>
      name === file
        ? ts.createSourceFile(name, CALLER, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
        : getSourceFile.call(host, name, ...rest);
    const program = ts.createProgram([file], options, host);
    const messages = program
      .getSemanticDiagnostics(program.getSourceFile(file))
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(messages).toEqual([]);
  });

  it("still works", () => {
    const $ = cheerio.load(
      '<div itemscope itemtype="https://schema.org/Restaurant"><b itemprop="name">Cafe</b></div>',
    );
    expect(extractLocalBusinessFromMicrodata($, "https://example.com/")?.name).toBe("Cafe");
  });
});
