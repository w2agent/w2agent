import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Platform } from "../src/generate/types.js";
import { getAdapter } from "../src/index.js";
import { planInstall } from "../src/install/planner.js";
import { MAX_PROJECT_FILE_BYTES, readProjectFile } from "../src/install/project-file.js";
import { expectLinearCost } from "./helpers/linear-cost.js";

let project: string;
let outside: string;
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "w2agent-project-"));
  outside = mkdtempSync(join(tmpdir(), "w2agent-outside-"));
});
afterEach(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const plan = (platform: Platform, filename: string) => {
  const adapter = getAdapter(platform);
  if (!adapter) throw new Error(`no adapter for ${platform}`);
  return planInstall(adapter, [{ filename, content: "x", size: 1 }], project);
};

describe("readProjectFile", () => {
  it("reads a file, also through a link inside the project", () => {
    writeFileSync(join(project, "a.txt"), "text €");
    symlinkSync("a.txt", join(project, "b.txt"));
    expect(readProjectFile(project, "a.txt")).toBe("text €");
    expect(readProjectFile(project, "b.txt")).toBe("text €");
  });

  it("gives null for a missing file and a directory", () => {
    mkdirSync(join(project, "dir"));
    expect(readProjectFile(project, "none.txt")).toBeNull();
    expect(readProjectFile(project, "dir")).toBeNull();
  });

  it("reads up to 1 MB", () => {
    writeFileSync(join(project, "full.txt"), "a".repeat(MAX_PROJECT_FILE_BYTES));
    writeFileSync(join(project, "over.txt"), "a".repeat(MAX_PROJECT_FILE_BYTES + 1));
    expect(readProjectFile(project, "full.txt")).toHaveLength(MAX_PROJECT_FILE_BYTES);
    expect(readProjectFile(project, "over.txt")).toBeNull();
  });

  it("follows a link out of the project only when the caller allows it", () => {
    writeFileSync(join(outside, "a.txt"), "outside");
    symlinkSync(join(outside, "a.txt"), join(project, "a.txt"));
    expect(readProjectFile(project, "a.txt")).toBeNull();
    expect(readProjectFile(project, "a.txt", { linkedOutside: true })).toBe("outside");
  });

  it.skipIf(process.platform === "win32")("does not wait for a pipe or a device", () => {
    execFileSync("mkfifo", [join(project, "pipe")]);
    symlinkSync("/dev/zero", join(project, "zero"));
    for (const linkedOutside of [false, true]) {
      expect(readProjectFile(project, "pipe", { linkedOutside })).toBeNull();
      expect(readProjectFile(project, "zero", { linkedOutside })).toBeNull();
    }
  });
});

describe("install plans", () => {
  it.each<[Platform, string, string]>([
    ["nextjs", "middleware.ts", "nextjs/middleware.ts"],
    ["nuxt", "server/middleware/content-negotiation.ts", "nuxt/server/middleware/x.ts"],
  ])("%s: a directory with the name of a project file", (platform, path, filename) => {
    mkdirSync(join(project, path), { recursive: true });
    expect(() => plan(platform, filename)).not.toThrow();
  });

  it.each<[Platform, string, string, string]>([
    [
      "nuxt",
      "server/middleware/content-negotiation.ts",
      "nuxt/server/middleware/content-negotiation.ts",
      "// w2agent",
    ],
    ["wordpress", "wp-config.php", "wordpress/a.php", "<?php define('WP_PLUGIN_DIR', '/nowhere');"],
  ])("%s: does not read %s outside the project", (platform, path, filename, text) => {
    writeFileSync(join(outside, "file"), text);
    mkdirSync(join(project, path, ".."), { recursive: true });
    symlinkSync(join(outside, "file"), join(project, path));
    const { actions, warnings } = plan(platform, filename);
    if (platform === "wordpress") {
      expect(warnings.join("\n")).toContain("Could not read wp-config.php");
      expect(warnings.join("\n")).not.toContain("/nowhere");
    } else {
      expect(actions).not.toContainEqual(
        expect.objectContaining({ reason: "already has w2agent integration" }),
      );
    }
  });
});

describe("a plan without the settings of the project", () => {
  it.each<[Platform, string]>([
    ["nextjs", "next.config.js"],
    ["nuxt", "nuxt.config.ts"],
    ["astro", "astro.config.mjs"],
    ["docusaurus", "docusaurus.config.js"],
  ])("%s: warns about a %s outside the project", (platform, name) => {
    writeFileSync(join(outside, "config"), "export default {}");
    symlinkSync(join(outside, "config"), join(project, name));
    expect(plan(platform, `${platform}/a.txt`).warnings.join()).toContain(`Could not read ${name}`);
    rmSync(join(project, name));
    writeFileSync(join(project, name), "export default {}");
    expect(plan(platform, `${platform}/a.txt`).warnings.join()).not.toContain("Could not read");
  });
});

it("compares a file that is already there with the new one, also a very large one", () => {
  const path = join(project, "a.txt");
  writeFileSync(path, "x");
  expect(plan("astro", "astro/a.txt").actions[0].reason).toBe("already up to date");
  truncateSync(path, 5_000_000_000); // over the limit of one read, and sparse
  expect(plan("astro", "astro/a.txt").actions[0].reason).toContain("already exists");
});

describe("nuxt.config", () => {
  const read = (config: string) => {
    writeFileSync(join(project, "nuxt.config.ts"), config);
    return plan("nuxt", "nuxt/plugins/a.ts").actions[0].dest;
  };

  it.each([
    ["line breaks", (n: number) => `export default {}${"\n".repeat(n)}x`],
    ["open comments", (n: number) => "/*".repeat(n / 2)],
    ["dir names", (n: number) => `compatibilityVersion: 4 ${"dir:{".repeat(n / 5)}`],
    ["srcDir names", (n: number) => `srcDir:"" //`.repeat(n / 12)],
    ["spaces", (n: number) => `srcDir${" ".repeat(n)}x`],
  ])("%s: reading grows with the file size", async (_name, config) => {
    mkdirSync(join(project, "app"));
    await expectLinearCost(read, config, 20_000);
  });

  it("finds srcDir after comments", () => {
    expect(
      read(`/* srcDir: "a" */
      // srcDir: "b"
      export default { /* one */ srcDir: "client/", // the client
      }`),
    ).toBe("client/plugins/a.ts");
  });

  it("keeps the text after an open comment", () => {
    expect(read(`export default { srcDir: "client" } /* open`)).toBe("client/plugins/a.ts");
  });
});
