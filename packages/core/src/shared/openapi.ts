import type {
  AuditOptions,
  OpenAPIEndpoint,
  OpenAPIParameter,
  OpenAPIRequestBody,
  ParsedOpenAPISpec,
} from "../audit/types.js";
import { fetchText } from "./fetcher.js";
import { trimTrailingSlashes } from "./strings.js";
import { isOriginAllowed, isPrivateHost, isSameWebsite } from "./url-policy.js";

export interface OpenAPIOriginPolicy {
  baseUrl?: string;
  allowedHosts?: string[];
}

export const OPENAPI_PROBE_PATHS = [
  "/openapi.json",
  "/swagger.json",
  "/.well-known/openapi",
  "/api-docs",
  "/api/docs",
  "/v3/api-docs",
  "/v2/api-docs",
  "/swagger/v1/swagger.json",
  "/swagger/doc.json",
  "/api/v3/openapi.json",
  "/api/openapi.json",
  "/api/swagger.json",
  "/spec.json",
  "/api-docs.json",
  "/docs/openapi.json",
];

/** Links from the homepage are fetched one after the other, so a page of links must not set the cost. */
const MAX_LINK_CANDIDATES = 50;
const LINK_CANDIDATES_BUDGET_MS = 60_000;

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

const MAX_ENDPOINTS = 200;
/** JSON bytes of the text of all endpoints. References let every endpoint repeat one large schema. */
const MAX_ENDPOINT_DATA = 4_000_000;
const MAX_REF_DEPTH = 5;
/** JSON Schema has seven types. A longer list is read again for every reference to it. */
const MAX_TYPES = 7;

/** An OpenAPI file or a page of the website, which can also be its `www.` host. */
function isAllowedForSite(url: string, baseUrl: string, allowedHosts?: string[]): boolean {
  if (isOriginAllowed(url, baseUrl, allowedHosts)) return true;
  try {
    const parsed = new URL(url);
    return !isPrivateHost(parsed.hostname) && isSameWebsite(parsed, new URL(baseUrl));
  } catch {
    return false;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The number of operations in an OpenAPI document. 0 for any other value. */
function countOperations(json: unknown): number {
  if (!isObject(json)) return 0;
  const { openapi, swagger, paths } = json;
  if (![openapi, swagger].some((version) => typeof version === "string" && version)) return 0;
  if (!isObject(paths)) return 0;
  let count = 0;
  for (const [path, item] of Object.entries(paths)) {
    if (!path.startsWith("/") || !isObject(item)) continue;
    count += HTTP_METHODS.filter((method) => isObject(item[method])).length;
  }
  return count;
}

/**
 * The start of a cut JSON object as far as it is complete, with its open brackets closed.
 * The cut is after a bracket or before a comma, so no value is left half read.
 */
export function completeJsonPrefix(text: string): string | null {
  if (!/^\s*\{/.test(text)) return null;
  const closers: string[] = [];
  let inString = false;
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i++;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      closers.push(char === "{" ? "}" : "]");
      end = i + 1;
    } else if (char === "}" || char === "]") {
      if (closers.pop() !== char) return null;
      end = i + 1;
      // The document has ended. Other text after it means that the file is not JSON.
      if (closers.length === 0) return /\S/.test(text.slice(end)) ? null : text;
    } else if (char === ",") {
      end = i;
    }
  }
  return text.slice(0, end) + closers.reverse().join("");
}

/**
 * Judges a file that a website declares as its API description. It counts only with at least one
 * operation. Not `parseOpenAPISpec`: its limits and its server rule are for generators.
 */
export function readDeclaredOpenapi(
  text: string,
  truncated: boolean,
): { operations: number | null; partial: boolean } | null {
  try {
    const json = truncated ? completeJsonPrefix(text) : text;
    const operations = json === null ? 0 : countOperations(JSON.parse(json));
    if (operations === 0) return null;
    return { operations: truncated ? null : operations, partial: truncated };
  } catch {
    return null;
  }
}

function extractOpenAPILinksFromHTML(html: string, baseUrl: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const hrefRegex = /href=["']([^"']+)["']/gi;
  const keywords = /openapi|swagger|api-docs|api\/docs|spec\.json/i;
  let match: RegExpExecArray | null = null;
  while ((match = hrefRegex.exec(html)) !== null) {
    const raw = match[1];
    if (!keywords.test(raw)) continue;
    try {
      const resolved = new URL(raw, baseUrl).href;
      if (!seen.has(resolved)) {
        seen.add(resolved);
        urls.push(resolved);
      }
    } catch {
      // skip malformed URLs
    }
  }
  return urls;
}

function extractSwaggerUISpecUrl(html: string, pageUrl: string): string | null {
  if (!html.includes("swagger-ui") && !html.includes("SwaggerUIBundle")) return null;
  const match = html.match(/["']?url["']?\s*[:=]\s*["']([^"']+)["']/);
  if (!match) return null;
  const raw = match[1];
  try {
    return new URL(raw, pageUrl).href;
  } catch {
    return null;
  }
}

/**
 * `parseOpenAPISpec` for a file that discovery fetched. When the `www.` twin of the website
 * delivered it, a relative or missing server means that host, so it is made absolute.
 */
function parseDeliveredSpec(
  json: unknown,
  specUrl: string,
  deliveredUrl: string,
  policy: OpenAPIOriginPolicy & { baseUrl: string },
): ParsedOpenAPISpec | null {
  const spec = parseOpenAPISpec(json, specUrl, policy);
  if (!spec || (spec.serverUrl && URL.canParse(spec.serverUrl))) return spec;
  const delivered = new URL(deliveredUrl);
  const site = new URL(policy.baseUrl);
  if (delivered.origin === site.origin || !isSameWebsite(delivered, site)) return spec;
  const serverUrl = resolveOpenapiServerUrl(
    new URL(spec.serverUrl ?? "/", delivered).href,
    policy.baseUrl,
    policy.allowedHosts,
  );
  return serverUrl ? { ...spec, serverUrl } : null;
}

export async function probeOpenAPIPaths(
  baseUrl: string,
  options: Pick<
    AuditOptions,
    "timeout" | "userAgent" | "allowedOffOriginHosts" | "isAllowedTarget"
  >,
  htmlHints?: { homepageHtml?: string },
): Promise<ParsedOpenAPISpec | null> {
  const swaggerUISpecUrls: string[] = [];
  const policy = { baseUrl, allowedHosts: options.allowedOffOriginHosts };
  let withoutEndpoints: ParsedOpenAPISpec | null = null;
  /** A file with endpoints ends the search. The first one without is the result if none has. */
  const read = (json: unknown, specUrl: string, deliveredUrl = specUrl) => {
    const spec = parseDeliveredSpec(json, specUrl, deliveredUrl, policy);
    if (spec?.endpoints.length) return spec;
    withoutEndpoints ??= spec;
    return null;
  };

  const results = await Promise.all(
    OPENAPI_PROBE_PATHS.map(async (path) => {
      const url = `${baseUrl}${path}`;
      const result = await fetchText(url, options);
      if (!result || result.status !== 200) return null;
      try {
        const json = JSON.parse(result.text);
        if (!json.openapi && !json.swagger) return null;
        return { json, url, deliveredUrl: result.url };
      } catch {
        // JSON parse failed — check if it's Swagger UI HTML with embedded spec URL
        const specUrl = extractSwaggerUISpecUrl(result.text, url);
        if (specUrl && isAllowedForSite(specUrl, baseUrl, options.allowedOffOriginHosts)) {
          swaggerUISpecUrls.push(specUrl);
        }
        return null;
      }
    }),
  );

  // One at a time: a site can answer every path with the same large file.
  for (const result of results) {
    if (!result) continue;
    try {
      const spec = read(result.json, result.url, result.deliveredUrl);
      if (spec) return spec;
    } catch {}
  }

  // Phase 1b: follow Swagger UI extracted URLs
  const swaggerDeadline = Date.now() + LINK_CANDIDATES_BUDGET_MS;
  for (const specUrl of new Set(swaggerUISpecUrls)) {
    if (Date.now() > swaggerDeadline) break;
    const result = await fetchText(specUrl, options);
    if (!result || result.status !== 200) continue;
    try {
      const json = JSON.parse(result.text);
      if (!json.openapi && !json.swagger) continue;
      const spec = read(json, specUrl, result.url);
      if (spec) return spec;
    } catch {}
  }

  // Phase 2: scan homepage HTML for OpenAPI/Swagger links
  if (htmlHints?.homepageHtml) {
    const candidateUrls = extractOpenAPILinksFromHTML(htmlHints.homepageHtml, baseUrl)
      .filter((u) => isAllowedForSite(u, baseUrl, options.allowedOffOriginHosts))
      .slice(0, MAX_LINK_CANDIDATES);
    const deadline = Date.now() + LINK_CANDIDATES_BUDGET_MS;
    for (const candidateUrl of candidateUrls) {
      if (Date.now() > deadline) break;
      const result = await fetchText(candidateUrl, options);
      if (!result || result.status !== 200) continue;
      try {
        const json = JSON.parse(result.text);
        if (!json.openapi && !json.swagger) continue;
        const spec = read(json, candidateUrl, result.url);
        if (spec) return spec;
      } catch {}
    }
  }

  return withoutEndpoints;
}

export function resolveOpenapiServerUrl(
  serverUrl: string,
  baseUrl: string,
  allowedHosts?: string[],
): string | null {
  let resolved: URL;
  let baseOrigin: string;
  try {
    resolved = new URL(serverUrl, baseUrl);
    baseOrigin = new URL(baseUrl).origin;
  } catch {
    return null;
  }
  if (
    resolved.origin !== baseOrigin &&
    !isAllowedForSite(resolved.href, baseOrigin, allowedHosts)
  ) {
    return null;
  }
  resolved.username = "";
  resolved.password = "";
  resolved.search = "";
  resolved.hash = "";
  return trimTrailingSlashes(resolved.href);
}

export function parseOpenAPISpec(
  json: unknown,
  specUrl: string,
  policy?: OpenAPIOriginPolicy,
): ParsedOpenAPISpec | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;
  const version = obj.openapi || obj.swagger;
  if (!version) return null;

  const isV2 = typeof version === "string" && version.startsWith("2");
  // The caller can have changed the document since the last call.
  resolvedRefs.delete(obj);
  const paths = obj.paths;
  if (!paths || typeof paths !== "object") return null;

  const declaredServer =
    (isV2 ? obj.basePath : (obj.servers as Array<{ url: unknown }> | undefined)?.[0]?.url) ||
    undefined;
  // Not the same as no server: the origin check below cannot read it.
  if (declaredServer !== undefined && typeof declaredServer !== "string") return null;
  const serverUrl = declaredServer;

  // Origin policy: resolve serverUrl against the site base exactly as the
  // generator will, and reject specs whose resolved URL would steer the
  // generated MCP server off-origin or to a private IP the operator didn't
  // allowlist. Validating the resolved URL (not the raw string) closes
  // parser-differential forms such as " http://host", "http:\\host", "http:host".
  if (policy?.baseUrl && serverUrl) {
    if (!resolveOpenapiServerUrl(serverUrl, policy.baseUrl, policy.allowedHosts)) return null;
  }

  const endpoints: OpenAPIEndpoint[] = [];
  let dataLeft = MAX_ENDPOINT_DATA;
  for (const [path, pathItem] of Object.entries(paths as Record<string, unknown>)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    if (!path.startsWith("/")) continue;
    for (const method of HTTP_METHODS) {
      const operation = (pathItem as Record<string, unknown>)[method];
      if (!operation) continue;
      if (endpoints.length >= MAX_ENDPOINTS || dataLeft < 0) break;

      const mergedParams = mergeParameters(
        (pathItem as Record<string, unknown>).parameters,
        (operation as Record<string, unknown>).parameters,
        obj,
      );
      const endpoint: OpenAPIEndpoint = {
        path,
        method: method.toUpperCase(),
        operationId: stringOrUndefined((operation as Record<string, unknown>).operationId),
        summary: stringOrUndefined((operation as Record<string, unknown>).summary),
        description: stringOrUndefined((operation as Record<string, unknown>).description),
        parameters: extractParameters(mergedParams, isV2),
        requestBody: extractRequestBody(
          operation as Record<string, unknown>,
          mergedParams,
          isV2,
          obj,
        ),
      };
      dataLeft -= textLength(endpoint, dataLeft);
      if (dataLeft >= 0) endpoints.push(endpoint);
    }
    if (endpoints.length >= MAX_ENDPOINTS || dataLeft < 0) break;
  }

  const info = obj.info as Record<string, unknown> | undefined;

  return {
    specUrl,
    version: String(version),
    title: stringOrUndefined(info?.title),
    description: stringOrUndefined(info?.description),
    serverUrl,
    endpoints,
  };
}

/**
 * Adds up JSON lengths, and stops at the first sum over `limit`. References can repeat one long text
 * thousands of times, so a text is only measured when it can still fit: the work stays near `limit`.
 */
function textLength(value: unknown, limit: number): number {
  if (typeof value === "string") {
    return value.length > limit ? value.length : Buffer.byteLength(JSON.stringify(value)) - 2;
  }
  if (typeof value !== "object" || value === null) return 0;
  let length = 0;
  for (const entry of Object.entries(value)) {
    for (const part of entry) {
      length += textLength(part, limit - length);
      if (length > limit) return length;
    }
  }
  return length;
}

/** Longer than any pointer that a tool writes. */
const MAX_REF_LENGTH = 2_000;
const resolvedRefs = new WeakMap<object, Map<string, Record<string, unknown>>>();

/** Thousands of parameters can share one reference, so each is followed once per call. */
function resolveRef(ref: unknown, root: Record<string, unknown>): Record<string, unknown> {
  if (typeof ref !== "string" || ref.length > MAX_REF_LENGTH) return {};
  let known = resolvedRefs.get(root);
  if (!known) {
    known = new Map();
    resolvedRefs.set(root, known);
  }
  let value = known.get(ref);
  if (!value) {
    value = followRef(ref, root);
    known.set(ref, value);
  }
  return value;
}

function followRef(ref: string, root: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > MAX_REF_DEPTH) return {};
  if (!ref.startsWith("#/")) return {};
  const parts = ref.slice(2).split("/");
  let current: unknown = root;
  for (const part of parts) {
    current = (current as Record<string, unknown>)?.[part];
    if (current === undefined) return {};
  }
  const cur = current as Record<string, unknown> | undefined;
  if (typeof cur?.$ref === "string") {
    return cur.$ref.length > MAX_REF_LENGTH ? {} : followRef(cur.$ref, root, depth + 1);
  }
  return cur ?? {};
}

function maybeResolve(obj: unknown, root: Record<string, unknown>): Record<string, unknown> {
  if (obj && typeof obj === "object" && "$ref" in obj) {
    return resolveRef((obj as Record<string, unknown>).$ref, root);
  }
  return (obj as Record<string, unknown>) ?? {};
}

function mergeParameters(
  pathLevel: unknown,
  operationLevel: unknown,
  root: Record<string, unknown>,
): Record<string, unknown>[] {
  const merged = new Map<string, Record<string, unknown>>();
  const unkeyed: Record<string, unknown>[] = [];
  // One long key per object, not one per use of it.
  const keys = new Map<Record<string, unknown>, string>();
  for (const list of [pathLevel, operationLevel]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const p = maybeResolve(raw, root);
      if (typeof p.name === "string" && typeof p.in === "string") {
        const key = keys.get(p) ?? `${p.in}\0${p.name}`;
        keys.set(p, key);
        merged.set(key, p);
      } else {
        unkeyed.push(p);
      }
    }
  }
  return [...merged.values(), ...unkeyed];
}

function extractParameters(
  resolved: Record<string, unknown>[],
  _isV2: boolean,
): OpenAPIParameter[] {
  return resolved
    .filter((p) => typeof p.name === "string" && typeof p.in === "string" && p.in !== "body")
    .map((p) => {
      const type = typeOrUndefined(
        p.type || (p.schema as Record<string, unknown> | undefined)?.type,
      );
      const collection = isArrayType(type) ? arrayCollection(p, _isV2) : undefined;
      return {
        name: p.name as string,
        in: p.in as OpenAPIParameter["in"],
        type,
        required: !!p.required,
        description: stringOrUndefined(p.description),
        ...(collection ? { collection } : {}),
      };
    });
}

function isArrayType(type: unknown): boolean {
  return Array.isArray(type) ? type.includes("array") : type === "array";
}

// How a query or path array is written on the wire, from the spec's own declaration.
function arrayCollection(
  p: Record<string, unknown>,
  isV2: boolean,
): OpenAPIParameter["collection"] | undefined {
  if (p.in !== "query" && p.in !== "path") return undefined;
  const inPath = p.in === "path";
  if (isV2) {
    const cf = p.collectionFormat;
    if (cf === "multi") return inPath ? "csv" : "multi";
    return cf === "ssv" || cf === "tsv" || cf === "pipes" ? cf : "csv";
  }
  const style = p.style ?? (inPath ? "simple" : "form");
  if (inPath) return "csv";
  if (style === "spaceDelimited" || style === "pipeDelimited") {
    if (p.explode === true) return "multi";
    return style === "spaceDelimited" ? "ssv" : "pipes";
  }
  if (style === "form") return (p.explode ?? true) === false ? "csv" : "multi";
  return "multi";
}

function extractRequestBody(
  operation: Record<string, unknown>,
  resolvedParams: Record<string, unknown>[],
  isV2: boolean,
  root: Record<string, unknown>,
): OpenAPIRequestBody | undefined {
  if (isV2) {
    const bodyParam = resolvedParams.find((p) => p.in === "body");
    if (!bodyParam) return undefined;
    const schema = maybeResolve(bodyParam.schema || {}, root);
    return {
      contentType: "application/json",
      required: !!bodyParam.required,
      properties: extractSchemaProperties(schema, root),
    };
  }

  const reqBody = maybeResolve(operation.requestBody, root);
  if (!reqBody || Object.keys(reqBody).length === 0) return undefined;
  const content = reqBody.content as Record<string, unknown> | undefined;
  if (!content) return undefined;
  const contentType = Object.keys(content)[0];
  if (!contentType) return undefined;
  const schema = maybeResolve(
    (content[contentType] as Record<string, unknown>)?.schema || {},
    root,
  );
  return {
    contentType,
    required: !!reqBody.required,
    properties: extractSchemaProperties(schema, root),
  };
}

function extractSchemaProperties(
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
): Record<string, { type?: string; description?: string }> {
  const props: Record<string, { type?: string; description?: string }> = {};
  if (!schema?.properties) return props;
  for (const [key, val] of Object.entries(schema.properties as Record<string, unknown>)) {
    const resolved = maybeResolve(val, root);
    props[key] = {
      type: typeOrUndefined(resolved?.type),
      description: stringOrUndefined(resolved?.description),
    };
  }
  return props;
}

/** OpenAPI 3.1 also allows a list of types, which passes through as it is. */
function typeOrUndefined(value: unknown): string | undefined {
  const isList =
    Array.isArray(value) &&
    value.length <= MAX_TYPES &&
    value.every((item) => typeof item === "string");
  return isList || typeof value === "string" ? (value as string) : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
