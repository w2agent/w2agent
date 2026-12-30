import { existsSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { GeneratedFile } from "../../generate/types.js";
import { guardInstallActions, hasWrittenCopy, willWrite } from "../../install/guard.js";
import { readProjectFile } from "../../install/project-file.js";
import type { InstallAction, InstallPlan } from "../../install/types.js";

interface NuxtLayout {
  version: number | null;
  minor: number | null;
  hasServerDir: boolean;
  hasExistingRoutes: boolean;
  hasExistingMiddleware: boolean;
  hasW2agentMiddleware: boolean;
  hasExistingPublicLlms: boolean;
  hasExistingBuildScript: boolean;
}

function installedNuxtVersion(projectDir: string): { major: number; minor: number } | null {
  try {
    const pkg = JSON.parse(
      readProjectFile(projectDir, "node_modules/nuxt/package.json", { linkedOutside: true }) ?? "",
    );
    const match = String(pkg.version).match(/^(\d+)\.(\d+)/);
    return match ? { major: parseInt(match[1], 10), minor: parseInt(match[2], 10) } : null;
  } catch {
    return null;
  }
}

// Highest major a manifest range names; an exclusive `<N` bound is not counted.
function rangeMajor(range: string): number | null {
  const majors = [
    ...range
      .replace(/npm:(?:@[^/\s]+\/)?[^@\s]+@/g, "")
      .replace(/<(?!=)\s*v?\d[^\s|]*/g, "")
      .matchAll(/(?:^|[\s^~>=|v])(\d+)/g),
  ];
  return majors.length ? Math.max(...majors.map((m) => parseInt(m[1], 10))) : null;
}

export function detectNuxtLayout(projectDir: string): NuxtLayout {
  const installed = installedNuxtVersion(projectDir);
  let version: number | null = installed?.major ?? null;
  const minor: number | null = installed?.minor ?? null;
  if (version === null) {
    try {
      const pkg = JSON.parse(readProjectFile(projectDir, "package.json") ?? "");
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      const nuxtVer = deps.nuxt || deps.nuxt3;
      if (nuxtVer) version = rangeMajor(String(nuxtVer).slice(0, 1_000));
    } catch {}
  }

  const hasServerDir = existsSync(join(projectDir, "server"));
  const hasExistingRoutes =
    existsSync(join(projectDir, "server", "routes", "llms.txt.ts")) ||
    existsSync(join(projectDir, "server", "routes", "llms.txt.js"));

  const middlewarePath = "server/middleware/content-negotiation.ts";
  const hasExistingMiddleware = existsSync(join(projectDir, middlewarePath));
  const middleware = readProjectFile(projectDir, middlewarePath) ?? "";
  const hasW2agentMiddleware = middleware.includes("w2agent") || middleware.includes("llms.txt");

  const hasExistingPublicLlms = existsSync(join(projectDir, "public", "llms.txt"));
  const hasExistingBuildScript = existsSync(join(projectDir, "w2agent-build.mjs"));

  return {
    version,
    minor,
    hasServerDir,
    hasExistingRoutes,
    hasExistingMiddleware,
    hasW2agentMiddleware,
    hasExistingPublicLlms,
    hasExistingBuildScript,
  };
}

const NUXT_CONFIG_NAMES = [
  "nuxt.config.ts",
  "nuxt.config.js",
  "nuxt.config.mjs",
  "nuxt.config.mts",
];
const SRC_DIR_LITERAL =
  /srcDir\s*:\s*(?:"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`$\\\n]*)`)(?=(?:\s|\/\/[^\n]*(?=\n|$))*(?:[,}]|$))/y;
/** Each mention of a name can read the rest of the file, so only the first ones are looked at. */
const MAX_MENTIONS = 50;

/** The positions of the first matches of a global pattern. */
function mentions(text: string, pattern: RegExp): number[] {
  const found: number[] = [];
  for (const { index } of text.matchAll(pattern)) {
    found.push(index);
    if (found.length === MAX_MENTIONS) break;
  }
  return found;
}

function matchSrcDir(config: string): RegExpExecArray | null {
  for (const index of mentions(config, /\bsrcDir\b/g)) {
    SRC_DIR_LITERAL.lastIndex = index;
    const match = SRC_DIR_LITERAL.exec(config);
    if (match) return match;
  }
  return null;
}

function setsDirNames(config: string): boolean {
  return mentions(config, /\bdir\s*:\s*\{/g).some((index) => {
    const end = config.indexOf("}", index);
    const body = config.slice(index, end === -1 ? undefined : end);
    return /[^\w]["']?(?:assets|layouts|middleware|pages|plugins)["']?\s*:/.test(body);
  });
}

/** Without block comments, and without lines that are only a comment. An open comment stays. */
function stripComments(text: string): string {
  let code = "";
  let position = 0;
  for (;;) {
    const start = text.indexOf("/*", position);
    const end = start === -1 ? -1 : text.indexOf("*/", start + 2);
    if (end === -1) break;
    code += text.slice(position, start);
    position = end + 2;
  }
  return (code + text.slice(position))
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");
}

function readNuxtConfigText(projectDir: string): string {
  for (const name of NUXT_CONFIG_NAMES) {
    const text = readProjectFile(projectDir, name);
    if (text !== null) return stripComments(text);
  }
  return "";
}

// Mirrors @nuxt/schema's `srcDir` resolution. Returns the srcDir relative to the project
// ("" for the root) and a warning when nuxt.config sets srcDir with a non-literal value.
export function resolveNuxtSrcDir(
  projectDir: string,
  version: number | null,
): { dir: string; warning?: string } {
  const config = readNuxtConfigText(projectDir);
  const literal = matchSrcDir(config);
  const explicit = literal ? (literal[1] ?? literal[2] ?? literal[3]) : "";
  if (explicit) {
    const rel = relative(resolve(projectDir), resolve(projectDir, explicit));
    return { dir: rel.split(sep).join("/") };
  }
  const warning =
    !literal && /\bsrcDir\s*:/.test(config)
      ? "nuxt.config sets srcDir with a value that is not a string literal; placing the WebMCP plugin by Nuxt's default rule. Move plugins/w2agent-webmcp.client.ts into <srcDir>/plugins/ if that differs."
      : undefined;

  const major = version ?? installedNuxtVersion(projectDir)?.major ?? null;
  const nuxt4Mode =
    (major !== null && major >= 4) || /\bcompatibilityVersion\s*:\s*4\b/.test(config);
  if (!nuxt4Mode) return { dir: "", warning };

  const appDir = join(projectDir, "app");
  if (!existsSync(appDir)) return { dir: "", warning };
  let entries: string[] = [];
  try {
    entries = readdirSync(appDir);
  } catch {}
  const hasContent = entries.some(
    (name) => name !== "spa-loading-template.html" && !name.startsWith("router.options"),
  );
  if (hasContent) return { dir: "app", warning };
  const rootMarkers = ["app.vue", "App.vue", "assets", "layouts", "middleware", "pages", "plugins"];
  if (rootMarkers.some((name) => existsSync(join(projectDir, name)))) return { dir: "", warning };
  if (setsDirNames(config)) {
    const note =
      "app/ is empty and nuxt.config sets dir names, so Nuxt may be using the project root as srcDir; placing the WebMCP plugin in plugins/w2agent-webmcp.client.ts. Move it to app/plugins/ if your srcDir is app/.";
    return { dir: "", warning: warning ? `${warning} ${note}` : note };
  }
  return { dir: "app", warning };
}

export function resolveNuxtInstall(files: GeneratedFile[], projectDir: string): InstallPlan {
  const layout = detectNuxtLayout(projectDir);
  const actions: InstallAction[] = [];
  const warnings: string[] = [];
  const postInstallSteps: string[] = [];

  // Nuxt 2 not supported
  if (layout.version !== null && layout.version < 3) {
    warnings.push(
      "Nuxt 3+ required for Nitro server routes. This project appears to be Nuxt 2. Use --output mode and follow INSTALL.md.",
    );
    return { platform: "nuxt", actions, warnings, postInstallSteps };
  }

  const prefix = "nuxt/";
  const platformFiles = files.filter((f) => f.filename.startsWith(prefix));
  const mergeCopies: { dest: string; name: string }[] = [];

  for (const file of platformFiles) {
    const relPath = file.filename.slice(prefix.length);
    const baseName = relPath.split("/").pop() || relPath;

    if (baseName === "INSTALL.md") continue;

    // Server routes
    if (relPath.startsWith("server/routes/")) {
      if (
        layout.hasExistingRoutes &&
        (relPath.includes("llms.txt") || relPath.includes("llms-full.txt"))
      ) {
        actions.push({ type: "skip", dest: relPath, reason: "route already exists" });
        warnings.push(`Existing ${relPath} found — skipping.`);
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Middleware
    if (relPath.startsWith("server/middleware/")) {
      if (layout.hasW2agentMiddleware) {
        actions.push({ type: "skip", dest: relPath, reason: "already has w2agent integration" });
        continue;
      }
      if (layout.hasExistingMiddleware) {
        const mergedName = relPath.replace(/\.(ts|js)$/, ".w2agent.$1");
        actions.push({ type: "write", dest: mergedName, content: file.content });
        mergeCopies.push({ dest: mergedName, name: mergedName.split("/").pop() ?? mergedName });
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Public seed files
    if (relPath.startsWith("public/")) {
      if (relPath === "public/llms.txt" && layout.hasExistingPublicLlms) {
        actions.push({ type: "skip", dest: relPath, reason: "file already exists" });
        warnings.push("Existing public/llms.txt found — skipping seed file.");
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Build script
    if (baseName === "w2agent-build.mjs") {
      if (layout.hasExistingBuildScript) {
        actions.push({ type: "skip", dest: relPath, reason: "already exists" });
        warnings.push("Existing w2agent-build.mjs found — skipping.");
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Client plugins are only bundled from the srcDir (app/ in Nuxt 4 layouts)
    if (relPath.startsWith("plugins/")) {
      const srcDir = resolveNuxtSrcDir(projectDir, layout.version);
      if (srcDir.warning) warnings.push(srcDir.warning);
      const dest = srcDir.dir ? `${srcDir.dir}/${relPath}` : relPath;
      actions.push({ type: "write", dest, content: file.content });
      continue;
    }

    actions.push({ type: "write", dest: relPath, content: file.content });
  }

  const guarded = guardInstallActions(actions, projectDir);
  warnings.push(...guarded.warnings);
  const moduleKept = guarded.actions.find(
    (a) =>
      a.dest === "modules/w2agent.ts" && a.type === "skip" && a.reason !== "already up to date",
  );
  if (
    moduleKept &&
    guarded.actions.some((a) => a.type === "write" && a.dest.startsWith("server/routes/"))
  ) {
    warnings.push(
      "The installed routes read the llms files that modules/w2agent.ts inlines at build time. Make your existing module register a server asset named w2agent for them, or they return 404.",
    );
  }
  for (const copy of mergeCopies) {
    if (hasWrittenCopy(guarded.actions, copy.dest)) {
      warnings.push(`Existing middleware found — saved as ${copy.name}. Merge manually.`);
    }
  }

  if (
    layout.version === 3 &&
    layout.minor !== null &&
    layout.minor < 3 &&
    willWrite(guarded.actions, "modules/w2agent.ts")
  ) {
    postInstallSteps.push(
      "Nuxt 3.0 to 3.2 does not auto-register modules/. Add `modules: ['./modules/w2agent']` to nuxt.config, or /index.md returns 404.",
    );
  }

  if (willWrite(guarded.actions, "w2agent-build.mjs")) {
    postInstallSteps.push(
      'Add `"prebuild": "node w2agent-build.mjs"` to your package.json scripts (it must run before the build so files land in public/). Needs the w2agent CLI installed in this project: run `npm install -D w2agent`.',
    );
  }

  return { platform: "nuxt", actions: guarded.actions, warnings, postInstallSteps };
}
