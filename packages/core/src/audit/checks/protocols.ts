import { Buffer } from "node:buffer";
import type { HtmlNode, HtmlQuery, HtmlSelection } from "../../shared/dom.js";
import { guardedFetch, type IsAllowedTarget, readBodyCapped } from "../../shared/fetcher.js";
import { isCodeScript, parsePage, scriptText } from "../../shared/html-parser.js";
import { pageFact } from "../../shared/page-facts.js";
import { DECLARE_API_FIX_SNIPPET, describeDeclaredOpenapi } from "../shared/declared.js";
import { DetailRows } from "../shared/detail-rows.js";
import { parseJsonObject } from "../shared/json.js";
import type { Check } from "../types.js";
import { AI_CATALOG_FIX_SNIPPET } from "./discovery.js";

const MCP_DISCOVERY_FIX_SNIPPET = `# Only if this site already runs an MCP server that the audit did not find: declare it.
# The server must answer the MCP handshake, or ask for a login (401 with an OAuth Bearer challenge).
# The entry "url" is the server card; the card's remotes[].url is the server.
# A server outside your domain counts only when "identifier" is urn:air:<your domain>:<name>.
${AI_CATALOG_FIX_SNIPPET}`;

export const mcpDiscovery: Check = {
  id: "mcp-discovery",
  name: "MCP endpoint",
  category: "agent-protocols",
  weight: 1.5,
  severity: "info",
  run: (_pages, metadata) => {
    const base = {
      id: "mcp-discovery" as const,
      name: "MCP endpoint",
      category: "agent-protocols" as const,
      maxScore: 100,
      weight: 1.5,
      severity: "info" as const,
    };

    const endpoint = metadata.mcpEndpoint;
    if (endpoint === undefined && metadata.mcpUnchecked) {
      const { url, reason } = metadata.mcpUnchecked;
      return {
        ...base,
        status: "error",
        score: 0,
        message: `Unmeasured — no MCP endpoint found, but ${url} ${reason}`,
      };
    }
    if (endpoint === undefined) {
      return {
        ...base,
        status: "fail",
        score: 0,
        message:
          "No MCP endpoint found (tried homepage links, /mcp, mcp.<domain> and the AI Catalog)",
        fixSnippet: MCP_DISCOVERY_FIX_SNIPPET,
      };
    }
    const init = metadata.mcpInit;
    const declared = metadata.declared?.mcp;
    const where = declared ? ` at ${new URL(endpoint).host}, declared in the AI Catalog` : "";
    const details = declared
      ? `Endpoint: ${endpoint}\nDeclared by: ${declared.claimedBy.replace(/[\p{Cc}\u2028\u2029]/gu, " ").slice(0, 200)}`
      : `Endpoint: ${endpoint}`;
    if (init?.transport === "http+sse") {
      return {
        ...base,
        status: "partial",
        score: 50,
        message: `MCP endpoint uses the deprecated HTTP+SSE transport${where}`,
        details: init.status === 401 ? `${details} → 401` : details,
      };
    }
    if (init?.status === 401) {
      return {
        ...base,
        status: "pass",
        score: 75,
        message: `MCP endpoint requires auth (401 — OAuth or other auth expected)${where}`,
        details: `${details} → 401`,
      };
    }
    const server = init?.serverInfo;
    return {
      ...base,
      status: "pass",
      score: 100,
      message: `${server ? `MCP server found: ${server.name}` : "MCP server found"}${where}`,
      details: server ? `${details}\nServer: ${server.name} v${server.version || "?"}` : details,
    };
  },
};

// OpenAPI / Swagger links and human-labeled API entry points (e.g. "API reference")
const API_LINK_TEXT =
  /\b(rest|graphql)\s+api\b|\bapi\s+(reference|docs?|documentation|explorer)\b/i;

/** Nested links repeat their text, up to the whole page for each. */
const MAX_LINK_TEXT = 10_000;

const apiReferences = pageFact((_page, { $, links }) => {
  const found = links.filter(
    ({ href, text }) =>
      href.includes("openapi") ||
      href.includes("swagger") ||
      href.includes("api-docs") ||
      href.includes("graphql") ||
      API_LINK_TEXT.test(text.slice(0, MAX_LINK_TEXT)),
  );
  return found.length + ($('link[rel="api"]').length > 0 ? 1 : 0);
});

export const apiEndpoints: Check = {
  id: "api-endpoints",
  name: "Discoverable API endpoints",
  category: "agent-protocols",
  weight: 1,
  severity: "info",
  run: (pages, metadata) => {
    let indicators = 0;
    for (const page of pages) indicators += apiReferences(page);
    const declared = metadata.declared?.openapi;

    const score = indicators > 0 || declared ? 100 : 0;

    return {
      id: "api-endpoints",
      name: "Discoverable API endpoints",
      category: "agent-protocols",
      status: score > 0 ? "pass" : "fail",
      score,
      maxScore: 100,
      weight: 1,
      fixSnippet: score > 0 ? undefined : DECLARE_API_FIX_SNIPPET,
      message:
        indicators > 0
          ? `Found ${indicators} API endpoint reference(s)`
          : declared
            ? `API endpoints: ${describeDeclaredOpenapi(declared)}`
            : "No discoverable API endpoints (OpenAPI, GraphQL, etc.)",
      severity: "info",
    };
  },
};

/** Reads a fact of a node once. Broken markup can nest hundreds of forms around the same inputs. */
function oncePerNode<T>(read: (node: HtmlNode) => T): (node: HtmlNode) => T {
  const known = new Map<HtmlNode, T>();
  return (node) => {
    let value = known.get(node);
    if (value === undefined) {
      value = read(node);
      known.set(node, value);
    }
    return value;
  };
}

const formCounts = pageFact((_page, { $ }) => {
  const forms = $("form");
  const labelled = new Set(
    $("label[for]")
      .toArray()
      .map((label) => $(label).attr("for")),
  );
  const isWellStructured = oncePerNode((input) => {
    const $input = $(input);
    const type = $input.attr("type");
    if (type === "hidden" || type === "submit") return true;

    if (!$input.attr("name")) return false;
    if ($input.attr("aria-label") || $input.attr("aria-labelledby")) return true;
    const id = $input.attr("id");
    return id ? labelled.has(id) : $input.closest("label").length > 0;
  });

  let wellStructured = 0;
  forms.each((_, form) => {
    const inputs = $(form).find("input, select, textarea").toArray();
    if (inputs.every(isWellStructured)) wellStructured++;
  });
  return { total: forms.length, wellStructured };
});

export const formsStructured: Check = {
  id: "forms-structured",
  name: "Structured forms",
  category: "agent-protocols",
  weight: 1,
  severity: "info",
  run: (pages) => {
    let totalForms = 0;
    let wellStructuredForms = 0;

    for (const page of pages) {
      const { total, wellStructured } = formCounts(page);
      totalForms += total;
      wellStructuredForms += wellStructured;
    }

    if (totalForms === 0) {
      return {
        id: "forms-structured",
        name: "Structured forms",
        category: "agent-protocols",
        status: "skip",
        score: 100,
        maxScore: 100,
        weight: 1,
        message: "No forms found (not applicable)",
        severity: "info",
      };
    }

    const score = Math.round((wellStructuredForms / totalForms) * 100);

    return {
      id: "forms-structured",
      name: "Structured forms",
      category: "agent-protocols",
      status: score >= 80 ? "pass" : score > 0 ? "partial" : "fail",
      score,
      maxScore: 100,
      weight: 1,
      message: `${wellStructuredForms}/${totalForms} forms have proper labels and names`,
      severity: score < 50 ? "warning" : "info",
    };
  },
};

const UCP_VERSION_RE = /^\d{4}-\d{2}-\d{2}$/;

function isNonEmptyObjectOfArrays(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.values(value);
  return entries.length > 0 && entries.every(Array.isArray);
}

function ucpProblems(raw: string | undefined): string[] {
  if (raw === undefined) return ["No UCP (Universal Commerce Protocol) profile found"];
  const ucp = parseJsonObject(raw)?.ucp;
  if (ucp === null || typeof ucp !== "object" || Array.isArray(ucp)) {
    return ["/.well-known/ucp is not a JSON object with a top-level `ucp` object"];
  }
  const { version, services, payment_handlers } = ucp as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof version !== "string" || !UCP_VERSION_RE.test(version)) {
    problems.push("`ucp.version` is missing or not a YYYY-MM-DD date");
  }
  if (!isNonEmptyObjectOfArrays(services)) {
    problems.push("`ucp.services` is missing, empty, or has non-array values");
  }
  if (!isNonEmptyObjectOfArrays(payment_handlers)) {
    problems.push("`ucp.payment_handlers` is missing, empty, or has non-array values");
  }
  return problems;
}

export const wellKnownUcp: Check = {
  id: "well-known-ucp",
  name: "/.well-known/ucp",
  category: "agent-protocols",
  weight: 0.5,
  severity: "info",
  run: (_pages, metadata) => {
    const problems = ucpProblems(metadata.wellKnown.ucp);
    const valid = problems.length === 0;

    return {
      id: "well-known-ucp",
      name: "/.well-known/ucp",
      category: "agent-protocols",
      status: valid ? "pass" : "fail",
      score: valid ? 100 : 0,
      maxScore: 100,
      weight: 0.5,
      message: valid
        ? "UCP profile found with version, services, and payment handlers"
        : problems.join("; "),
      severity: "info",
    };
  },
};

const hasActionSchema = pageFact((_page, { jsonLd }) =>
  jsonLd.some((ld) => {
    const obj = ld as Record<string, unknown>;
    return (
      obj?.potentialAction !== undefined ||
      obj?.["@type"] === "SearchAction" ||
      obj?.["@type"] === "OrderAction"
    );
  }),
);

export const actionSchemas: Check = {
  id: "action-schemas",
  name: "Action schemas",
  category: "agent-protocols",
  weight: 1,
  severity: "info",
  run: (pages) => {
    let pagesWithActions = 0;

    for (const page of pages) {
      if (hasActionSchema(page)) pagesWithActions++;
    }

    const score = pagesWithActions > 0 ? Math.min(100, pagesWithActions * 33) : 0;

    return {
      id: "action-schemas",
      name: "Action schemas",
      category: "agent-protocols",
      status: score > 0 ? "pass" : "fail",
      score,
      maxScore: 100,
      weight: 1,
      message:
        pagesWithActions > 0
          ? `${pagesWithActions} page(s) have machine-readable action schemas`
          : "No action schemas found (SearchAction, OrderAction, etc.)",
      severity: "info",
    };
  },
};

const NON_FIELD_INPUT_TYPES = new Set(["hidden", "submit", "button", "reset", "image"]);
const SEARCH_FIELD_NAMES = new Set(["q", "query", "s"]);

type FormKind = "task" | "search" | "login" | "newsletter";

function lowerAttr($el: HtmlSelection, name: string, fallback = ""): string {
  return ($el.attr(name) ?? fallback).trim().toLowerCase();
}

function classifyForm(
  $: HtmlQuery,
  $form: HtmlSelection,
  inputType: (input: HtmlNode) => string,
): FormKind {
  const inputs = $form.find("input").toArray();

  if (
    lowerAttr($form, "role") === "search" ||
    $form.closest("search").length > 0 ||
    inputs.some((input) => inputType(input) === "search")
  ) {
    return "search";
  }
  if (inputs.some((input) => inputType(input) === "password")) return "login";

  const fieldInputs = inputs.filter((input) => !NON_FIELD_INPUT_TYPES.has(inputType(input)));
  const fieldCount = fieldInputs.length + $form.find("select, textarea").length;
  if (fieldCount !== 1 || fieldInputs.length !== 1) return "task";
  const type = inputType(fieldInputs[0]);
  if (type === "text" && SEARCH_FIELD_NAMES.has(lowerAttr($(fieldInputs[0]), "name")))
    return "search";
  if (type === "email") return "newsletter";
  return "task";
}

const toolForms = pageFact((page, { $ }) => {
  let plainTasks = 0;
  const tools = new DetailRows();
  const inputType = oncePerNode((input) => lowerAttr($(input), "type", "text") || "text");
  $("form").each((_, form) => {
    const $form = $(form);
    const toolname = $form.attr("toolname");
    if (toolname) {
      tools.add(`${page.url}: <form toolname="${toolname}">`);
    } else if (classifyForm($, $form, inputType) === "task") {
      plainTasks++;
    }
  });
  return { plainTasks, tools };
});

export const webmcpDeclarative: Check = {
  id: "webmcp-declarative",
  name: "WebMCP declarative API",
  category: "agent-protocols",
  weight: 0,
  severity: "info",
  tracked: true,
  run: (pages) => {
    let plainTaskForms = 0;
    const toolRows = new DetailRows();

    for (const page of pages) {
      const { plainTasks, tools } = toolForms(page);
      plainTaskForms += plainTasks;
      toolRows.addAll(tools);
    }

    const base = {
      id: "webmcp-declarative" as const,
      name: "WebMCP declarative API",
      category: "agent-protocols" as const,
      maxScore: 100,
      weight: 0,
      severity: "info" as const,
      tracked: true,
      fixSnippet: `<form toolname="searchFlights" tooldescription="Search available flights" toolautosubmit>
  <input type="text" name="origin" toolparamdescription="IATA airport code for departure" />
  <input type="text" name="destination" toolparamdescription="IATA airport code for arrival" />
</form>`,
    };

    if (toolRows.count === 0) {
      return {
        ...base,
        status: "skip",
        score: 0,
        message: "No WebMCP form tool declarations found",
      };
    }

    const toolFormCount = toolRows.count;
    return {
      ...base,
      status: "pass",
      score: 100,
      message: `${toolFormCount}/${plainTaskForms + toolFormCount} task forms declare WebMCP tools`,
      details: toolRows.join("\n"),
    };
  },
};

const WEBMCP_SCRIPT_PATTERN =
  /\b(?:document|navigator)\s*\??\.\s*modelContext\b|\[\s*["'`]modelContext["'`]\s*\]|\bmodelContext\s*\??\.\s*registerTool\b/;
// The current draft registers on `window.toolManager`. `registerTool` must be called on that global,
// on a name assigned from it (minified code does this), or on a bare `toolManager`. Each `\s*` has a
// token on both sides: two in a row would be quadratic on a long run of spaces.
const TOOL_MANAGER_GLOBAL =
  /(?<![\w$.])(?:window|self|globalThis)\s*(?:\??\.\s*toolManager\b|(?:\?\.\s*)?\[\s*["'`]toolManager["'`]\s*\])/
    .source;
const GLOBAL_REGISTER_PATTERN = new RegExp(`${TOOL_MANAGER_GLOBAL}\\s*\\??\\.\\s*registerTool\\b`);
// `name = <up to 120 characters> window.toolManager`. The gap stops at `;`, `,` and another
// assignment, so that a comma chain gives the nearest name. The `=` of a comparison stays in the gap;
// its two forms exclude each other, so a run of `=` cannot make the match backtrack.
const TOOL_MANAGER_ALIAS_PATTERN = new RegExp(
  `(?<![\\w$.#])([A-Za-z_$][\\w$]{0,63})\\s*=(?![=>])(?:[^;,=]|(?<=[!=<>])=|(?<![!=<>])=(?==)){0,120}?${TOOL_MANAGER_GLOBAL}`,
  "g",
);
const MAX_TOOL_MANAGER_ALIASES = 32;
const NAMED_REGISTER_PATTERN = /(?<![\w$.#])([A-Za-z_$][\w$]{0,63})\s*\??\.\s*registerTool\b/g;
// A bare name only: `this.toolManager` or `app.toolManager` is the object of another library.
const BARE_TOOL_MANAGER_PATTERN =
  /toolManager(?<![\w$#.]toolManager|\.\s{1,64}toolManager)\s*\??\.\s*registerTool\b/;

function registersOnAlias(code: string): boolean {
  const aliases = new Set<string>();
  for (const [, name] of code.matchAll(TOOL_MANAGER_ALIAS_PATTERN)) {
    aliases.add(name);
    if (aliases.size >= MAX_TOOL_MANAGER_ALIASES) break;
  }
  if (aliases.size === 0) return false;
  for (const [, name] of code.matchAll(NAMED_REGISTER_PATTERN)) {
    if (aliases.has(name)) return true;
  }
  return false;
}

function hasWebmcpCode(code: string): boolean {
  return (
    WEBMCP_SCRIPT_PATTERN.test(code) ||
    BARE_TOOL_MANAGER_PATTERN.test(code) ||
    GLOBAL_REGISTER_PATTERN.test(code) ||
    registersOnAlias(code)
  );
}

const MAX_EXTERNAL_SCRIPTS = 5;
const MAX_SCRIPT_BYTES = 256 * 1024;
const SCRIPT_TIMEOUT_MS = 5000;
const OT_HEADER_BYTES = 1 + 64 + 4;
const WEBMCP_OT_FEATURE = /webmcp|modelcontext/i;

function originTrialFeature(token: string): string | undefined {
  const buf = Buffer.from(token.trim(), "base64");
  if (buf.length < OT_HEADER_BYTES) return undefined;
  const length = buf.readUInt32BE(OT_HEADER_BYTES - 4);
  if (OT_HEADER_BYTES + length > buf.length) return undefined;
  try {
    const payload: unknown = JSON.parse(
      buf.subarray(OT_HEADER_BYTES, OT_HEADER_BYTES + length).toString("utf8"),
    );
    const feature = (payload as Record<string, unknown> | null)?.feature;
    return typeof feature === "string" && WEBMCP_OT_FEATURE.test(feature) ? feature : undefined;
  } catch {
    return undefined;
  }
}

const SCRIPT_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SCRIPT_REDIRECTS = 3;

function isSiteScript(url: URL, base: URL): boolean {
  const stripWww = (host: string) => host.replace(/^www\./, "");
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.protocol === base.protocol &&
    url.port === base.port &&
    stripWww(url.hostname) === stripWww(base.hostname)
  );
}

async function scriptHasWebmcp(
  url: string,
  site: URL,
  isAllowedTarget?: IsAllowedTarget,
): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(SCRIPT_TIMEOUT_MS);
    let current = url;
    let res = await guardedFetch(current, { redirect: "manual", signal }, isAllowedTarget);
    for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get("location");
      if (!SCRIPT_REDIRECT_STATUSES.has(res.status) || location === null) return false;
      if (hops >= MAX_SCRIPT_REDIRECTS) return false;
      const next = new URL(location, current);
      if (!isSiteScript(next, site)) return false;
      next.hash = "";
      current = next.href;
      res = await guardedFetch(current, { redirect: "manual", signal }, isAllowedTarget);
    }
    const declared = Number(res.headers.get("content-length"));
    if (res.status < 200 || res.status >= 300 || declared > MAX_SCRIPT_BYTES) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    return hasWebmcpCode(await readBodyCapped(res, MAX_SCRIPT_BYTES));
  } catch {
    return false;
  }
}

/** Different script URLs of one page that are looked at. Few of them are fetched. */
const MAX_PAGE_SCRIPTS = 1_000;

const webmcpScripts = pageFact((page, { $ }) => {
  const inline = $("script:not([src])")
    .toArray()
    .some((script) => {
      const code = scriptText(script);
      return isCodeScript($(script).attr("type"), code) && hasWebmcpCode(code);
    });
  const trials = new DetailRows();
  $("meta[http-equiv][content]").each((_, meta) => {
    const $meta = $(meta);
    if (lowerAttr($meta, "http-equiv") !== "origin-trial") return;
    const feature = originTrialFeature($meta.attr("content") ?? "");
    if (feature) trials.add(`origin-trial token for ${feature} on ${page.url}`);
  });
  const sources = new Set(
    $("script[src]")
      .toArray()
      .map((script) => $(script).attr("src") ?? ""),
  );
  return {
    inline,
    trials,
    base: $("base[href]").first().attr("href"),
    external: [...sources].slice(0, MAX_PAGE_SCRIPTS),
  };
});

export const webmcpImperative: Check = {
  id: "webmcp-imperative",
  name: "WebMCP imperative API",
  category: "agent-protocols",
  weight: 0,
  severity: "info",
  tracked: true,
  run: async (pages, metadata, ctx) => {
    const found = new DetailRows();
    const trials = new DetailRows();
    const externalScripts = new Set<string>();
    let siteBase: URL | undefined;
    try {
      siteBase = new URL(metadata.baseUrl);
    } catch {}

    for (const page of pages) {
      const scripts = webmcpScripts(page);
      if (scripts.inline) found.add(`inline script on ${page.url}`);
      trials.addAll(scripts.trials);

      if (!siteBase || externalScripts.size >= MAX_EXTERNAL_SCRIPTS) continue;
      let scriptBase: URL;
      try {
        scriptBase = new URL(page.url);
      } catch {
        continue;
      }
      try {
        scriptBase = new URL(scripts.base ?? page.url, page.url);
      } catch {}
      for (const external of scripts.external) {
        try {
          const src = new URL(external, scriptBase);
          if (!isSiteScript(src, siteBase) || externalScripts.has(src.href)) continue;
          externalScripts.add(src.href);
          if (externalScripts.size >= MAX_EXTERNAL_SCRIPTS) break;
        } catch {}
      }
    }

    if (found.count === 0 && siteBase) {
      const site = siteBase;
      const scripts = [...externalScripts];
      const hits = await Promise.all(
        scripts.map((url) => scriptHasWebmcp(url, site, ctx?.isAllowedTarget)),
      );
      scripts.forEach((url, i) => {
        if (hits[i]) found.add(`script ${url}`);
      });
    }

    const base = {
      id: "webmcp-imperative" as const,
      name: "WebMCP imperative API",
      category: "agent-protocols" as const,
      maxScore: 100,
      weight: 0,
      severity: "info" as const,
      tracked: true,
      fixSnippet: `// Browsers with the earlier trial API use document.modelContext, whose tool takes description and inputSchema at the top level.
window.toolManager?.registerTool({
  name: "addToCart",
  naturalLanguageProperties: {
    description: "Add a product to the shopping cart",
    inputSchema: {
      type: "object",
      properties: {
        productId: { type: "string", description: "Product ID" },
        quantity: { type: "number", description: "Quantity to add" },
      },
      required: ["productId"],
    },
    outputSchema: {
      type: "object",
      properties: { added: { type: "boolean", description: "Whether the product was added" } },
    },
  },
  async execute(args) { /* implementation */ },
});`,
    };

    if (found.count === 0 && trials.count === 0) {
      return {
        ...base,
        status: "skip",
        score: 0,
        message: "No WebMCP tool registration (window.toolManager or document.modelContext) found",
      };
    }

    const details = [found, trials].filter((rows) => rows.count > 0).map((rows) => rows.join("\n"));
    if (found.count === 0) details.push("origin-trial token only, no registration code found");
    return {
      ...base,
      status: "pass",
      score: 100,
      message:
        found.count > 0
          ? `WebMCP tool registration code found in ${found.count} place(s)`
          : "WebMCP origin-trial token found (no registration code found)",
      details: details.join("\n"),
    };
  },
};

export const protocolChecks: Check[] = [
  mcpDiscovery,
  apiEndpoints,
  formsStructured,
  wellKnownUcp,
  actionSchemas,
  webmcpDeclarative,
  webmcpImperative,
];
