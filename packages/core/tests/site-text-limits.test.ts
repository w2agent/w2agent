import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIT_CRAWL_PROFILE, allChecks, runAudit } from "../src/index.js";
import { excerpt } from "../src/shared/strings.js";

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

const CHECKS = allChecks.filter(({ id }) =>
  ["oauth-discovery", "well-known-agent-card"].includes(id),
);
const PAGE =
  "<!doctype html><html><head><title>T</title></head><body><h1>T</h1><p>Text.</p></body></html>";

async function auditSite(files: (origin: string) => Record<string, unknown>, fallback?: unknown) {
  const asked: string[] = [];
  let answers: Record<string, unknown> = {};
  server = createServer((req, res) => {
    const path = req.url ?? "/";
    asked.push(path);
    const body =
      path === "/" ? undefined : (answers[path] ?? (path.includes("/as-") ? fallback : undefined));
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
    } else if (body === undefined) {
      res.writeHead(404).end();
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    }
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  answers = files(origin);
  const report = await runAudit(
    origin,
    { ...AUDIT_CRAWL_PROFILE, timeout: 2000 },
    undefined,
    CHECKS,
  );
  const checks = new Map(report.categories.flatMap((c) => c.checks).map((c) => [c.id, c]));
  return { report, checks, asked };
}

it("a message that is cut has no half of a character", () => {
  expect(excerpt("a🚀b", 2)).toBe("a…");
  expect(excerpt("a🚀b", 3)).toBe("a🚀…");
});

describe("text and lists that a website controls", () => {
  it("asks ten authorization servers at most, and quotes them in short", async () => {
    const { report, asked } = await auditSite(
      (origin) => ({
        "/.well-known/oauth-protected-resource": {
          resource: `${origin}/`,
          authorization_servers: Array.from({ length: 500 }, (_, i) => `${origin}/as-${i}`),
        },
      }),
      {
        issuer: "x".repeat(200_000),
        authorization_endpoint: "https://a.test",
        token_endpoint: "https://a.test",
      },
    );
    const servers = new Set(asked.flatMap((path) => path.match(/as-\d+/) ?? []));
    expect([...servers].sort()).toEqual(Array.from({ length: 10 }, (_, i) => `as-${i}`));
    expect(JSON.stringify(report).length).toBeLessThan(200_000);
  }, 30_000);

  it("limits and cleans the message of a check", async () => {
    const { checks } = await auditSite((origin) => ({
      "/.well-known/agent-card.json": {
        name: "n\u001b[2J\n".repeat(10_000),
        description: "d",
        version: "1",
        supportedInterfaces: [
          { url: `${origin}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        ],
        capabilities: {},
        defaultInputModes: [],
        defaultOutputModes: [],
        skills: [],
      },
    }));
    const card = checks.get("well-known-agent-card");
    expect(card?.message).toContain("agent card: n");
    for (const { id, message, details } of checks.values()) {
      expect(message.length, id).toBeLessThanOrEqual(1_001);
      expect(message, id).not.toMatch(/\p{Cc}/u);
      expect(details?.length ?? 0, id).toBeLessThanOrEqual(25_001);
    }
  }, 30_000);
});
