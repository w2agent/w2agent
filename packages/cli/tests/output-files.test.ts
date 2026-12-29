import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replaceFile, writeOutputFiles, writeReportFile } from "../src/output-files.js";

let root: string;
let victim: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "w2agent-out-"));
  victim = join(root, "victim");
  writeFileSync(victim, "original");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("replaceFile", () => {
  it.each([
    ["a link that appeared after the check", symlinkSync],
    ["a second name of another file", linkSync],
  ])("does not write through %s", (_, make) => {
    const path = join(root, "out.txt");
    make(victim, path);
    replaceFile(path, "new");
    expect(readFileSync(victim, "utf-8")).toBe("original");
    expect(readFileSync(path, "utf-8")).toBe("new");
    expect(lstatSync(path).isFile()).toBe(true);
  });

  it("leaves no temporary file after an error, and names the real path", () => {
    const path = join(root, "folder");
    mkdirSync(join(path, "x"), { recursive: true });
    expect(() => replaceFile(path, "new")).toThrow(path);
    expect(() => replaceFile(path, "new")).not.toThrow(/\.tmp/);
    expect(readdirSync(root).sort()).toEqual(["folder", "victim"]);
  });
});

describe("writeOutputFiles", () => {
  it("checks a folder again before it writes there", () => {
    const out = join(root, "out");
    const outside = join(root, "outside");
    mkdirSync(outside);
    const first = {
      filename: "a.txt",
      get content() {
        symlinkSync(outside, join(out, "sub"));
        return "a";
      },
    };
    const files = [first, { filename: "sub/b.txt", content: "b" }];
    expect(() => writeOutputFiles(out, files)).toThrow(/leads outside the output folder/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("names the first refused file and counts the others", () => {
    const out = join(root, "out");
    mkdirSync(join(out, "b"), { recursive: true });
    symlinkSync(victim, join(out, "a"));
    const files = ["c", "a", "b"].map((filename) => ({ filename, content: "x" }));
    expect(() => writeOutputFiles(out, files)).toThrow(/a: it is a symbolic link \(and 1 more\)/);
    expect(readdirSync(out).sort()).toEqual(["a", "b"]);
  });
});

describe("writeReportFile", () => {
  it("refuses a dangling link and a folder", () => {
    symlinkSync(join(root, "missing"), join(root, "r.json"));
    expect(() => writeReportFile(join(root, "r.json"), "{}")).toThrow(/symbolic link/);
    expect(() => writeReportFile(root, "{}")).toThrow(/not a regular file/);
    expect(readdirSync(root).sort()).toEqual(["r.json", "victim"]);
  });

  it.skipIf(process.platform === "win32")("writes to a device and does not replace it", () => {
    writeReportFile("/dev/null", "{}");
    expect(lstatSync("/dev/null").isCharacterDevice()).toBe(true);
  });

  it("does not create a missing folder", () => {
    expect(() => writeReportFile(join(root, "missing", "r.json"), "{}")).toThrow(/ENOENT/);
    expect(readdirSync(root)).toEqual(["victim"]);
  });

  it("accepts a folder of the user that is a link", () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "reports"));
    writeReportFile(join(root, "reports", "r.json"), "{}");
    expect(readFileSync(join(root, "real", "r.json"), "utf-8")).toBe("{}");
  });
});
