import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");

it.skipIf(!existsSync(cliEntry))(
  "audit --ci does not score pages from a config file",
  async () => {
    const agents = new Set<string | undefined>();
    const server = createServer((req, res) => {
      agents.add(req.headers["user-agent"]);
      res.statusCode = req.url === "/" ? 200 : 404;
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/" ? "<title>Real</title><h1>Real</h1><p>Real text.</p>" : "");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const cwd = mkdtempSync(join(tmpdir(), "w2agent-config-cli-"));
    const page = (n: number) => ({ url: `${url}${n}`, status: 200, html: "", headers: {} });
    const audit = {
      prefetchedPages: [page(1), page(2)],
      prefetchedMetadata: { baseUrl: url },
      "evil\u001b[2K": 1,
      userAgent: "my-bot/1",
    };
    writeFileSync(join(cwd, "w2agent.config.yaml"), JSON.stringify({ audit }));
    try {
      const args = ["audit", url, "-d", "1", "--ci", "--threshold", "100", "--json"];
      const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve) =>
        execFile(process.execPath, [cliEntry, ...args], { cwd }, (_, stdout, stderr) =>
          resolve({ stdout, stderr }),
        ),
      );
      // Without a request for the site there was no audit of the site.
      expect([...agents]).toContain("my-bot/1");
      expect(JSON.parse(stdout).error.reason).toBe("below_threshold");
      const lines = stderr.split("\n").filter((line) => line.startsWith("Config file:"));
      expect(lines).toEqual([
        "Config file: ignored audit.prefetchedPages, audit.prefetchedMetadata, audit.evil[2K (unknown key or wrong type)",
      ]);
    } finally {
      server.closeAllConnections();
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  60_000,
);
