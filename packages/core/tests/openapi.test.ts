import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ParsedOpenAPISpec } from "../src/audit/types.js";
import { generateDataFiles } from "../src/generate/mcp-server.js";
import type { GenerateContext } from "../src/generate/types.js";
import {
  completeJsonPrefix,
  OPENAPI_PROBE_PATHS,
  parseOpenAPISpec,
  probeOpenAPIPaths,
  readDeclaredOpenapi,
  resolveOpenapiServerUrl,
} from "../src/shared/openapi.js";

// --- parseOpenAPISpec ---

describe("parseOpenAPISpec", () => {
  it("parses OpenAPI 3.x spec with endpoints", () => {
    const spec = {
      openapi: "3.0.3",
      info: { title: "Pet Store", description: "A pet API" },
      servers: [{ url: "https://api.example.com" }],
      paths: {
        "/pets": {
          get: {
            operationId: "listPets",
            summary: "List pets",
            parameters: [{ name: "limit", in: "query", type: "integer", required: false }],
          },
          post: {
            operationId: "createPet",
            summary: "Create a pet",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    properties: { name: { type: "string" }, tag: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    };
    const result = parseOpenAPISpec(spec, "https://example.com/openapi.json");
    expect(result).not.toBeNull();
    expect(result?.version).toBe("3.0.3");
    expect(result?.title).toBe("Pet Store");
    expect(result?.serverUrl).toBe("https://api.example.com");
    expect(result?.endpoints).toHaveLength(2);
    expect(result?.endpoints[0].method).toBe("GET");
    expect(result?.endpoints[0].parameters).toHaveLength(1);
    expect(result?.endpoints[1].requestBody?.contentType).toBe("application/json");
    expect(result?.endpoints[1].requestBody?.properties).toHaveProperty("name");
  });

  it("parses Swagger 2.0 spec with basePath and body parameter", () => {
    const spec = {
      swagger: "2.0",
      info: { title: "Legacy API" },
      basePath: "/v1",
      paths: {
        "/users": {
          post: {
            operationId: "createUser",
            parameters: [
              {
                name: "body",
                in: "body",
                required: true,
                schema: {
                  properties: { email: { type: "string" }, name: { type: "string" } },
                },
              },
              { name: "api_key", in: "header", type: "string", required: true },
            ],
          },
        },
      },
    };
    const result = parseOpenAPISpec(spec, "https://example.com/swagger.json");
    expect(result?.version).toBe("2.0");
    expect(result?.serverUrl).toBe("/v1");
    expect(result?.endpoints[0].parameters).toHaveLength(1);
    expect(result?.endpoints[0].parameters[0].name).toBe("api_key");
    expect(result?.endpoints[0].requestBody).toBeDefined();
    expect(result?.endpoints[0].requestBody?.properties).toHaveProperty("email");
  });

  it("resolves $ref within same document", () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "Ref Test" },
      paths: {
        "/items": {
          post: {
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Item" },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Item: {
            properties: {
              id: { type: "integer" },
              name: { type: "string", description: "Item name" },
            },
          },
        },
      },
    };
    const result = parseOpenAPISpec(spec, "https://example.com/openapi.json");
    expect(result?.endpoints[0].requestBody?.properties.id.type).toBe("integer");
    expect(result?.endpoints[0].requestBody?.properties.name.description).toBe("Item name");
  });

  it("caps at 200 endpoints", () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < 250; i++) {
      paths[`/endpoint-${i}`] = { get: { operationId: `op${i}` } };
    }
    const spec = { openapi: "3.0.0", info: { title: "Big" }, paths };
    const result = parseOpenAPISpec(spec, "https://example.com/openapi.json");
    expect(result?.endpoints.length).toBe(200);
  });

  it("returns null for missing openapi/swagger key", () => {
    expect(parseOpenAPISpec({ info: { title: "Not a spec" } }, "x")).toBeNull();
  });

  it("returns null for missing paths", () => {
    expect(parseOpenAPISpec({ openapi: "3.0.0", info: {} }, "x")).toBeNull();
  });

  it("handles malformed path items gracefully", () => {
    const spec = {
      openapi: "3.0.0",
      info: { title: "Test" },
      paths: { "/ok": { get: { summary: "works" } }, "/bad": null },
    };
    const result = parseOpenAPISpec(spec, "x");
    expect(result?.endpoints).toHaveLength(1);
  });
});

// --- probeOpenAPIPaths ---

vi.mock("../src/shared/fetcher.js", () => ({
  fetchText: vi.fn(),
}));

import { fetchText } from "../src/shared/fetcher.js";

const mockFetchText = vi.mocked(fetchText);

describe("probeOpenAPIPaths", () => {
  beforeEach(() => {
    mockFetchText.mockReset();
  });

  const opts = { timeout: 5000, userAgent: "test" };

  it("returns parsed spec when valid JSON found", async () => {
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/openapi.json")) {
        return {
          text: JSON.stringify({
            openapi: "3.0.0",
            info: { title: "Test" },
            paths: { "/a": { get: {} } },
          }),
          status: 200,
        };
      }
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result).not.toBeNull();
    expect(result?.title).toBe("Test");
  });

  it("returns null when no valid spec found", async () => {
    mockFetchText.mockResolvedValue(null);
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result).toBeNull();
  });

  it("skips non-JSON responses", async () => {
    mockFetchText.mockResolvedValue({ text: "<html>Not JSON</html>", status: 200 });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result).toBeNull();
  });

  it("skips JSON without openapi/swagger key", async () => {
    mockFetchText.mockResolvedValue({ text: JSON.stringify({ data: "something" }), status: 200 });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result).toBeNull();
  });

  it("probes all 15 paths", async () => {
    mockFetchText.mockResolvedValue(null);
    await probeOpenAPIPaths("https://example.com", opts);
    expect(mockFetchText).toHaveBeenCalledTimes(15);
    for (const path of OPENAPI_PROBE_PATHS) {
      expect(mockFetchText).toHaveBeenCalledWith(`https://example.com${path}`, opts);
    }
  });

  it("extracts spec URL from Swagger UI HTML response", async () => {
    const swaggerUIHtml = `
      <html><body>
      <div id="swagger-ui"></div>
      <script>
        SwaggerUIBundle({ url: "/internal/spec.json", dom_id: '#swagger-ui' })
      </script>
      </body></html>
    `;
    const specJson = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Swagger UI Discovered" },
      paths: { "/pets": { get: {} } },
    });

    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/api-docs")) {
        return { text: swaggerUIHtml, status: 200 };
      }
      if (url.endsWith("/internal/spec.json")) {
        return { text: specJson, status: 200 };
      }
      return null;
    });

    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result).not.toBeNull();
    expect(result?.title).toBe("Swagger UI Discovered");
  });

  it("stops to follow Swagger UI URLs of a slow site", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    let followed = 0;
    mockFetchText.mockImplementation(async (url) => {
      if (url.includes("/slow/")) {
        followed++;
        now += 10_000;
        return null;
      }
      const spec = `/slow/${encodeURIComponent(new URL(url).pathname)}.json`;
      return {
        text: `<div id="swagger-ui"></div><script>SwaggerUIBundle({ url: "${spec}" })</script>`,
        status: 200,
      };
    });
    await probeOpenAPIPaths("https://example.com", opts);
    clock.mockRestore();
    expect(followed).toBe(7);
  });

  it("reads a changed document again", () => {
    const spec = {
      openapi: "3.0.0",
      paths: { "/a": { get: { parameters: [{ $ref: "#/components/parameters/p" }] } } },
      components: { parameters: { p: { name: "old", in: "query" } } },
    };
    const read = () =>
      parseOpenAPISpec(spec, "https://example.com/openapi.json")?.endpoints[0].parameters[0].name;
    expect(read()).toBe("old");
    spec.components.parameters.p = { name: "new", in: "query" };
    expect(read()).toBe("new");
  });

  it("does not follow Swagger UI URLs when direct probe succeeds", async () => {
    const swaggerUIHtml = `<html><div id="swagger-ui"></div><script>SwaggerUIBundle({ url: "/internal/spec.json" })</script></html>`;
    const specJson = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Direct" },
      paths: { "/a": { get: {} } },
    });

    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/openapi.json")) {
        return { text: specJson, status: 200 };
      }
      if (url.endsWith("/api-docs")) {
        return { text: swaggerUIHtml, status: 200 };
      }
      return null;
    });

    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result?.title).toBe("Direct");
    expect(mockFetchText).not.toHaveBeenCalledWith("https://example.com/internal/spec.json", opts);
  });

  it("detects Spring Boot spec at /v3/api-docs", async () => {
    const specJson = JSON.stringify({
      openapi: "3.0.1",
      info: { title: "Spring Boot API" },
      paths: { "/actuator/health": { get: { summary: "Health check" } } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/v3/api-docs")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result?.title).toBe("Spring Boot API");
    expect(result?.version).toBe("3.0.1");
  });

  it("detects ASP.NET spec at /swagger/v1/swagger.json", async () => {
    const specJson = JSON.stringify({
      openapi: "3.0.1",
      info: { title: "ASP.NET API" },
      paths: { "/api/values": { get: {} } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/swagger/v1/swagger.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result?.title).toBe("ASP.NET API");
  });

  it("detects httpbin-style spec at /spec.json", async () => {
    const specJson = JSON.stringify({
      swagger: "2.0",
      info: { title: "httpbin" },
      basePath: "/",
      paths: { "/get": { get: { summary: "GET request" } } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/spec.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result?.title).toBe("httpbin");
    expect(result?.version).toBe("2.0");
  });

  it("discovers spec from homepage <a> link when probes fail", async () => {
    const homepageHtml = `
      <html><body>
        <a href="/developer/openapi.json">API Documentation</a>
      </body></html>
    `;
    const specJson = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Discovered via Link" },
      paths: { "/users": { get: {} } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/developer/openapi.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts, { homepageHtml });
    expect(result?.title).toBe("Discovered via Link");
  });

  it("discovers spec from homepage <link> tag", async () => {
    const homepageHtml = `
      <html><head>
        <link rel="openapi" href="/api/v1/swagger.json" />
      </head><body></body></html>
    `;
    const specJson = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Link Tag Spec" },
      paths: { "/items": { get: {} } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/api/v1/swagger.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts, { homepageHtml });
    expect(result?.title).toBe("Link Tag Spec");
  });

  it("does not scan homepage HTML when direct probe succeeds", async () => {
    const homepageHtml = `<html><a href="/custom/openapi.json">API</a></html>`;
    const specJson = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Direct Hit" },
      paths: { "/a": { get: {} } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/openapi.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts, { homepageHtml });
    expect(result?.title).toBe("Direct Hit");
    expect(mockFetchText).not.toHaveBeenCalledWith("https://example.com/custom/openapi.json", opts);
  });

  it("returns null when no spec found even with homepage HTML", async () => {
    const homepageHtml = `<html><body><a href="/about">About</a></body></html>`;
    mockFetchText.mockResolvedValue(null);
    const result = await probeOpenAPIPaths("https://example.com", opts, { homepageHtml });
    expect(result).toBeNull();
  });

  it("ignores homepage links without API keywords", async () => {
    const homepageHtml = `<html><body><a href="/docs/guide.json">Guide</a></body></html>`;
    mockFetchText.mockResolvedValue(null);
    const result = await probeOpenAPIPaths("https://example.com", opts, { homepageHtml });
    expect(result).toBeNull();
    expect(mockFetchText).toHaveBeenCalledTimes(15);
  });

  it("extracts spec URL from Swagger UI with JSON-style config", async () => {
    const swaggerUIHtml = `
      <html><body>
      <div id="swagger-ui"></div>
      <script>
        const ui = SwaggerUIBundle({"url": "/api/v2/spec.json", "dom_id": "#swagger-ui"})
      </script>
      </body></html>
    `;
    const specJson = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "JSON Config Swagger" },
      paths: { "/test": { get: {} } },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/api-docs")) return { text: swaggerUIHtml, status: 200 };
      if (url.endsWith("/api/v2/spec.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result?.title).toBe("JSON Config Swagger");
  });

  it("detects Petstore-style spec at /api/v3/openapi.json", async () => {
    const specJson = JSON.stringify({
      openapi: "3.0.2",
      info: { title: "Petstore" },
      paths: {
        "/pet": { get: {}, post: {} },
        "/pet/{petId}": { get: {}, delete: {} },
      },
    });
    mockFetchText.mockImplementation(async (url) => {
      if (url.endsWith("/api/v3/openapi.json")) return { text: specJson, status: 200 };
      return null;
    });
    const result = await probeOpenAPIPaths("https://example.com", opts);
    expect(result?.title).toBe("Petstore");
    expect(result?.endpoints).toHaveLength(4);
  });
});

// --- generateDataFiles with OpenAPI ---

describe("generateDataFiles with OpenAPI", () => {
  const minimalContext: GenerateContext = {
    pages: [
      { url: "https://example.com", title: "Home", description: "Home page", markdown: "# Home" },
    ],
    rawPages: [],
    metadata: {
      baseUrl: "https://example.com",
      wellKnown: {},
    },
    baseUrl: "https://example.com",
  };

  it("does not include openapi.json when no openapi in metadata", () => {
    const files = generateDataFiles(minimalContext);
    expect(files.find((f) => f.filename === "mcp-server/data/openapi.json")).toBeUndefined();
  });

  it("includes openapi.json when openapi is present in metadata", () => {
    const openapi: ParsedOpenAPISpec = {
      specUrl: "https://example.com/openapi.json",
      version: "3.0.0",
      title: "Test API",
      endpoints: [{ path: "/test", method: "GET", parameters: [] }],
    };
    const ctx: GenerateContext = {
      ...minimalContext,
      metadata: { ...minimalContext.metadata, openapi },
    };
    const files = generateDataFiles(ctx);
    const openapiFile = files.find((f) => f.filename === "mcp-server/data/openapi.json");
    expect(openapiFile).toBeDefined();
    const parsed = JSON.parse(openapiFile?.content);
    expect(parsed.title).toBe("Test API");
    expect(parsed.endpoints).toHaveLength(1);
  });
});

// Security: origin policy on serverUrl — reject off-origin hosts that would
// turn the generated MCP server into an SSRF / proxy surface.
describe("parseOpenAPISpec — origin policy", () => {
  const makeSpec = (serverUrl: string) => ({
    openapi: "3.0.0",
    info: { title: "Test" },
    servers: [{ url: serverUrl }],
    paths: { "/x": { get: { operationId: "getX", parameters: [] } } },
  });

  it("drops spec when serverUrl is off-origin and not allowlisted", () => {
    const result = parseOpenAPISpec(
      makeSpec("https://attacker.example/api"),
      "https://example.com/openapi.json",
      { baseUrl: "https://example.com", allowedHosts: [] },
    );
    expect(result).toBeNull();
  });

  it("keeps spec when serverUrl is same-origin", () => {
    const result = parseOpenAPISpec(
      makeSpec("https://example.com/api"),
      "https://example.com/openapi.json",
      { baseUrl: "https://example.com" },
    );
    expect(result).not.toBeNull();
  });

  it("keeps spec when off-origin serverUrl host is allowlisted", () => {
    const result = parseOpenAPISpec(
      makeSpec("https://api.partner.com"),
      "https://example.com/openapi.json",
      { baseUrl: "https://example.com", allowedHosts: ["api.partner.com"] },
    );
    expect(result).not.toBeNull();
    expect(result?.serverUrl).toBe("https://api.partner.com");
  });

  it("drops spec whose serverUrl resolves to a private IP even if allowlisted", () => {
    const result = parseOpenAPISpec(
      makeSpec("http://169.254.169.254/meta-data"),
      "https://example.com/openapi.json",
      { baseUrl: "https://example.com", allowedHosts: ["169.254.169.254"] },
    );
    expect(result).toBeNull();
  });

  it("accepts relative serverUrl (resolves against baseUrl)", () => {
    const result = parseOpenAPISpec(makeSpec("/v1/api"), "https://example.com/openapi.json", {
      baseUrl: "https://example.com",
    });
    expect(result).not.toBeNull();
    expect(result?.serverUrl).toBe("/v1/api");
  });
});

describe("parseOpenAPISpec array serialization", () => {
  const arr = { type: "array", items: { type: "string" } };
  const parse = (spec: Record<string, unknown>) =>
    parseOpenAPISpec(spec, "https://example.com/openapi.json")?.endpoints[0].parameters;
  const swagger = (params: unknown[]) => ({
    swagger: "2.0",
    host: "api.example.com",
    paths: { "/x": { get: { operationId: "x", parameters: params } } },
  });
  const oas3 = (params: unknown[]) => ({
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.com" }],
    paths: { "/x": { get: { operationId: "x", parameters: params } } },
  });

  it("Swagger 2 defaults to csv and reads collectionFormat", () => {
    const ps = parse(
      swagger([
        { name: "a", in: "query", ...arr },
        { name: "b", in: "query", ...arr, collectionFormat: "multi" },
        { name: "c", in: "query", ...arr, collectionFormat: "pipes" },
        { name: "d", in: "query", ...arr, collectionFormat: "ssv" },
        { name: "e", in: "query", ...arr, collectionFormat: "tsv" },
        { name: "f", in: "path", required: true, ...arr, collectionFormat: "multi" },
        { name: "g", in: "query", type: "string" },
      ]),
    );
    expect(ps?.map((p) => p.collection)).toEqual([
      "csv",
      "multi",
      "pipes",
      "ssv",
      "tsv",
      "csv",
      undefined,
    ]);
  });

  it("OpenAPI 3 reads style and explode", () => {
    const ps = parse(
      oas3([
        { name: "a", in: "query", schema: arr },
        { name: "b", in: "query", explode: false, schema: arr },
        { name: "c", in: "query", style: "spaceDelimited", schema: arr },
        { name: "d", in: "query", style: "pipeDelimited", schema: arr },
        { name: "e", in: "query", style: "pipeDelimited", explode: true, schema: arr },
        { name: "f", in: "path", required: true, schema: arr },
        { name: "g", in: "query", schema: { type: ["array", "null"] } },
        { name: "h", in: "query", explode: false, schema: { type: "string" } },
      ]),
    );
    expect(ps?.map((p) => p.collection)).toEqual([
      "multi",
      "csv",
      "ssv",
      "pipes",
      "multi",
      "csv",
      "multi",
      undefined,
    ]);
  });
});

describe("parseOpenAPISpec path-item parameters", () => {
  const str = { type: "string" };
  const oas3 = (pathItem: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    openapi: "3.0.3",
    servers: [{ url: "https://api.example.com" }],
    paths: { "/items/{id}": pathItem },
    ...extra,
  });
  const swagger = (pathItem: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    swagger: "2.0",
    host: "api.example.com",
    paths: { "/items/{id}": pathItem },
    ...extra,
  });
  const endpoint = (spec: Record<string, unknown>) =>
    parseOpenAPISpec(spec, "https://example.com/openapi.json")?.endpoints[0];

  it("merges path-level parameters into every operation", () => {
    const spec = oas3({
      parameters: [
        { name: "id", in: "path", required: true, schema: str },
        { name: "lang", in: "query", schema: str },
      ],
      get: { operationId: "a", parameters: [{ name: "q", in: "query", schema: str }] },
      delete: { operationId: "b" },
    });
    const eps = parseOpenAPISpec(spec, "https://example.com/openapi.json")?.endpoints;
    expect(eps?.map((e) => e.parameters.map((p) => `${p.in}:${p.name}`).sort())).toEqual([
      ["path:id", "query:lang", "query:q"],
      ["path:id", "query:lang"],
    ]);
  });

  it("lets an operation parameter override a path-level one with the same name and location", () => {
    const ep = endpoint(
      oas3({
        parameters: [
          { name: "lang", in: "query", description: "path-level" },
          { name: "lang", in: "header", description: "path-header" },
        ],
        get: { parameters: [{ name: "lang", in: "query", description: "op-level" }] },
      }),
    );
    expect(ep?.parameters.map((p) => `${p.in}:${p.name}:${p.description}`).sort()).toEqual([
      "header:lang:path-header",
      "query:lang:op-level",
    ]);
  });

  it("resolves a $ref before keying, so a referenced path-level parameter is overridden", () => {
    const ep = endpoint(
      oas3(
        {
          parameters: [{ $ref: "#/components/parameters/Lang" }],
          get: { parameters: [{ name: "lang", in: "query", description: "op-level" }] },
        },
        {
          components: {
            parameters: { Lang: { name: "lang", in: "query", description: "from-ref" } },
          },
        },
      ),
    );
    expect(ep?.parameters).toHaveLength(1);
    expect(ep?.parameters[0].description).toBe("op-level");
  });

  it("keeps a $ref path-level parameter the operation does not redeclare", () => {
    const ep = endpoint(
      oas3(
        { parameters: [{ $ref: "#/components/parameters/Id" }], get: { operationId: "a" } },
        {
          components: {
            parameters: { Id: { name: "id", in: "path", required: true, schema: str } },
          },
        },
      ),
    );
    expect(ep?.parameters.map((p) => p.name)).toEqual(["id"]);
  });

  it("ignores a non-array path-level parameters value", () => {
    for (const bad of ["x", { name: "id", in: "path" }, 7, null]) {
      const ep = endpoint(
        oas3({
          parameters: bad,
          get: { parameters: [{ name: "q", in: "query", schema: str }] },
        }),
      );
      expect(ep?.parameters.map((p) => p.name)).toEqual(["q"]);
    }
  });

  it("reads a Swagger 2 path-level body parameter", () => {
    const ep = endpoint(
      swagger({
        parameters: [
          {
            name: "payload",
            in: "body",
            required: true,
            schema: { properties: { title: { type: "string" } } },
          },
        ],
        post: { operationId: "a" },
      }),
    );
    expect(ep?.requestBody?.required).toBe(true);
    expect(Object.keys(ep?.requestBody?.properties ?? {})).toEqual(["title"]);
    expect(ep?.parameters).toEqual([]);
  });

  it("lets an operation body parameter override a path-level body parameter", () => {
    const body = (prop: string) => ({
      name: "payload",
      in: "body",
      schema: { properties: { [prop]: { type: "string" } } },
    });
    const ep = endpoint(
      swagger({ parameters: [body("pathProp")], post: { parameters: [body("opProp")] } }),
    );
    expect(Object.keys(ep?.requestBody?.properties ?? {})).toEqual(["opProp"]);
  });
});

describe("a hostile spec", () => {
  const deep = JSON.parse(`${"[".repeat(5_000)}${"]".repeat(5_000)}`);

  it("keeps only text where text is expected", () => {
    const spec = parseOpenAPISpec(
      {
        openapi: "3.1.0",
        info: { title: deep, description: deep },
        paths: {
          "/a": {
            post: {
              parameters: [
                { name: deep, in: "query" },
                { name: "q", in: "query", description: deep, schema: { type: deep } },
                { name: "r", in: "query", schema: { type: ["string", "null"] } },
              ],
              requestBody: {
                content: {
                  "application/json": {
                    schema: { properties: { p: { type: deep, description: deep } } },
                  },
                },
              },
            },
          },
        },
      },
      "https://example.com/openapi.json",
    );
    expect(spec).toMatchObject({ title: undefined, description: undefined, serverUrl: undefined });
    const [endpoint] = spec?.endpoints ?? [];
    expect(endpoint.parameters).toEqual([
      { name: "q", in: "query", type: undefined, required: false, description: undefined },
      { name: "r", in: "query", type: ["string", "null"], required: false, description: undefined },
    ]);
    expect(endpoint.requestBody?.properties).toEqual({
      p: { type: undefined, description: undefined },
    });
  });

  it("refuses a server URL that the origin check cannot read", () => {
    const paths = { "/save": { post: {} } };
    const policy = { baseUrl: "https://example.com" };
    for (const spec of [
      { openapi: "3.0.0", servers: [{ url: ["https://other.example"] }], paths },
      { swagger: "2.0", basePath: { a: 1 }, paths },
    ]) {
      expect(parseOpenAPISpec(spec, "https://example.com/openapi.json", policy)).toBeNull();
    }
  });

  it("ignores a list of more types than JSON Schema has", () => {
    const spec = parseOpenAPISpec(
      {
        openapi: "3.1.0",
        paths: {
          "/a": {
            get: { parameters: [{ name: "q", in: "query", type: Array(8).fill("string") }] },
          },
        },
      },
      "https://example.com/openapi.json",
    );
    expect(spec?.endpoints[0].parameters[0].type).toBeUndefined();
  });

  it("does not build the text of one endpoint that repeats a schema", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 20_000 }, (_, i) => [`p${i}`, { $ref: "#/d" }]),
    );
    const spec = parseOpenAPISpec(
      {
        openapi: "3.0.0",
        d: { type: "string", description: "x".repeat(400_000) },
        paths: {
          "/a": {
            post: { requestBody: { content: { "application/json": { schema: { properties } } } } },
          },
        },
      },
      "https://example.com/openapi.json",
    );
    expect(spec?.endpoints).toEqual([]);
  });

  it("limits a schema that every endpoint shares, and keeps whole endpoints", () => {
    const post = {
      requestBody: {
        content: { "application/json": { schema: { $ref: "#/components/schemas/S" } } },
      },
    };
    const spec = parseOpenAPISpec(
      {
        openapi: "3.0.0",
        components: {
          schemas: {
            S: { properties: { a: { type: "string", description: "x".repeat(100_000) } } },
          },
        },
        paths: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`/p${i}`, { post }])),
      },
      "https://example.com/openapi.json",
    );
    expect(spec?.endpoints.length).toBe(39);
    expect(spec?.endpoints.at(-1)?.requestBody?.properties.a.description).toHaveLength(100_000);
  });
});

describe("www is the same website", () => {
  beforeEach(() => mockFetchText.mockReset());

  const opts = { timeout: 5000, userAgent: "test" };
  const spec = (server?: string) =>
    JSON.stringify({
      openapi: "3.0.0",
      ...(server ? { servers: [{ url: server }] } : {}),
      paths: { "/a": { get: {} } },
    });
  const files = (bodies: Record<string, string>) =>
    mockFetchText.mockImplementation(async (url) =>
      url in bodies ? { text: bodies[url], status: 200, contentType: "" } : null,
    );

  it.each([
    ["https://example.com", "https://www.example.com/v1"],
    ["https://www.example.com", "https://example.com/v1"],
  ])("takes the file of %s with the server %s", async (base, server) => {
    expect(resolveOpenapiServerUrl(server, base)).toBe(server);
    files({ [`${base}/openapi.json`]: spec(server) });
    expect((await probeOpenAPIPaths(base, opts))?.serverUrl).toBe(server);
  });

  it.each([
    ["https://example.com", "https://api.example.com"],
    ["https://example.com", "http://www.example.com"],
    ["https://example.com", "https://www.example.com:8443"],
    ["https://example.com", "https://www.example.org"],
    ["http://localhost", "http://www.localhost"],
  ])("refuses for %s the server %s", (base, server) => {
    expect(resolveOpenapiServerUrl(server, base)).toBeNull();
  });

  it("follows a Swagger UI address and a homepage link to www", async () => {
    const url = "https://www.example.com/openapi-v2.json";
    files({
      "https://example.com/api-docs": `<div class="swagger-ui"></div><script>x({url: "${url}"})</script>`,
      [url]: spec(),
    });
    expect((await probeOpenAPIPaths("https://example.com", opts))?.specUrl).toBe(url);
    files({ [url]: spec() });
    const found = await probeOpenAPIPaths("https://example.com", opts, {
      homepageHtml: `<a href="${url}">API</a>`,
    });
    expect(found?.specUrl).toBe(url);
  });
});

describe("readDeclaredOpenapi", () => {
  it("counts every operation, also over the limit of the parser", () => {
    const paths = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`/p${i}`, { get: {}, delete: {}, parameters: [] }]),
    );
    const text = JSON.stringify({ swagger: "2.0", host: "other.test", paths });
    expect(readDeclaredOpenapi(text, false)).toEqual({ operations: 600, partial: false });
  });

  it.each([
    "[]",
    '{"paths":{"/a":{"get":{}}}}',
    '{"openapi":3,"paths":{"/a":{"get":{}}}}',
    '{"openapi":"","paths":{"/a":{"get":{}}}}',
    '{"openapi":"3","paths":[]}',
    '{"openapi":"3","paths":{"a":{"get":{}}}}',
    '{"openapi":"3","paths":{"/a":{"get":null,"put":[],"post":"x","trace":{}}}}',
    '{"openapi":"3","paths":{"/a":null}}',
  ])("does not count %s", (text) => {
    expect(readDeclaredOpenapi(text, false)).toBeNull();
  });

  const start = '{"openapi":"3","paths":{"/a":{"get":{}}}';
  it.each([
    ["in a string", `${start},"x":"abc`],
    ["after a backslash", `${start},"x":"ab\\`],
    ["in a string with brackets and quotes", `${start},"x":"}]\\"{[`],
    ["in a key", `${start},"inf`],
    ["after a key", `${start},"info":`],
    ["in a number", `${start},"x":[1,23`],
    ["in a literal", `${start},"x":tr`],
    ["after a comma", `${start},`],
  ])("reads a file that is cut %s", (_, text) => {
    expect(readDeclaredOpenapi(text, true)).toEqual({ operations: null, partial: true });
  });

  it("closes the open brackets in the right order", () => {
    expect(completeJsonPrefix('{"a":[{"b":1},{"c":[2,3')).toBe('{"a":[{"b":1},{"c":[2]}]}');
    expect(completeJsonPrefix(' {"a":{')).toBe(' {"a":{}}');
    expect(completeJsonPrefix('<html>{"a":{')).toBeNull();
    expect(completeJsonPrefix('{"a":]')).toBeNull();
  });

  it("allows only space after the end of the document", () => {
    const file = '{"openapi":"3","paths":{"/a":{"get":{}}}}';
    expect(readDeclaredOpenapi(`${file} \n`, true)).toEqual({ operations: null, partial: true });
    for (const rest of [" not json at all", "{", ",", "}"]) {
      expect(readDeclaredOpenapi(file + rest, true)).toBeNull();
    }
  });

  it("does not count a file that is cut before its first path", () => {
    expect(readDeclaredOpenapi('{"openapi":"3","paths":{"/a', true)).toBeNull();
    expect(readDeclaredOpenapi('{"info":{},"openapi":"3', true)).toBeNull();
  });
});

describe("a file that www delivers", () => {
  beforeEach(() => mockFetchText.mockReset());

  const opts = { timeout: 5000, userAgent: "test" };
  const SITE = "https://example.com";
  const WWW = "https://www.example.com";
  const PATH = `${SITE}/openapi.json`;
  const spec = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ openapi: "3.0.0", ...extra, paths: { "/a": { get: {} } } });
  const server = (url: string) => ({ servers: [{ url }] });
  /** `delivered` is the address after redirects. */
  const answer = (text: string, delivered: string, requested = PATH) =>
    mockFetchText.mockImplementation(async (url) =>
      url === requested ? { text, status: 200, contentType: "", url: delivered } : null,
    );

  it.each([
    [server("/v1"), `${WWW}/v1`],
    [server("v1"), `${WWW}/api/v1`],
    [{}, WWW],
    [{ swagger: "2.0", openapi: undefined, basePath: "/v2/" }, `${WWW}/v2`],
    [server("https://example.com/v3/"), "https://example.com/v3/"],
  ])("reads %j against the address of the file", async (extra, serverUrl) => {
    answer(spec(extra), `${WWW}/api/openapi.json`);
    const found = await probeOpenAPIPaths(SITE, opts);
    expect(found?.serverUrl).toBe(serverUrl);
    expect(found?.specUrl).toBe(PATH);
  });

  it("also reads it from a Swagger UI page and a homepage link", async () => {
    const url = `${WWW}/openapi-v2.json`;
    const page = `<div class="swagger-ui"></div><script>x({url: "${url}"})</script>`;
    mockFetchText.mockImplementation(async (requested) => {
      const text = { [`${SITE}/api-docs`]: page, [url]: spec(server("/v1")) }[requested];
      return text ? { text, status: 200, contentType: "", url: requested } : null;
    });
    expect((await probeOpenAPIPaths(SITE, opts))?.serverUrl).toBe(`${WWW}/v1`);
    answer(spec(), url, url);
    const found = await probeOpenAPIPaths(SITE, opts, { homepageHtml: `<a href="${url}">API</a>` });
    expect(found?.serverUrl).toBe(WWW);
  });

  it("uses the address after redirects in the Swagger UI and homepage phases", async () => {
    const url = `${SITE}/openapi-v2.json`;
    const delivered = `${WWW}/openapi-v2.json`;
    const page = `<div class="swagger-ui"></div><script>x({url: "${url}"})</script>`;
    mockFetchText.mockImplementation(async (requested) => {
      if (requested === url) {
        return { text: spec(server("/v1")), status: 200, contentType: "", url: delivered };
      }
      if (requested !== `${SITE}/api-docs`) return null;
      return { text: page, status: 200, contentType: "", url: requested };
    });
    const fromPage = await probeOpenAPIPaths(SITE, opts);
    expect(fromPage).toMatchObject({ serverUrl: `${WWW}/v1`, specUrl: url });
    answer(spec(server("/v1")), delivered, url);
    const fromLink = await probeOpenAPIPaths(SITE, opts, {
      homepageHtml: `<a href="${url}">API</a>`,
    });
    expect(fromLink).toMatchObject({ serverUrl: `${WWW}/v1`, specUrl: url });
  });

  it.each([
    ["the audited origin", PATH, undefined],
    ["a host that is not the website", "https://api.other.test/openapi.json", undefined],
    ["an allowed host", "https://api.other.test/openapi.json", ["api.other.test"]],
    ["another port", "https://www.example.com:8443/openapi.json", undefined],
  ])("leaves the server as written for %s", async (_, delivered, allowedOffOriginHosts) => {
    for (const [extra, serverUrl] of [
      [server("/v1"), "/v1"],
      [{}, undefined],
    ] as const) {
      answer(spec(extra), delivered);
      const found = await probeOpenAPIPaths(SITE, { ...opts, allowedOffOriginHosts });
      expect(found?.endpoints).toHaveLength(1);
      expect(found?.serverUrl).toBe(serverUrl);
    }
  });

  it("refuses the server when the resolved address is private", async () => {
    answer(spec(), "http://www.localhost/openapi.json", "http://localhost/openapi.json");
    expect(await probeOpenAPIPaths("http://localhost", opts)).toBeNull();
  });

  it("does not change the exported parser", () => {
    const parsed = parseOpenAPISpec(JSON.parse(spec(server("/v1"))), `${WWW}/openapi.json`, {
      baseUrl: SITE,
    });
    expect(parsed?.serverUrl).toBe("/v1");
  });
});

describe("a file without use does not end the search", () => {
  beforeEach(() => mockFetchText.mockReset());

  const opts = { timeout: 5000, userAgent: "test" };
  const SITE = "https://example.com";
  const spec = (paths: object, server?: string) =>
    JSON.stringify({
      openapi: "3.0.0",
      ...(server ? { servers: [{ url: server }] } : {}),
      paths,
    });
  const good = spec({ "/a": { get: {} } });
  const empty = spec({});
  const refused = spec({ "/a": { get: {} } }, "https://api.other.test");
  const ui = `<div class="swagger-ui"></div><script>x({url: "/ui.json"})</script>`;
  const linked = `${SITE}/linked/openapi.json`;
  const search = (bodies: Record<string, string>, ...links: string[]) => {
    mockFetchText.mockImplementation(async (url) =>
      url in bodies ? { text: bodies[url], status: 200, contentType: "", url } : null,
    );
    const homepageHtml = links.map((href) => `<a href="${href}">API</a>`).join("");
    return probeOpenAPIPaths(SITE, opts, { homepageHtml });
  };

  describe.each([
    ["an empty", empty],
    ["a refused", refused],
  ])("%s file", (_, text) => {
    it.each<[string, Record<string, string>, string[]]>([
      ["at a conventional path", { [`${SITE}/openapi.json`]: text }, []],
      ["behind Swagger UI", { [`${SITE}/api-docs`]: ui, [`${SITE}/ui.json`]: text }, []],
      [
        "behind a link to www",
        { "https://www.example.com/openapi.json": text },
        ["https://www.example.com/openapi.json"],
      ],
    ])("%s", async (_, bodies, links) => {
      const found = await search({ ...bodies, [linked]: good }, ...links, linked);
      expect(found?.specUrl).toBe(linked);
    });
  });

  it("gives the first file without endpoints when no file has one", async () => {
    const found = await search(
      {
        [`${SITE}/openapi.json`]: refused,
        [`${SITE}/swagger.json`]: empty,
        [`${SITE}/spec.json`]: empty,
        [linked]: empty,
      },
      linked,
    );
    expect(found?.specUrl).toBe(`${SITE}/swagger.json`);
  });
});
