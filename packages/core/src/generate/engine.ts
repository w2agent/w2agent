import { createHash } from "node:crypto";
import { detectPlatform, getAdapter } from "../adapters/registry.js";
import { crawlSite, slowPageBudget } from "../audit/crawler.js";
import { auditError, classifyHomepage } from "../audit/errors.js";
import { withGuard } from "../audit/shared/declared.js";
import type { AuditOptions, FetchedPage } from "../audit/types.js";
import { before, isPast, pagesEnd, silentAfter } from "../shared/deadline.js";
import { fetchPage } from "../shared/fetcher.js";
import { parseHTML } from "../shared/html-parser.js";
import { readPageFacts } from "../shared/page-facts.js";
import { sortUrlsByScore } from "../shared/page-scoring.js";
import { secretParameters, withoutParameters } from "../shared/secret-parameters.js";
import { detectSiteType } from "../site-types/index.js";
import { generateAgentCard } from "./agent-card.js";
import { generateAgentsMd } from "./agents-md.js";
import { buildEcommerceArtifacts, generateProductCatalog, readProduct } from "./ecommerce.js";
import { faqReader, generateFaq } from "./faq.js";
import { htmlToMarkdown, siteBudget } from "./html-to-markdown.js";
import { generateLlmsFullTxt } from "./llms-full-txt.js";
import { extractSiteInfo, generateLlmsTxt } from "./llms-txt.js";
import {
  buildLocalBusinessArtifacts,
  generateBusinessInfoTable,
  readBusiness,
} from "./local-business.js";
import { matchesSections, yamlFrontmatter } from "./markdown-text.js";
import { generateMcpServer } from "./mcp-server.js";
import { generateRobotsTxt } from "./robots-txt.js";
import { generateSchemaOrg } from "./schema-org.js";
import { generateSkillMd, skillName } from "./skill-md.js";
import { generateOpenClawSkillMd } from "./skill-md-openclaw.js";
import type {
  GenerateContext,
  GeneratedFile,
  GenerateOptions,
  GenerateResult,
  PageMarkdown,
} from "./types.js";
import { DEFAULT_GENERATE_OPTIONS as DEFAULTS } from "./types.js";
import { generateWebMcp } from "./webmcp.js";

/** These values are written into files that a site publishes, so they must not hold credentials. */
function assertNoCredentials(option: string, value: string | undefined): void {
  if (value !== undefined && /@|%(?:25)*40|\\/i.test(value)) {
    throw new Error(
      `Invalid ${option}: it must not contain credentials. "@", "%40" and backslashes are not allowed.`,
    );
  }
}

export async function runGenerate(
  url: string,
  optionsOverride: Partial<GenerateOptions> = {},
  onProgress?: (status: string) => void,
): Promise<GenerateResult> {
  const options: GenerateOptions = { ...DEFAULTS, ...optionsOverride };
  return silentAfter(options.deadline, () => generate(url, options, onProgress));
}

async function generate(
  url: string,
  options: GenerateOptions,
  onProgress?: (status: string) => void,
): Promise<GenerateResult> {
  const start = Date.now();

  assertNoCredentials("a2aEndpoint", options.a2aEndpoint);
  assertNoCredentials("mcpEndpoint", options.mcpEndpoint);

  // Normalize URL
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    url = `https://${url}`;
  }

  // Reuse the audit crawler — it handles sitemap, robots.txt, batching
  const crawlOptions = withGuard<AuditOptions>(url, {
    maxPages: options.maxPages,
    timeout: options.timeout,
    userAgent: options.userAgent,
    verbose: false,
    ...(options.allowedOffOriginHosts
      ? { allowedOffOriginHosts: options.allowedOffOriginHosts }
      : {}),
    ...(options.isAllowedTarget ? { isAllowedTarget: options.isAllowedTarget } : {}),
    pageDeadline: options.pageDeadline,
    deadline: options.deadline,
  });

  onProgress?.("Crawling site...");
  const crawled = await crawlSite(url, crawlOptions, onProgress);
  const { metadata, totalUrlsFound } = crawled;
  let pages = crawled.pages;
  let totalPagesFound = totalUrlsFound;

  // Without any page the files would be empty templates. Only a chosen platform has files of its own.
  if (!options.platform && !pages.some((page) => page.status === 200 && page.html.trim())) {
    const error = classifyHomepage(pages[0], url);
    if (error?.kind === "timeout" || error?.kind === "unreachable") throw error;
  }

  // Fallback: if sitemap yielded no extra pages, discover via internal links
  if (pages.length <= 1 && options.maxPages > 1) {
    const baseUrl = new URL(url).origin;
    const visited = new Set(pages.map((p) => p.url));
    const linkUrls = extractInternalLinks(pages, baseUrl, visited);
    totalPagesFound = pages.length + linkUrls.length;
    const rankedLinks = sortUrlsByScore(linkUrls);
    const toFetch = rankedLinks.slice(0, options.maxPages - pages.length);

    if (toFetch.length > 0) {
      onProgress?.(`No sitemap found. Discovering ${toFetch.length} pages from links...`);
      const batchSize = 5;
      const slow = slowPageBudget(options.timeout);
      const end = pagesEnd(options);
      const outOfTime = () => (end === undefined ? slow.spent : isPast(end));
      for (let i = 0; i < toFetch.length && !outOfTime(); i += batchSize) {
        const batch = toFetch.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(async (u) => {
            const start = Date.now();
            const page = await before<FetchedPage | undefined>(
              end,
              fetchPage(u, crawlOptions),
              () => undefined,
            );
            slow.add(Date.now() - start);
            return page;
          }),
        );
        for (const page of results) {
          if (page?.status === 200 && page.html) {
            pages.push(page);
            visited.add(page.url);
          }
        }
        onProgress?.(
          `Scanned ${Math.min(i + batchSize, toFetch.length)}/${toFetch.length} pages from links...`,
        );
      }
    }
  }

  // The files are published, and the start URL can hold a login token for a preview.
  const secrets = secretParameters(url);
  if (secrets.length > 0) {
    url = withoutParameters(url, secrets);
    const known = new Set<string>();
    pages = pages
      .map((page) => ({ ...page, url: withoutParameters(page.url, secrets) }))
      // A link without the token leads to a page that was also read with it.
      .filter((page) => page.status !== 200 || (!known.has(page.url) && known.add(page.url)));
  }

  // No time is left to convert more than one page, which would look like a site of one page.
  if (isPast(options.deadline)) throw auditError("timeout", url);

  // Convert all pages to markdown (deduplicate by normalized URL)
  onProgress?.("Converting pages to markdown...");
  const seenUrls = new Set<string>();
  const uniquePages = pages.filter((page) => {
    if (page.status !== 200 || !page.html) return false;
    const normalized = page.url.replace(/\/$/, "");
    if (seenUrls.has(normalized)) return false;
    seenUrls.add(normalized);
    return true;
  });
  // Filter by sections if specified (homepage is always kept). These pages use the budget first.
  const isWanted = (page: { url: string }) => matchesSections(page.url, options.sections);
  const budget = siteBudget(uniquePages.length);
  const converted = new Map<FetchedPage, PageMarkdown>();
  const unique = new Set(uniquePages);
  const faq = faqReader();
  const read = new Set<FetchedPage>();
  for (const page of [...pages.filter(isWanted), ...pages.filter((p) => !isWanted(p))]) {
    if (read.size > 0 && isPast(options.deadline)) break;
    if (unique.has(page)) {
      converted.set(page, htmlToMarkdown(page.html, page.url, page, budget));
    }
    // Everything else that a file needs from the page, so that no generator parses it again.
    readPageFacts([page], () => {
      const parsed = parseHTML(page.html ?? "");
      faq.add(page, parsed);
      readProduct(page, parsed);
      readBusiness(page, parsed);
      return parsed;
    });
    read.add(page);
  }
  pages = pages.filter((page) => read.has(page));
  const markdownPages = uniquePages.flatMap((page) => {
    const md = converted.get(page);
    return md?.markdown.trim() ? [md] : [];
  });
  const filteredPages = markdownPages.filter(isWanted);
  const baseUrl = new URL(url).origin;
  const files: GeneratedFile[] = [];
  const sectionNames: string[] = [];

  // Generate llms.txt
  if (options.formats.includes("llms-txt")) {
    onProgress?.("Generating llms.txt...");
    const { siteName, siteDescription } = extractSiteInfo(markdownPages, baseUrl);
    const llmsTxt = generateLlmsTxt(filteredPages, {
      siteName,
      siteDescription,
      sections: options.sections,
    });

    // Extract section names from generated content
    for (const line of llmsTxt.split("\n")) {
      if (line.startsWith("## ")) {
        sectionNames.push(line.slice(3).trim());
      }
    }

    files.push(makeFile("llms.txt", llmsTxt));
  }

  // Generate llms-full.txt
  if (options.formats.includes("full")) {
    onProgress?.("Generating llms-full.txt...");
    const fullTxt = generateLlmsFullTxt(filteredPages);
    files.push(makeFile("llms-full.txt", fullTxt));
  }

  // Generate per-page markdown files
  if (options.formats.includes("markdown")) {
    onProgress?.("Generating markdown files...");
    const usedNames = new Set<string>();
    for (const page of filteredPages) {
      const filename = `${urlToFilename(page.url, usedNames)}.md`;
      const content = `${yamlFrontmatter(page)}\n\n${page.markdown}\n`;
      files.push(makeFile(`markdown/${filename}`, content));
    }
  }

  // Detect site type
  const detectedSiteType = detectSiteType(pages, metadata);
  if (detectedSiteType) {
    onProgress?.(
      `Detected site type: ${detectedSiteType.siteType} (${Math.round(detectedSiteType.confidence * 100)}% confidence)`,
    );
  }

  // Build GenerateContext for new generators
  const ctx: GenerateContext = {
    pages: filteredPages,
    rawPages: pages,
    metadata,
    baseUrl,
    startUrl: url,
    faqEntries: faq.entries,
    ...(detectedSiteType && { siteType: detectedSiteType }),
    ...(options.allowedOffOriginHosts
      ? { allowedOffOriginHosts: options.allowedOffOriginHosts }
      : {}),
  };

  // Build e-commerce artifacts once (compute-once pattern)
  const ecommerceArtifacts = buildEcommerceArtifacts(ctx);

  // Build local business artifacts once (compute-once pattern)
  const localBusinessArtifacts = buildLocalBusinessArtifacts(ctx);

  // Generate robots.txt
  if (options.formats.includes("robots-txt")) {
    onProgress?.("Generating robots.txt...");
    const robotsTxt = generateRobotsTxt(ctx);
    files.push(makeFile("robots.txt", robotsTxt));
  }

  // Generate schema-org.json
  if (options.formats.includes("schema-org")) {
    onProgress?.("Generating schema-org.json...");
    const schemaOrg = generateSchemaOrg(
      ctx,
      ecommerceArtifacts?.products,
      localBusinessArtifacts?.business,
    );
    if (schemaOrg) {
      files.push(makeFile("schema-org.json", `${JSON.stringify(schemaOrg, null, 2)}\n`));
    }
  }

  // Generate agent-card.json
  if (options.formats.includes("agent-card")) {
    onProgress?.("Generating agent-card.json...");
    const agentCard = generateAgentCard(ctx, { a2aEndpoint: options.a2aEndpoint });
    if (agentCard) {
      files.push(makeFile("agent-card.json", `${JSON.stringify(agentCard, null, 2)}\n`));
    }
  }

  // Generate agents.md
  if (options.formats.includes("agents-md")) {
    onProgress?.("Generating agents.md...");
    const agentsMd = generateAgentsMd(ctx);
    files.push(makeFile("agents.md", agentsMd));
  }

  // Generate faq.json
  if (options.formats.includes("faq")) {
    onProgress?.("Generating faq.json...");
    const faq = generateFaq(ctx);
    if (faq) {
      files.push(makeFile("faq.json", `${JSON.stringify(faq, null, 2)}\n`));
    }
  }

  // Generate MCP server
  if (options.formats.includes("mcp-server")) {
    onProgress?.("Generating MCP server...");
    const mcpFiles = generateMcpServer(
      ctx,
      options.mcpSelfHost,
      ecommerceArtifacts,
      localBusinessArtifacts,
    );
    files.push(...mcpFiles);
  }

  // Generate product-catalog.md
  if (ecommerceArtifacts) {
    onProgress?.("Generating product catalog...");
    const catalog = generateProductCatalog(ecommerceArtifacts.products);
    files.push(makeFile("product-catalog.md", `${catalog}\n`));
  }

  // Generate business-info.md
  if (localBusinessArtifacts) {
    onProgress?.("Generating business info...");
    const table = generateBusinessInfoTable(localBusinessArtifacts.business);
    files.push(makeFile("business-info.md", `${table}\n`));
  }

  // Generate SKILL.md
  if (options.formats.includes("skill-md")) {
    onProgress?.("Generating SKILL.md...");
    const skillMd = generateSkillMd(ctx, {
      mcpEndpoint: options.mcpEndpoint,
      artifacts: ecommerceArtifacts,
      localBusinessArtifacts,
    });
    files.push(makeFile(`skills/${skillName(ctx.baseUrl)}/SKILL.md`, skillMd));
  }

  // Generate OpenClaw SKILL.md
  if (options.formats.includes("openclaw")) {
    onProgress?.("Generating OpenClaw SKILL.md...");
    const openClawSkillMd = generateOpenClawSkillMd(ctx, {
      mcpEndpoint: options.mcpEndpoint,
      artifacts: ecommerceArtifacts,
      localBusinessArtifacts,
    });
    files.push(makeFile(`openclaw/skills/${skillName(ctx.baseUrl)}/SKILL.md`, openClawSkillMd));
  }

  // Generate WebMCP declarations
  if (options.formats.includes("webmcp")) {
    onProgress?.("Generating WebMCP declarations...");
    const webmcpFiles = generateWebMcp(ctx);
    files.push(...webmcpFiles);
  }

  // Detect platform and generate integration files
  const detected = detectPlatform(pages, metadata);
  if (detected) {
    onProgress?.(
      `Detected platform: ${detected.platform} (${Math.round(detected.confidence * 100)}% confidence)`,
    );
  }
  const integrationPlatform = options.platform ?? detected?.platform;
  if (integrationPlatform && options.platformFiles !== false) {
    const adapter = getAdapter(integrationPlatform);
    if (adapter) {
      onProgress?.(`Generating ${integrationPlatform} integration files...`);
      const integrationFiles = adapter.generateIntegration(ctx, files);
      files.push(...integrationFiles);
    }
  }

  const duration = Date.now() - start;

  return {
    url,
    duration,
    pagesProcessed: filteredPages.length,
    pagesFetched: seenUrls.size,
    totalPagesFound,
    files,
    sections: sectionNames,
    ...(detected && { platform: detected }),
    ...(detectedSiteType && { siteType: detectedSiteType }),
  };
}

function makeFile(filename: string, content: string): GeneratedFile {
  return {
    filename,
    content,
    size: new TextEncoder().encode(content).length,
  };
}

function extractInternalLinks(
  pages: FetchedPage[],
  baseUrl: string,
  visited: Set<string>,
): string[] {
  const found = new Set<string>();
  for (const page of pages) {
    if (!page.html) continue;
    const parsed = parseHTML(page.html);
    for (const link of parsed.links) {
      try {
        const absolute = new URL(link.href, page.url).href;
        const parsed2 = new URL(absolute);
        // Same origin, not an anchor/hash, not visited
        if (
          parsed2.origin === baseUrl &&
          !visited.has(absolute) &&
          !found.has(absolute) &&
          !absolute.includes("#") &&
          !absolute.match(/\.(jpg|jpeg|png|gif|svg|pdf|zip|css|js|xml|json)$/i)
        ) {
          found.add(absolute);
        }
      } catch {}
    }
  }
  return [...found];
}

/** File systems allow 255 bytes for a name, here without ".md". */
const MAX_FILENAME = 252;

/** Two URLs can give the same name, and some file systems ignore case: the later one gets a hash. */
function urlToFilename(url: string, used: Set<string>): string {
  const full = pathToFilename(url);
  let name = full;
  // A site can choose a path that looks like a name with a hash.
  for (let i = 0; name.length > MAX_FILENAME || used.has(name.toLowerCase()); i++) {
    const hash = createHash("sha256")
      .update(`${url}${i || ""}`)
      .digest("hex")
      .slice(0, 10);
    name = `${full.slice(0, MAX_FILENAME - hash.length - 1)}-${hash}`;
  }
  used.add(name.toLowerCase());
  return name;
}

function pathToFilename(url: string): string {
  try {
    const path = new URL(url).pathname;
    if (path === "/" || path === "") return "index";
    return path
      .replace(/^\//, "")
      .replace(/\/$/, "")
      .replace(/\//g, "-")
      .replace(/[^a-zA-Z0-9-_]/g, "");
  } catch {
    return "page";
  }
}
