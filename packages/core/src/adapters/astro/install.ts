import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { GeneratedFile } from "../../generate/types.js";
import { guardInstallActions, willWrite } from "../../install/guard.js";
import { readProjectFile } from "../../install/project-file.js";
import type { InstallAction, InstallPlan } from "../../install/types.js";

type AstroOutputMode = "static" | "server" | "hybrid" | "unknown";

interface AstroLayout {
  outputMode: AstroOutputMode;
  configFile: string | null;
  hasExistingPublicLlms: boolean;
  hasExistingBuildScript: boolean;
  hasExistingIntegration: boolean;
}

export function detectAstroLayout(projectDir: string): AstroLayout {
  let configFile: string | null = null;
  for (const name of ["astro.config.mjs", "astro.config.ts", "astro.config.js"]) {
    if (existsSync(join(projectDir, name))) {
      configFile = name;
      break;
    }
  }

  let outputMode: AstroOutputMode = "static";
  if (configFile) {
    const content = readProjectFile(projectDir, configFile);
    if (content === null) {
      outputMode = "unknown";
    } else if (/output\s*:\s*["']server["']/.test(content)) {
      outputMode = "server";
    } else if (/output\s*:\s*["']hybrid["']/.test(content)) {
      outputMode = "hybrid";
    }
  } else {
    outputMode = "unknown";
  }

  return {
    outputMode,
    configFile,
    hasExistingPublicLlms: existsSync(join(projectDir, "public", "llms.txt")),
    hasExistingBuildScript: existsSync(join(projectDir, "w2agent-build.mjs")),
    hasExistingIntegration: existsSync(join(projectDir, "w2agent-integration.mjs")),
  };
}

export function resolveAstroInstall(files: GeneratedFile[], projectDir: string): InstallPlan {
  const layout = detectAstroLayout(projectDir);
  const actions: InstallAction[] = [];
  const warnings: string[] = [];
  const postInstallSteps: string[] = [];

  if (!layout.configFile) {
    warnings.push("Could not detect astro.config — proceeding with public/ files only.");
  }

  const isSSR = layout.outputMode === "server" || layout.outputMode === "hybrid";
  const prefix = "astro/";
  const platformFiles = files.filter((f) => f.filename.startsWith(prefix));

  for (const file of platformFiles) {
    const relPath = file.filename.slice(prefix.length);
    const baseName = relPath.split("/").pop() || relPath;

    if (baseName === "INSTALL.md") continue;

    // SSR endpoints — only install in server/hybrid mode
    if (relPath.startsWith("src/pages/")) {
      if (!isSSR) {
        actions.push({
          type: "skip",
          dest: relPath,
          reason: "static output mode — SSR endpoints not applicable",
        });
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Public files
    if (relPath.startsWith("public/")) {
      if (relPath === "public/llms.txt" && layout.hasExistingPublicLlms) {
        actions.push({ type: "skip", dest: relPath, reason: "file already exists" });
        warnings.push("Existing public/llms.txt found — skipping.");
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Integration plugin
    if (baseName === "w2agent-integration.mjs") {
      if (layout.hasExistingIntegration) {
        actions.push({ type: "skip", dest: relPath, reason: "already exists" });
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    // Build script
    if (baseName === "w2agent-build.mjs") {
      if (layout.hasExistingBuildScript) {
        actions.push({ type: "skip", dest: relPath, reason: "already exists" });
        continue;
      }
      actions.push({ type: "write", dest: relPath, content: file.content });
      continue;
    }

    actions.push({ type: "write", dest: relPath, content: file.content });
  }

  const guarded = guardInstallActions(actions, projectDir);
  warnings.push(...guarded.warnings);
  const seeds = ["llms.txt", "llms-full.txt"].filter((name) => {
    if (willWrite(guarded.actions, `public/${name}`)) return true;
    const seed = platformFiles.find((f) => f.filename === `${prefix}public/${name}`);
    const current = join(projectDir, "public", name);
    try {
      const stat = statSync(current);
      return (
        seed !== undefined &&
        stat.isFile() &&
        stat.size === Buffer.byteLength(seed.content) &&
        readFileSync(current, "utf-8") === seed.content
      );
    } catch {
      return false;
    }
  });
  const seedList = seeds.map((name) => `public/${name}`).join(" and ");
  const plural = seeds.length === 2;
  if (willWrite(guarded.actions, "w2agent-integration.mjs")) {
    const option = plural ? "{ overwrite: true }" : `{ overwrite: ${JSON.stringify(seeds)} }`;
    postInstallSteps.push(
      seeds.length > 0
        ? `Add w2agent integration to your astro.config: integrations: [w2agentIntegration(${option})]. ${seedList} ${plural ? "are w2agent seeds" : "is a w2agent seed"}, so overwrite lets each build refresh ${plural ? "them" : "it"}. A file you already had stays as it is.`
        : "Add w2agent integration to your astro.config: integrations: [w2agentIntegration()]",
    );
  }
  if (willWrite(guarded.actions, "w2agent-build.mjs")) {
    const alternative = willWrite(guarded.actions, "w2agent-integration.mjs")
      ? " This is an alternative to the w2agentIntegration() step above (use one, not both, or the site is crawled twice per build): the plugin is the default and writes into the build output; the script is for CI setups that need the files in public/."
      : "";
    const flag =
      seeds.length === 2 ? " --overwrite" : seeds.length === 1 ? ` --overwrite=${seeds[0]}` : "";
    const refresh =
      seeds.length > 0
        ? ` The flag lets each run refresh the w2agent ${plural ? "seeds" : "seed"} in public/; the script keeps any other file already there.`
        : " The script keeps files already in public/ and writes only the missing ones.";
    postInstallSteps.push(
      `Add \`"prebuild": "node w2agent-build.mjs${flag}"\` to your package.json scripts (it must run before the build so files land in public/).${refresh}${alternative} Needs the w2agent CLI installed in this project: run \`npm install -D w2agent\`.`,
    );
  }
  if (willWrite(guarded.actions, "src/components/WebMcpScript.astro")) {
    postInstallSteps.push(
      'Import the WebMCP component in your layout (`import WebMcpScript from "../components/WebMcpScript.astro";`, adjust the path to your layout) and render `<WebMcpScript />` inside `<body>`. The file is at src/components/WebMcpScript.astro.',
    );
  }

  return { platform: "astro", actions: guarded.actions, warnings, postInstallSteps };
}
