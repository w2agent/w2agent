// Finds install recommendations that a user cannot follow: a w2agent package that the release
// does not publish. Shared by the core, CLI and agent-surfaces tests.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const readText = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

/** Names of the packages that .github/workflows/publish.yml packs. */
export function publishedPackages(workflow = readText(".github/workflows/publish.yml")) {
  const active = workflow.replace(/^\s*#.*$/gm, "");
  const dirs = [...active.matchAll(/cd (?:packages\/|\.\.\/)([\w-]+) && pnpm pack\b/g)].map(
    (m) => m[1],
  );
  return new Set(dirs.map((dir) => JSON.parse(readText(`packages/${dir}/package.json`)).name));
}

// Each pattern captures the text that holds the install targets.
const INSTALLS = [
  // npm, pnpm, yarn, bun: flags (with a value) may come before the verb.
  /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:--?[\w-]+(?:[= ](?!(?:install|i|add)\b)[^\s`;&|-][^\s`;&|]*)?|global)\s+)*(?:install|i|add)(?![\w-])([^`\n)&|;#]*)/g,
  /\b(?:astro(?:@[\w.-]+)?\s+add|(?:nuxi|nuxt)(?:@[\w.-]+)?\s+module\s+add)(?![\w-])([^`\n)&|;#]*)/g,
  // Run a package directly: only the first non-flag word is the package.
  /\b(?:npx|bunx|(?:pnpm|yarn)\s+dlx)\s+(?:-[^\s`]*\s+)*([^\s`)&|;#]+)/g,
];

/** Install commands whose target is a w2agent package or path that is not published. */
export function installProblems(text, published = publishedPackages()) {
  const problems = [];
  const joined = text.replace(/\\\r?\n/g, " ");
  for (const pattern of INSTALLS) {
    for (const [command, args] of joined.matchAll(pattern)) {
      for (const raw of args.split(/\s+/)) {
        const target = raw.replace(/^["'(]+|["'.,:]+$/g, "");
        // A tarball the reader packed from a checkout installs without the registry.
        if (!/w2agent/i.test(target) || target.endsWith(".tgz")) continue;
        if (!published.has(target.replace(/(?<=.)@[^@/]*$/, ""))) problems.push(command.trim());
      }
    }
  }
  return problems;
}

/**
 * For text that w2agent generates or prints: also rejects any mention of an unpublished
 * @w2agent package, a tarball install, and a claim that the CLI is not on npm.
 */
export function outputProblems(text, published = publishedPackages()) {
  const problems = installProblems(text, published);
  for (const [name] of text.matchAll(/@w2agent\/[a-z0-9-]+/gi)) {
    if (!published.has(name)) problems.push(`names ${name}`);
  }
  // Join wrapped sentences: comment prefixes and "a " +\n "b" string concatenation.
  const flat = text
    .replace(/["'`]\s*\+\s*\r?\n\s*["'`]/g, "")
    .replace(/\r?\n[ \t]*(?:\*|\/\/|#|>)?[ \t]*/g, " ");
  const claim = flat.match(
    /not (?:yet )?(?:published (?:on|to) npm|on npm)|build it from the w2agent repo|w2agent-[\w.-]*\.tgz/i,
  );
  if (claim) problems.push(`says "${claim[0]}"`);
  return problems;
}
