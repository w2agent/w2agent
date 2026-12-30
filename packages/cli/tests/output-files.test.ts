import {
  chmodSync,
  existsSync,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "overwrites a writable file in a read-only folder, and no link there",
    () => {
      const folder = join(root, "fixed");
      mkdirSync(folder);
      writeFileSync(join(folder, "a.txt"), "a longer old text");
      symlinkSync(victim, join(folder, "link"));
      linkSync(victim, join(folder, "second-name"));
      chmodSync(folder, 0o555);
      try {
        replaceFile(join(folder, "a.txt"), "new");
        expect(() => replaceFile(join(folder, "link"), "new")).toThrow(/EACCES/);
        expect(() => replaceFile(join(folder, "second-name"), "new")).toThrow(/EACCES/);
      } finally {
        chmodSync(folder, 0o755);
      }
      expect(readFileSync(join(folder, "a.txt"), "utf-8")).toBe("new");
      expect(readFileSync(victim, "utf-8")).toBe("original");
    },
  );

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

  it("refuses a folder below the default folder when that one leads outside", () => {
    const project = join(root, "project");
    const outside = join(root, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    symlinkSync(outside, join(project, "w2agent-output"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const files = [{ filename: "a.txt", content: "a" }];
      expect(() => writeOutputFiles("w2agent-output/site", files)).toThrow(/leads outside/);
      expect(readdirSync(outside)).toEqual([]);
      writeOutputFiles("w2agent-output-2", files);
      expect(readdirSync(join(project, "w2agent-output-2"))).toEqual(["a.txt"]);
    } finally {
      cwd.mockRestore();
    }
  });

  it("refuses a link inside the real default folder that leads outside", () => {
    const project = join(root, "project");
    const outside = join(root, "outside");
    mkdirSync(join(project, "w2agent-output"), { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(project, "w2agent-output/site"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const files = [{ filename: "a.txt", content: "a" }];
      for (const output of ["w2agent-output/site", "w2agent-output/site/deep"]) {
        expect(() => writeOutputFiles(output, files), output).toThrow(/leads outside/);
      }
      expect(readdirSync(outside)).toEqual([]);
      writeOutputFiles("w2agent-output/other", files);
      expect(readdirSync(join(project, "w2agent-output/other"))).toEqual(["a.txt"]);
    } finally {
      cwd.mockRestore();
    }
  });

  it("knows the default folder in every spelling", () => {
    const project = join(root, "project");
    const outside = join(root, "outside");
    mkdirSync(project);
    mkdirSync(outside);
    symlinkSync(outside, join(project, "w2agent-output"));
    symlinkSync(project, join(root, "alias"));
    const upper = join(project, "W2AGENT-Output");
    const before = process.cwd();
    process.chdir(project);
    try {
      const files = [{ filename: "a.txt", content: "a" }];
      const spellings = [
        join(root, "alias/w2agent-output"),
        join(root, "alias/w2agent-output/site"),
      ];
      // Only where the file system does not see the case of a letter
      if (existsSync(upper)) spellings.push(upper, join(upper, "site"));
      for (const output of spellings) {
        expect(() => writeOutputFiles(output, files), output).toThrow(/leads outside/);
        expect(() => writeReportFile(join(output, "r.json"), "{}"), output).toThrow(
          /leads outside/,
        );
      }
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      process.chdir(before);
    }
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
