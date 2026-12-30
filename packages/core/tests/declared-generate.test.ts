import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/adapters/index.js";
import { runGenerate } from "../src/generate/engine.js";
import type { GenerateFormat } from "../src/generate/types.js";

const SITE = "https://example.test";
const DECLARED = "https://api.other.test/openapi.json";
const FORMATS: GenerateFormat[] = [
  "llms-txt",
  "full",
  "markdown",
  "robots-txt",
  "schema-org",
  "agent-card",
  "faq",
  "mcp-server",
  "skill-md",
  "webmcp",
  "openclaw",
  "agents-md",
];
const HOME = `<html><head><title>My Site</title></head><body><h1>Home</h1><p>Some words about the site.</p><form action="/search"><input name="q" aria-label="Search"></form></body></html>`;

const spec = (server?: string) =>
  JSON.stringify({
    openapi: "3.1.0",
    info: { title: "API", version: "1" },
    ...(server ? { servers: [{ url: server }] } : {}),
    paths: { "/pets": { get: { operationId: "listPets", summary: "List pets" } } },
  });

async function generate(
  routes: Record<string, { body: string; type: string; url?: string }>,
  link?: string,
): Promise<{ files: Map<string, string>; requests: string[] }> {
  const requests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    requests.push(url);
    const route = routes[url];
    if (!route) return new Response("", { status: 404 });
    const headers: Record<string, string> = { "content-type": route.type };
    if (link && url === `${SITE}/`) headers.link = link;
    const response = new Response(route.body, { headers });
    // The address after redirects.
    return Object.defineProperty(response, "url", { value: route.url ?? url });
  });
  const { files } = await runGenerate(`${SITE}/`, { maxPages: 1, formats: FORMATS });
  return { files: new Map(files.map((f) => [f.filename, f.content])), requests };
}

const home = { [`${SITE}/`]: { body: HOME, type: "text/html" } };
const json = (body: string) => ({ body, type: "application/json" });

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("generate and a declared API file", () => {
  it("writes the same files when the site declares a file on another host", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const plain = await generate(home);
    const declared = await generate(
      {
        ...home,
        [`${SITE}/.well-known/api-catalog`]: {
          body: JSON.stringify({
            linkset: [{ anchor: `${SITE}/api`, "service-desc": [{ href: DECLARED }] }],
          }),
          type: "application/linkset+json",
        },
        [DECLARED]: json(spec("https://api.other.test")),
      },
      `<${DECLARED}>; rel="service-desc"`,
    );
    expect(declared.requests).toContain(DECLARED);
    expect(plain.files.size).toBeGreaterThan(5);
    expect([...declared.files]).toEqual([...plain.files]);
  });

  it("uses an own file whose server is the www. host", async () => {
    const { files } = await generate({
      ...home,
      [`${SITE}/openapi.json`]: json(spec("https://www.example.test")),
    });
    const code = [...files.values()].join("\n");
    expect(code).toContain('const _path = "/pets";');
    expect(code).toContain('let _url = "https://www.example.test" + _path;');
  });

  const WWW = "https://www.example.test/openapi.json";
  const requestLines = (files: Map<string, string>) => [
    ...new Set([...files.values()].join("\n").match(/let _url = .*/g)),
  ];

  it.each([
    ["/v1", "https://www.example.test/v1"],
    [undefined, "https://www.example.test"],
  ])("calls www. for a linked www. file with the server %s", async (server, origin) => {
    const { files } = await generate({
      [`${SITE}/`]: { body: `${HOME}<a href="${WWW}">API</a>`, type: "text/html" },
      [WWW]: json(spec(server)),
    });
    expect(requestLines(files)).toEqual([`let _url = "${origin}" + _path;`]);
  });

  it.each([
    ["/v1", "https://www.example.test/v1"],
    [undefined, "https://www.example.test"],
  ])("calls www. after a redirect to it, with the server %s", async (server, origin) => {
    const { files } = await generate({
      ...home,
      [`${SITE}/openapi.json`]: { ...json(spec(server)), url: WWW },
    });
    expect(requestLines(files)).toEqual([`let _url = "${origin}" + _path;`]);
  });

  it.each([
    ["/v1", `${SITE}/v1`],
    [undefined, SITE],
  ])("calls the audited origin for its own file with the server %s", async (server, origin) => {
    const { files } = await generate({ ...home, [`${SITE}/openapi.json`]: json(spec(server)) });
    expect(requestLines(files)).toEqual([`let _url = "${origin}" + _path;`]);
  });
});
