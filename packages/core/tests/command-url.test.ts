import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateAstroIntegration } from "../src/adapters/astro/templates.js";
import { generateDocusaurusIntegration } from "../src/adapters/docusaurus/templates.js";
import { generateNextjsIntegration } from "../src/adapters/nextjs/templates.js";
import { generateNuxtIntegration } from "../src/adapters/nuxt/templates.js";
import { generateShopifyIntegration } from "../src/adapters/shopify/templates.js";
import { generateWpPlugin } from "../src/adapters/wordpress/templates.js";
import type { GeneratedFile } from "../src/generate/types.js";
import { COMMAND_URL_PLACEHOLDER, commandUrl } from "../src/shared/command-url.js";

// The URL parser accepts every one of these as a host.
const HOSTILE_URLS = [
  "https://a&calc&b.test",
  "https://a'b.test",
  'https://a"b.test',
  'https://a"+injected.run(1)+"b.test',
  "https://a$(id).test",
  "https://a`id`.test",
  "https://a;id;b.test",
  "https://a(b).test",
  "https://a!b.test",
  "https://a*b.test",
  "https://a,b.test",
  "https://a{b,c}.test",
];

describe("commandUrl", () => {
  it.each([
    "https://example.com",
    "https://example.com/",
    "http://localhost:3000",
    "https://my_site.example/docs/v1.2/a-b",
  ])("keeps %s", (url) => expect(commandUrl(url)).toBe(url));

  it.each([
    ["https://münchen.example", "https://xn--mnchen-3ya.example"],
    ["HTTPS://Example.com", "https://example.com"],
  ])("writes %s as %s", (url, shown) => expect(commandUrl(url)).toBe(shown));

  it.each([
    ...HOSTILE_URLS,
    "https://user:secret@example.com",
    "https://example.com/w2a_example-key",
    "https://example.com/w2a_\texample-key",
    "https://user%40example.com",
    "https://john:12/secret@example.com",
    "https:\\\\user:secret\\example.com",
    "https://example.com/?a=1&b=2",
    "https://example.com/%PATH%",
    "https://example.com/a b",
    "https://example.com/#x",
    "https://[::1]:3000",
    "https://example.com\n",
    "ftp://example.com",
    "javascript:alert(1)",
    "--install",
    "example.com",
    "",
  ])("replaces %j", (url) => {
    // A line break at the end is dropped by the URL parser.
    const expected = url === "https://example.com\n" ? "https://example.com" : undefined;
    expect(commandUrl(url)).toBe(expected ?? COMMAND_URL_PLACEHOLDER);
  });
});

const LLMS = "# Site\n";
const generators: [string, (url: string) => GeneratedFile[]][] = [
  ["astro", (url) => generateAstroIntegration(LLMS, LLMS, undefined, url)],
  ["docusaurus", (url) => generateDocusaurusIntegration(LLMS, undefined, url)],
  ["nextjs", (url) => generateNextjsIntegration(LLMS, LLMS, undefined, url)],
  ["nuxt", (url) => generateNuxtIntegration(LLMS, LLMS, undefined, url)],
  ["shopify", (url) => generateShopifyIntegration(LLMS, [], url)],
  ["wordpress", (url) => generateWpPlugin(LLMS, undefined, url)],
];

const COMMAND = /npx (?:--no -- )?w2agent [^`\n\\]*/g;

function syntaxErrors(file: GeneratedFile): string[] {
  const { diagnostics } = ts.transpileModule(file.content, {
    fileName: file.filename.replace(/\.mjs$/, ".js"),
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return (diagnostics ?? []).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

/** The calls in a file, so that a host which left its string literal shows up as code. */
function calledNames(content: string): string[] {
  const calls: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) calls.push(node.getText());
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("file.ts", content, ts.ScriptTarget.ES2022, true));
  return calls;
}

describe.each(generators)("%s files for a hostile host", (_name, generate) => {
  it.each(HOSTILE_URLS)("%s", (url) => {
    const host = new URL(url).hostname;
    let commands = 0;
    for (const file of generate(url)) {
      for (const [command] of file.content.matchAll(COMMAND)) {
        commands++;
        expect(command, file.filename).not.toContain(url);
        expect(command, file.filename).not.toContain(host);
      }
      if (/\.(?:ts|tsx|mjs|js)$/.test(file.filename)) {
        expect(syntaxErrors(file), file.filename).toEqual([]);
        expect(calledNames(file.content)).not.toContain("injected.run(1)");
      }
    }
    expect(commands).toBeGreaterThan(0);
  });

  it("names an ordinary site in its commands", () => {
    const text = generate("https://example.com")
      .map((file) => file.content)
      .join("\n");
    expect(text).toMatch(/w2agent (?:generate|integrate) https:\/\/example\.com[ `]/);
  });
});

describe("the shell blocks of the generated notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "w2agent-command-"));
  const npx = join(dir, "npx");
  writeFileSync(npx, '#!/bin/sh\nprintf "[%s]" "$@"\nprintf "\\n"\n');
  chmodSync(npx, 0o755);
  const shells = ["sh", "bash", "zsh"].filter((s) => !spawnSync(s, ["-c", "true"]).error);

  it.each(shells)("%s passes one plain URL to the CLI", (shell) => {
    for (const url of [...HOSTILE_URLS, "https://example.com"]) {
      for (const [, generate] of generators) {
        for (const file of generate(url).filter((f) => f.filename.endsWith("INSTALL.md"))) {
          for (const [, block] of file.content.matchAll(/```bash\n([\s\S]*?)```/g)) {
            execFileSync(shell, ["-n", "-c", block.replace(/<[a-z-]+>/g, "x")]);
          }
          for (const [command] of file.content.matchAll(COMMAND)) {
            if (command.includes("<") || !command.includes("http")) continue;
            const out = execFileSync(shell, ["-c", command], {
              encoding: "utf-8",
              env: { PATH: `${dir}:/usr/bin:/bin` },
            });
            expect(out).toContain(`[${commandUrl(url)}]`);
          }
        }
      }
    }
  });
});

describe("the WordPress admin page", () => {
  const plugin = generateWpPlugin(LLMS, undefined, "https://example.com").find((f) =>
    f.filename.endsWith("w2agent-plugin.php"),
  )?.content as string;

  it("filters and escapes the site URL in its command", () => {
    expect(plugin).toContain(
      "npx w2agent audit <?php echo esc_html(w2agent_site_command_url(home_url())); ?></code>",
    );
    expect(plugin).toContain(`: '${COMMAND_URL_PLACEHOLDER}';`);
  });

  it("accepts the same URLs as commandUrl", () => {
    const pattern = new RegExp(plugin.match(/\$safe = '#(.*)#D';/)?.[1] as string);
    for (const url of HOSTILE_URLS) expect(pattern.test(url), url).toBe(false);
    for (const url of [
      "https://u:p@localhost",
      "https://a.test/?a&b",
      "ftp://a.test",
      "a.test\n",
    ]) {
      expect(pattern.test(url), url).toBe(false);
    }
    for (const url of ["https://example.com", "http://localhost:8080/blog", "https://a_b.test/"]) {
      expect(pattern.test(url), url).toBe(true);
    }
  });
});
