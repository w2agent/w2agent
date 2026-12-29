# Rubric Changelog

`RUBRIC_VERSION` is exported from `@w2agent/core` and stamped on every `AuditReport.rubricVersion`. Check ids, categories and weights below are read from `allChecks`; per-check detail lives in [CHECKS.md](CHECKS.md).

## Versioning rules

| Bump | When |
|------|------|
| major | The **scored** check set changes (add, retire, merge, move to or from tracked) or any weight changes |
| minor | A detection fix that changes pass rates without changing what the check is meant to measure |
| patch | Messages or `fixSnippet` text only |

- A check is scored only if its standard is governed (IANA / RFC / IETF WG / foundation, or vendor-documented HTTP behaviour), its path and schema have been stable for 2 or more rubric cycles, and an applicability gate keeps it from penalising sites it doesn't address. Otherwise it is **tracked**: reported with weight 0 and never scored.
- Checks are promoted or demoted only at a version bump, and every bump is logged here. A newly promoted check (tracked → scored, or a new signal) enters at weight 0.5 or less for one cycle. A merge that measures facts already scored by the checks it replaces is not a promotion. The plan's policy section doesn't cover merges; the rubric-change table set their weights (`oauth-discovery` 3 from three 1.5 checks, `mcp-auth` 1.5 from two 1.0 checks).
- **Adding a tracked check does not bump the version.** A check that enters at weight 0 and `tracked: true` is excluded from category renormalization, so it moves no score and no weight — the major-bump row above covers promotion and demotion (tracked ↔ scored), not arrival. Such a check is logged under the current version's "tracked additions" heading, with the same rationale a scored entry owes; it becomes a version event when it is promoted.
- Every entry states the expected median score delta. Before cutover, it also records the measured delta.

## 3.3 — 2026-12-28

Minor. An OpenAPI file that a website declares now counts as evidence of its API, an MCP server that it declares in its AI Catalog can be found, and a Markdown version that a page names in its `Link` header now counts. This entry also holds two detection fixes made after 3.2 was published (sitemap index, `mcp-discovery`). No scored check is added or retired, and no weight, category or tracked status changes, so the major row of the rules does not apply. One tracked check is added (see below): `allChecks` goes from 57 to 58, of which 8 are tracked (50 scored), read from the registry. Every scored weight, every category intra-weight sum and `CATEGORY_CONFIG` are as in 3.2.

More 3.3 changes can be added to this entry until the version is released.

The methodology spec is revised to v1.3 to match (same filename, `docs/spec/agent-readiness-spec-v1.0.md`).

### Changed checks

All weights are unchanged.

| Check | Category | Weight | Action | Rationale (old → new) | Expected direction |
|-------|----------|--------|--------|-----------------------|--------------------|
| `openapi-spec` | agent-auth | 2 | fix (detection) | Only a file at a conventional path, in a Swagger UI page or behind a homepage link with a telling address, on the audited origin → also a file that the website declares (see below), on any host that the guard allows. A file that `www.` or the bare domain of the website serves or names as its server is no longer refused. Where `public-api` failed, a failed `openapi-spec` was N/A: a pass there goes from N/A to pass, and its weight joins the denominator | Up: fail, partial or N/A becomes pass for a declared file or a `www.` server |
| `public-api` | agent-auth | 2 | fix (detection) | An API probe answer or 3 or more API links → also a declared OpenAPI file | Up: fail or partial (1–2 links) becomes pass |
| `api-endpoints` | agent-protocols | 1 | fix (detection) | Links on crawled pages → also a declared OpenAPI file | Up: fail becomes pass |
| `mcp-discovery` | agent-protocols | 1.5 | fix (detection) | A candidate that timed out or answered 429 or 5xx was treated like one that does not exist, so a rate-limited or slow MCP server scored 0 with "No MCP endpoint found" → when no endpoint is found and a candidate gave no usable answer (timeout, 429, 5xx except 501, or time budget spent), the result is `error`, which is not scored. DNS failures, refused connections and other 4xx still mean no endpoint | Up, only where a candidate answers that way, as a 0 leaves the Agent Protocols denominator |
| `mcp-discovery` | agent-protocols | 1.5 | fix (detection) | Only homepage links, `/mcp` and `mcp.<domain>` → when these find nothing, also the servers that a server card of the AI Catalog declares (see below), on another host when the catalog entry names the audited domain. The card earns nothing: the address must answer the MCP probe. Scores are unchanged (100, 75, 50) | Up: fail or `error` becomes pass or partial. `mcp-auth` then applies as for any endpoint, and so does `oauth-discovery` unless the login rule below makes it N/A |
| `markdown-alternate` | agent-discovery | 0.5 | fix (detection) | Only `<link rel="alternate">` with a Markdown type in the HTML → also a link of the page's `Link` response header (RFC 8288) whose `rel` includes `alternate` and whose `type` contains `markdown`. A page with both counts once; a link with an `anchor` is ignored; nothing is fetched. The `type` is now compared without case. 25 per page as before | Up: fail becomes pass, or the score rises, for pages that name it in the header |
| `developer-portal`, `api-catalog-rfc9727`, `oauth-discovery` | agent-auth | 2, 1, 3 | cascade | N/A while `public-api` failed (`oauth-discovery` only without an MCP endpoint, or with one that the login rule below covers) → applicable when a declared file makes `public-api` pass | Down where they fail: they join the denominator with 0 |
| `oauth-discovery` | agent-auth | 3 | cascade (login rule) | N/A when `public-api` failed and no MCP endpoint was found → also when the MCP endpoint found completes a handshake without a login, the MCP search was conclusive and no own login was seen | Up or unchanged: a 0 leaves the denominator |
| `pkce-s256` | agent-auth | 1.5 | cascade (login rule) | N/A when `oauth-discovery` and `developer-portal` both failed or were N/A → also when `oauth-discovery` is N/A, whatever the portal result, if the MCP search was conclusive and no own login was seen | Up or unchanged |
| `scoped-permissions` | agent-auth | 1.5 | cascade (login rule) | N/A when `developer-portal` failed → also when `oauth-discovery` is N/A and `agent-auth-docs` is `fail`, if the MCP search was conclusive and no own login was seen | Up or unchanged |

The declared API file does not change `agent-auth-docs`, `scoped-permissions` or `pkce-s256` through the cascade: a parent that fails leaves them N/A, as a skipped parent did. The login rule below can make `scoped-permissions` and `pkce-s256` N/A.

**Login rule.** A website loses no points for a login standard when nothing found asks for a login. An MCP server counts as open only after a completed handshake without a login: a 401, a protocol error or the old SSE transport alone does not show that. The new conditions apply only when the MCP search was conclusive, meaning no candidate was left unchecked and none answered in a way that could hide a login. This holds also when a server answers afterwards: an open server does not clear a candidate asked before it. Candidates after the one that answered are not asked. A declared card behind a login, and card entries, remotes or addresses over the limits, also leave the search not conclusive. The new conditions also do not apply when the audit saw a login of the website itself: `/api/` or `api.<domain>/` answered 401, or the website publishes OAuth protected resource or authorization server metadata, valid or not. A `pass` or `partial` result is always kept, and a `partial` `public-api` still counts as an API. A known property: a website that hides its API or its credential documentation can make these checks N/A.

### Engine-level changes

| Change | Effect |
|--------|--------|
| Declared API files | The metadata probes read what a website says about its API, in this order: `service-desc` links of the homepage (`Link` header, then `<link>` in the HTML head; RFC 8288), `service-desc` entries of `/.well-known/api-catalog` (RFC 9727), then the catalogs that the homepage names with `api-catalog` links. The first target that is accepted ends the search. A target must answer 200 with JSON that has an `openapi` or `swagger` version string and at least one operation. A pointer earns nothing as a declaration; API-looking links on pages count as before |
| Limits of declared API files | 5 distinct target addresses, 2 linked catalogs, 100 pointers read per source and relation, addresses over 8,192 characters ignored, 15 s for all pointer requests together and the request timeout for each. Of a file over 1 MB only the first 1 MB is read: it counts when that part shows the version and an operation, and the message gives no operation count |
| Guard for declared addresses | The caller's fetch guard judges every pointer request and redirect; without one, a public website cannot point at a private host, and a private website cannot point at a metadata address |
| Declared files on another host | A declared file on another host counts, because the website claims that service as its own. A result that rests on a declared file names the host of the file |
| Declared MCP servers | The metadata probes read the `/.well-known/ai-catalog.json` entries of type `application/mcp-server-card+json`, linked (`url`) or inline (`data`), and probe the `remotes` of type `streamable-http` or `sse`. This runs only when no guessed address is an MCP endpoint, so a declaration cannot lose a result |
| Claim rule for another host | An address on the audited site (its hostname without `www.`, or a subdomain of it) counts with any entry. An address on another host counts only when the `identifier` of the entry is `urn:air:<domain>:<name>` and `<domain>` equals the audited hostname, ignoring case and `www.`. A parent domain or a subdomain of the audited hostname does not count. The claim is the website's own statement: the audit does not ask the other host to confirm it |
| Limits of declared MCP servers | 3 server card entries, 256 KB for each card, 10 remotes read of a card, 3 distinct addresses probed; templates with `{` are ignored. 5 s or the request timeout for each request. Cards, handshakes and declared API files share one budget of 15 s |
| Guard for declared MCP servers | The caller's fetch guard judges every card and handshake request and each redirect; without one, the same default as for declared API files. No credentials are sent. A 307 or 308 of a declared address is followed only to its own host or to the audited site |
| A declaration that could not be checked | A card or address that gave no answer in time or answered 429 or 5xx leaves `mcp-discovery` at `fail`, not `error`: a slow card must not remove a 0 from the score |
| OAuth checks and a declared MCP server | `oauth-discovery`, `pkce-s256` and `cimd-support` read the website's own resources first (API answers, its protected resource and authorization server metadata). The declared server is asked only when these lead to nothing, so it cannot replace the website's own chain. Requests that a declared server leads to have the guard above |
| `mcp-server-card` (tracked) | Shares the card requests with the probe, so one address is requested once. Without a caller guard it now uses the default guard above |
| `www.` host | OpenAPI discovery treats `example.com` and `www.example.com` with the same scheme and port as one website, for Swagger UI and homepage links and for the server address in the file. A relative or missing server of a file that the `www.` twin delivered means that host. `generate` uses the same discovery, so it now accepts such a file |
| First usable file | In all phases of discovery the first file with at least one endpoint wins; a refused file does not end the search, and a file without endpoints is the result only when no file has one |
| Sitemap fallback reads a sitemap index | When a crawl has fewer than 3 pages, up to 5 URLs of `/sitemap.xml` are added. In a sitemap index those URLs are child sitemaps, and the XML files were scored as pages without markup. Now page URLs are taken from the child sitemaps, and a response that is not HTML is never added. Can move: only a site whose crawl has fewer than 3 pages and whose `/sitemap.xml` is an index or lists files that are not HTML. Expected direction: up. The main page selection is unchanged and still reads `<url>` entries only |
| Slow connections | Node gives up an address after 250 ms when the host has another one, also when the other one cannot be reached. A healthy website with an IPv4 and an IPv6 address, more than 250 ms away, then failed on a machine without IPv6. An address now has 2 s, and IPv4 is tried first. Can move: only websites with more than one address whose connection takes longer than 250 ms. Expected direction: up, or from no score to a score. When the first IPv4 address of a host is dead, a connection now takes 2 s instead of 250 ms before the next address is tried |
| Checked connections | A caller's guard judged the name of a target; the connection then looked the name up again and could go to another address (DNS rebinding). Now the address is checked when the connection opens, for every direct request and redirect. A guard without an address rule (`isAllowedAddress`) reaches public addresses only, and never uses a proxy. The default guard for declared addresses judges the resolved address too: a public website cannot declare another host that resolves to a private address. Behind a proxy from the environment, the proxy looks up the names, and only a guard without an address rule still checks addresses, because it does not use the proxy. Scores of public websites do not move, except on a machine whose DNS answers with addresses that are not public (some local DNS proxies use 198.18.0.0/15): there a program that uses the core package needs a guard with an address rule |

### 3.3 tracked additions (no score change)

A tracked check is excluded from category renormalization, `topIssues`, warnings and generate mapping, so it changes no score on any site. Expected median delta: **0, by construction**; no measured delta is owed.

| Check | Category | Weight | Added | Rationale |
|-------|----------|--------|-------|-----------|
| `ai-catalog-manifest` | agent-discovery | 0 T | 2026-12-28 | Validates the shape of `/.well-known/ai-catalog.json` ([AI Catalog](https://github.com/Agent-Card/ai-catalog)): a `specVersion` of major 0 or 1 and at least one entry with `identifier`, `type` and one of `url` or `data`. Tracked because the specification is a 0.9 release candidate and its well-known address is not registered with IANA yet, so criteria (a) and (b) of spec §7.1 are not met. Absent file = skip; the check reads the crawler's well-known fetch and follows no entry |

### 3.3 tracked checks that detect more (no score change)

Both checks have weight 0 and stay tracked, so these changes move no score on any site.

| Check | Category | Change |
|-------|----------|--------|
| `mcp-server-card` | agent-discovery | Also reads the inline (`data`) cards of the AI Catalog, up to 3 besides the 3 linked ones, in catalog order. An inline card over 256 KB or too deeply nested is `fail`, so `skip` can become `fail` or `pass`. A passing card whose `$schema` or `name` form is not that of the v1 schema is still `pass`, and the message says so. Long `name` and `version` strings are cut |
| `webmcp-imperative` | agent-protocols | Also finds a registration on `window.toolManager`, the name of the current WebMCP draft. Every earlier match still counts. The `fixSnippet` has the current shape |

### 3.3 fix texts (no score change)

Text only (patch level): no status or score differs. A text names only what the website already runs.

| Check | Change |
|-------|--------|
| `public-api`, `openapi-spec`, `api-endpoints` | New `fixSnippet`: a `Link` header with `service-desc` and `api-catalog` |
| `api-catalog-rfc9727` | New `fixSnippet`: a linkset entry with `anchor` and `service-desc` |
| `mcp-discovery` | New `fixSnippet` on `fail`: an AI Catalog entry for a server card |
| `mcp-server-card` | New `fixSnippet`, with the final card shape, for an invalid card and for a pass with an older shape |
| `markdown-alternate` | The `fixSnippet` also names the `Link` header |
| Checks that the audit sets to N/A | They carry no `fixSnippet` |
| Guides `agent-protocols`, `agent-auth`, `markdown-alternate` | The pointers that the audit reads, and what counts as a real target |

What each tracked standard still needs before it could be scored: spec §7.4.

### Why minor

The questions the scored checks ask are unchanged: does the website offer a public API, is there an OpenAPI description, can an agent find the endpoints, is there an MCP endpoint. A declared file or server is more evidence for the same facts, read through standard link relations and the AI Catalog. A `Link` header is likewise more evidence that a page has a Markdown version. The other two fixes stop a site being scored on a file that is not a page and on a probe that got no answer. The login rule changes only when three existing checks apply: it removes questions that have no subject on the website.

### Not changed

- YAML API files are not read.
- A file is not graded by quality: one operation is enough.
- A file on another host that the website does not declare is still not found, unless the caller allows that host.
- The generators do not read what a website declares. `generate` shares the metadata probes, so it requests the declared addresses too (up to 15 s more). Their output does not change: a declared MCP server adds no file, no address and no `AGENTS.md` line. Discovery keeps its host rule apart from `www.`.
- The WebMCP generator still emits `document.modelContext`.
- An API whose OpenAPI file lists no login is not treated as open: the login checks still apply.
- No scored check, weight, category or tracked status changes. The one new check is tracked, so the counts go from 57 / 50 / 7 to 58 / 50 / 8.

### Expected median delta

This is reasoning, not a measurement.

- Sites that declare an OpenAPI file which was not found before: `openapi-spec`, `public-api` and `api-endpoints` **up** where they did not pass.
- Where `public-api` failed before, `developer-portal`, `api-catalog-rfc9727` and, without an MCP endpoint, `oauth-discovery` become applicable. Auth & Access is expected **up** for most such sites, but can go **down** for one whose other auth checks already scored high.
- Sites with an OpenAPI file behind the `www.` rule: `openapi-spec` **up**.
- Sites that declare a working MCP server which was not found before: `mcp-discovery` **up**. `mcp-auth` and, unless the login rule makes it N/A, `oauth-discovery` become applicable, and can lower Auth & Access where they fail.
- Sites where nothing found asks for a login: Auth & Access **up** or unchanged, as failed login checks leave the denominator.
- Sites with an MCP candidate that does not answer: Agent Protocols **up**.
- Sites with a small crawl and a sitemap index: **up**.
- Sites with more than one address and a connection that takes longer than 250 ms: **up**, or a score where the audit failed before.
- Sites that name a Markdown version in the `Link` header: `markdown-alternate` **up**.
- Overall median: expected near zero, because each change reaches only sites with that particular setup.

### Measured delta

Measured on 2026-12-28 against **3.1**, so it includes the changes of 3.2. No separate comparison between 3.2 and 3.3 has been made on this sample.

- Sample: 272 public websites, up to 10 pages each, both engines one after the other. 258 gave two scores; the others had a bot wall, a timeout or no answer. It is not a random sample of the web.
- Median change **+1**; mean 61.5 → 63.3; median 64 → 65. 153 up, 91 unchanged, 14 down.
- By cause (groups overlap): OpenAPI file newly found, 38 websites, median +4; login checks no longer applicable, 37, +2; Markdown version in the `Link` header, 12, +3.5; MCP server found through the AI Catalog, 5, +5; none of these, 173, 0.
- Falls: the 14 websites were audited three more times with each engine. Two falls were confirmed, of 1 and about 5 points. Both come from the platform detection of 3.2, which gives a website with WordPress assets the checks of its real framework. The others did not repeat, or the website limited or blocked the repeats.
- The change "Slow connections" and the optional time limits came after this measurement. The same 272 websites were therefore measured again on 2026-12-28 with the complete engine, one audit per engine: 255 gave two scores, mean 61.5 → 63.4, median 63 → 64, median change **+2**, 156 up, 85 unchanged, 14 down. Five of the falls were response time only. The others were repeated twice: one was confirmed again (about 2 points, platform detection of 3.2), and the rest did not repeat, also varied with the older engine, or the website limited the repeats.

## 3.2 — 2026-11-17

Minor. Detection and applicability fixes found by auditing the platform integrations. No check id, weight, category or tracked status changes, so the major row of the rules does not apply, and nothing is added or retired. `allChecks` stays at 57, of which 7 are tracked (50 scored), read from the registry. Every scored weight, every category intra-weight sum and `CATEGORY_CONFIG` are as in 3.1.

The methodology spec is revised to v1.2 to match (same filename, `docs/spec/agent-readiness-spec-v1.0.md`).

### Changed checks

All weights are unchanged.

| Check | Category | Weight | Action | Rationale (old → new) | Expected direction |
|-------|----------|--------|--------|-----------------------|--------------------|
| `nextjs-well-known-served` | agent-discovery | 1 | fix (applicability) | Failed (0) every Next.js site without `/.well-known/agent-card.json`, although an A2A agent card is only for sites that operate an A2A agent → skip (not applicable) when the metadata probe credited no agent card; fail 0 only when a credited file is not an agent card; pass 100 for a valid card | Up: Agent Discovery rises on Next.js sites without a card (the result leaves the denominator). Unchanged for sites with a valid card or a credited non-card body |
| `shopify-product-schema` | structured-data | 1 | fix (detection) | Ratio of `/products/` pages whose HTML contained the string `"@type":"Product"` or `"@type": "Product"` → ratio of those pages with Product or ProductGroup schema by the Shopify generator's predicate: a `script` of type `application/ld+json` that parses and has a `Product` or `ProductGroup` `@type` (string or array, any depth, `@graph` included), or a schema.org Product or ProductGroup `itemtype`. Page selection and the 0.8 pass / partial / fail thresholds are unchanged. The message says "JSON-LD or microdata" to match what is credited | Up: ProductGroup-only pages, array `@type`, other spacing and microdata now pass. Down: a Product string in a non-JSON-LD script, in an HTML comment or in invalid JSON-LD no longer counts |
| `ai-agent-access` | bot-accessibility | 2 | fixSnippet text only | The snippet told owners to delete a named agent's group and re-add it in an Allow group → it appends Allow groups only for agents blocked solely by the `*` group and lists named blocked agents in a comment, leaving their block alone. When the file ends in a `User-agent` line with no rules, appended groups would join that group, so no Allow groups are suggested and the snippet says to add that group's rules (or remove the line) first. Status, score, severity, message and details are unchanged | None. A patch-level change that rides this bump |
| `astro-robots-txt` | agent-discovery | 1 | details text only | The details said to remove or relax Disallow rules for AI crawlers, even when an agent is blocked by its own named group → the details say a named block is the owner's choice and is kept, and, only when some blocked agent is blocked solely by the `*` group, point those agents at an Allow group (the `ai-agent-access` fix snippet). When the file ends in a `User-agent` line with no rules, the details add the snippet's instruction to give that group rules (or remove the line) before adding Allow groups. Status, score, severity and message are unchanged | None. A patch-level change that rides this bump |

### Engine-level changes

| Change | Effect |
|--------|--------|
| Platform detection | Which adapter's checks a site gets can change. Markers are bound to markup, not substrings: Next.js `__NEXT_DATA__` must be `script#__NEXT_DATA__` (1.0), `/_next/static/` only in `script[src]` or `link[href]`, `/_next/image` only in same-host or relative `img[src]` or `srcset` (0.95); WordPress needs a `generator` meta starting with "WordPress" (1.0), `/wp-content/` or `/wp-includes/` in `script[src]` or `link[href]` (0.95 on the page host, 0.5 on another host), or a `https://api.w.org/` link or `Link` header (0.85), and raw `wp-json` text in HTML no longer counts; Shopify's `cdn.shopify.com` only in `script[src]` or `link[href]` (no longer `img`), `myshopify.com` on the page host, the `Shopify.theme =` assignment in a code script or `script#shopify-features` (0.9); Nuxt the `window.__NUXT__ =` assignment in a code script (a `__NUXT__` or `Shopify.theme` inside a JavaScript string or comment does not count: code scripts are read with string literals and comments removed), `script#__NUXT_DATA__` or `/_nuxt/` in `script[src]` or `link[href]`; Astro `astro-island` elements, `data-astro-cid-*` attributes or `/_astro/` assets; Docusaurus class tokens on `<html>` (0.95), `#__docusaurus`, `theme-doc-*` classes or `docusaurus*` class tokens on any element (0.9). Asset and image path markers (`/_next/static/`, `/_next/image`, `/wp-content/`, `/wp-includes/`, `/_nuxt/`, `/_astro/`) are matched against the resolved URL's pathname, so a marker inside another URL's query string does not count. Hosts that differ only by a leading `www.` are the same host for WordPress and Next.js. `link` elements with `as=image` (image preloads) are media, not assets, and are ignored. Detection reads the homepage alone, and all crawled pages only if the homepage matches no adapter. Ties go to Next.js, Nuxt, Astro, Docusaurus, Shopify, WordPress in that order, not registration order. The homepage is the crawled page at the site root (origin plus `/`); on a path-scoped audit the site root wins when the crawl fetched it, else the first page is used. Spec §6.11 has the rules |

Situations where the detected adapter changes: a headless Next.js, Nuxt or Astro site with WordPress or Shopify assets now gets the framework's checks, not the CMS's (this includes the old WordPress-wins tie); a docs or blog site that quotes Next.js or WordPress markers in prose or code samples loses the wrong adapter's checks and gets none or the right one; a Next.js homepage with a WordPress blog page no longer takes WordPress from the blog page. Single-platform sites with real markers keep their adapter.

### Why minor

The questions the checks ask are unchanged: is an agent card served, does a product page carry Product schema, which platform is this. The `nextjs-well-known-served` change is an applicability gate, like 3.1's `well-known-ucp`: it stops scoring a Next.js site on a standard it does not have to address, and a card that is served is still read the same way. `shopify-product-schema` reads the same signal with the generator's parser instead of two literal strings. Detection changes which adapter checks run; it adds no check and changes no weight. The fixSnippet change is patch-level and rides this bump.

The §7.3 exception for adapter checks (carried from 2.0 without a §7 review) is **not** discharged by 3.2. Neither changed check was reviewed against §7.1.

### Not changed

- Adapter checks still re-measure core facts at weight 1.0 (`shopify-product-schema` with `ecommerce-product-schema`, `nextjs-well-known-served` with `well-known-agent-card` where a card is published, `nuxt-schema-org` with `schema-org-present`, the robots checks with `ai-agent-access`), so on those platforms the fact counts twice. The overlap is disclosed in spec §6.11 and left.
- Adapter checks were not reviewed against §7.1.
- `astro-sitemap-integration` and `nuxt-llms-module` still read well-known keys the probe never records (spec §6.11 limitations).
- Forced `--platform` runs do not use detection.

### Expected median delta

This is reasoning, not a measurement.

- Next.js sites without an A2A agent card: `nextjs-well-known-served` leaves the denominator, so Agent Discovery **up**.
- Shopify stores whose pages carry ProductGroup, an array `@type` or microdata: Structured Data **up**. Stores that matched only on a Product string in a non-JSON-LD script, a comment or invalid JSON-LD: Structured Data **down**.
- Sites whose detected platform changes: the adapter checks swap, so category scores move in either direction. Sites that lose an adapter drop its checks from the denominators.
- Overall median: expected near zero, because adapter checks run only on detected platforms and the changes move in both directions.

### Measured delta

Pending. It is measured from production rows before cutover, which this repository cannot do. No dual-run or production comparison has been made for 3.2.

## 3.1 — 2026-10-16

Minor. Detection and accuracy fixes found by self-auditing w2agent.dev. No check id, weight, category or tracked status changes, so the major row of the rules does not apply, and nothing is added or retired. Each fix changes pass rates without changing what its check is meant to measure, which is the minor row. `allChecks` stays at 57, of which 7 are tracked, read from the registry. Every scored weight, every category intra-weight sum and `CATEGORY_CONFIG` are as in 3.0, so the delta can be attributed to the detection changes alone.

The methodology spec is revised to v1.1 to match (same filename, `docs/spec/agent-readiness-spec-v1.0.md`).

### Changed checks

All weights are unchanged.

| Check | Category | Weight | Action | Rationale (old → new) | Expected direction |
|-------|----------|--------|--------|-----------------------|--------------------|
| `answer-first` | content-quality | 1.5 | fix (detection) | First 500 chars of all body text, including script and JSON-LD placed in `<body>` → first 500 chars of visible text | Up where body-placed JSON-LD or a script filled the window; down where the window held only script |
| `token-efficiency` | content-quality | 1.0 | fix (detection) | Ratio of all body text → ratio of visible text to HTML length | Down on script-heavy pages |
| `content-length` | content-quality | 1.0 | fix (detection) | Words in all body text → words in visible text | Down on script-heavy and SPA pages; unchanged on static HTML |
| `faq-content` | content-quality | 0.5 | fix (detection) | `?` and "frequently asked" matched anywhere in body text → in visible text. The `details`, `dt` and `FAQPage` indicators are unchanged | Down, rarely, where a script supplied the signal |
| `citation-readiness` | content-quality | 1.0 | fix (detection) | Number, quote, reference-word and `by ` patterns matched in all body text → in visible text. `blockquote` and `rel="author"` still read the DOM | Down where scripts supplied the matches |
| `no-js-dependency` | technical | 1.0 | fix (detection) | Word thresholds (50 / 100) and the SPA-shell text-to-script ratio used all body text → visible words plus `noscript` words (the no-JS view, read as above) | Down on JS-heavy pages: script text no longer counts, so more fall under the thresholds and look like a shell. A page whose real content sits in `noscript` is not affected |
| `well-known-ucp` | agent-protocols | 0.5 | fix (applicability) | Applies only on ecommerce sites. Ecommerce detection matched platform names and "add to cart" as raw-HTML substrings and prose → markup-bound markers and commerce controls (see below). Non-store pages stop being detected as ecommerce | A failing UCP result becomes N/A on sites that were misdetected: Agent Protocols up. A real store whose only markers were prose now fails detection and gets the same N/A |
| `ecommerce-product-schema` (2), `ecommerce-gtin-valid` (1), `ecommerce-checkout-accessible` (1.5) | structured-data, bot-accessibility | as shown | fix (applicability) | Site-type checks added only on ecommerce detection. They stop running on misdetected sites and, when the detection moves, local-business can win instead | Mixed: on misdetected sites they mostly skipped or failed, so Structured Data and Bot Accessibility move up; they drop out of the denominators |
| `nextjs-static-generation` | technical | 1.0 | fix (detection) | Pass if any page had a cache HIT or `__NEXT_DATA__` and no page had `no-cache` or `private` → per page: dynamic = `private` or `no-store`, `gssp` or `gip` true unless `nextExport` is true (a static export exempts every flag), `appGip` true without `gsp` or `nextExport`; flags are read only at the top level of the parsed `__NEXT_DATA__` JSON; static = `x-nextjs-prerender`, cache HIT / STALE / PRERENDER / REVALIDATED, `s-maxage` or `public`, `gsp` / `nextExport` / `autoExport` true; dynamic wins. Pass (100) when at least half of the pages with evidence are static, else partial 60 | Up for mostly static sites with one dynamic page, App Router prerendered sites and static exports. Down for Pages Router SSR sites that passed on a bare `__NEXT_DATA__`. Mostly dynamic sites stay at 60 |
| `developer-portal` | agent-auth | 2 | fix (detection) | First 2xx on a portal path or docs subdomain → first 2xx whose `content-type` contains `html` or is missing. A JSON, YAML, XML or plain-text reply is a machine endpoint | Down where only a JSON index answered (thin partial to fail). Up where an HTML docs page was shadowed by an earlier JSON path |
| `agent-auth-docs` | agent-auth | 2 | cascade | Reads portal text, so it follows the portal change | Either way; gains signal when the real HTML page is found |
| `scoped-permissions` | agent-auth | 1.5 | cascade | Same | Same |
| `pkce-s256` | agent-auth | 1.5 | cascade | Documentation fallback (partial 50) reads portal text | Same. The authorization-server path is unchanged |

`webmcp-imperative` (tracked, weight 0) also changes: its inline scan skips data payloads and Next.js flight data, so a site that only quoted `modelContext` in prose or JSON goes from pass to skip. It carries no weight, so no score moves.

### Engine-level changes

| Change | Effect |
|--------|--------|
| Visible text | `text`, `wordCount` and `textLength` come from the body DOM with `script`, `style`, `noscript` and `template` subtrees removed. Content checks read what a rendering browser shows, so `noscript` (mostly "enable JavaScript" banners and tracking pixels) is excluded. `no-js-dependency` measures the no-JS view: the parser also exposes `noscriptWordCount` (each `noscript` body re-parsed as an HTML fragment, then read like visible text: entities decoded, `template`, `script` and `style` skipped) and that check adds it to the visible words, so a real fallback body in `noscript` still counts there. The shared DOM is untouched, so JSON-LD, `blockquote`, `time[datetime]` and WebMCP scans are unaffected |
| `isCodeScript` | An inline script is code only if its `type` is absent or a JavaScript type (parameters and a Rocket Loader hex prefix are stripped; `text/rocketscript` and `text/partytown` count as code) and its content does not start with `self.__next_f.push(`. Non-JS types (`application/json`, `ld+json`, `importmap`, `speculationrules`, other `text/x-*`) and Next.js flight data, which serializes page prose, are data. Used by `webmcp-imperative` and ecommerce platform markers |
| Local-business detection | The booking-platform (0.6), map-embed (0.5) and business-hours (0.5) signals matched raw-HTML substrings, so a page that names `calendly.com` or `resy.com` in prose (the methodology page) was detected as local-business → booking hosts in `iframe[src]`, `script[src]`, `a[href]`; OpenTable only as an `iframe[src]` or `script[src]` embed or an `opentable` element id (a plain link to a restaurant page does not count, as before); the map embed in `iframe[src]` or `a[href]`; and hours text outside `script` and `style`. The OpenTable match is now case-insensitive. Site type only; no check or weight changes |
| Ecommerce detection | Platform markers (weight 0.8, labels unchanged) are bound to markup: Shopify, BigCommerce and Woo asset URLs in `script[src]`, `link[href]` (BigCommerce also `img[src]`, host `cdn<N>.bigcommerce.com`); a `woocommerce*` class on `<body>`; `type="text/x-magento-init"`, `data-mage-init`; `wc-ajax=` in `script[src]`, `link[href]`, `a[href]` and `form[action]`; code tokens (`Shopify.theme =`, `Mage.Cookies`) only in code scripts. The cart signal (0.3) needs a form button (inside the form or tied to it by the `form` attribute) or a link to `/cart` or `/checkout`. Other signals, weights and the 0.5 confidence floor are unchanged. Spec §6.10 has the full list |

### Not changed

- `/.well-known/mcp.json` was considered as a discovery path and not added. 3.0 retired it. It was the early path in MCP SEP-1649, which is a draft; its continuation (PR #2127, merged 2026-10-06) is the source of the path that w2agent reads as legacy, `/.well-known/mcp/server-card.json`. Spec §7.1 forbids probing retired paths, and criteria are frozen within a cycle (§7.2). Re-adding it is a major-bump decision. A GitHub code search on 2026-10-16 for "well-known/mcp.json" returned at least 100 hits (the search cap), scattered across READMEs and docs with no shared schema, and three server card shapes are live.
- The `pkce-s256` and `oauth-discovery` applicability issue (a site with no OAuth surface is still measured) is out of scope for 3.1 and unchanged.
- `edge-agent-access` is not promoted. The 3.0 tracked-additions table names promotion as a 3.1 decision; this release does not take it, and the check stays tracked at weight 0.
- Thresholds in `technical.ts` and `content-quality.ts` are not retuned. Only their text input changes.

The minor call for `nextjs-static-generation` is explicit: the pass rule moved from "no sampled page dynamic" to "at least half of evidenced pages static". This is judged a detection fix, because the check's question (does the site use static generation) is unchanged and the 100/60 shape is kept.

### Expected median delta

- Content sites with body-placed JSON-LD (common on Next.js): answer-first **up**.
- JS-heavy and SPA pages: `content-length`, `token-efficiency`, `citation-readiness` and `no-js-dependency` **down**. This is the more accurate result, since the old text was script.
- Non-store content and SaaS sites that were misdetected as ecommerce: `well-known-ucp` N/A, so Agent Protocols **up**; the three ecommerce checks drop out. A misdetected site can now fall to no site type rather than to local-business (the local-business markers are markup-bound too), which is what happens on w2agent.dev.
- Next.js sites with mixed static and dynamic pages: `nextjs-static-generation` **up**. Other sites do not run this check.
- Sites with a JSON `/api` index and an HTML docs page: developer-portal content and the three dependent checks **change**, up when the HTML page is now found.
- Overall median: expected small, because the content checks move in both directions and the adapter and portal changes touch only some sites. This is reasoning, not a measurement.

### Measured delta

Measured on 2026-10-17 from production rows, not from a dual-run. Each measured domain's latest ok 3.0 row (the 2026-10-14 rescan) is paired with its latest ok 3.1 row (the rescan right after cutover). The two crawls are 2–3 days apart, so site changes in that window are mixed into the delta. 1,207 domains have both rows. The rescan settled 1,332 domains: 1,209 ok and 123 failed (blocked, unreachable, timeout).

| Measure | 3.0 | 3.1 | Delta |
|---------|-----|-----|-------|
| Median overall score | 50.0 | 49.0 | −1.0 (mean −1.09; range −28 to +30) |
| Domains up / down / unchanged (±0.5) | | | 294 / 710 / 203 |

Median and mean category delta (n = 1,202 with both category scores):

| Category | Median | Mean |
|----------|--------|------|
| content-quality | −8.0 | −9.22 |
| bot-accessibility | 0.0 | +0.86 |
| agent-protocols | 0.0 | +0.64 |
| agent-auth | 0.0 | +0.52 |
| agent-discovery | 0.0 | +0.31 |
| structured-data | 0.0 | +0.06 |
| technical | 0.0 | −0.48 |

Largest check transitions (status in 3.0 → 3.1, domains):

- `token-efficiency`: pass → fail 528, pass → partial 158, partial → fail 106. This is most of the content-quality drop. The ratio now uses visible text, and its thresholds were set when script text counted as content, so this is the expected direction at a larger size than "down on script-heavy pages" suggests. Retuning the threshold would be a separate, versioned decision.
- `citation-readiness`: pass → partial 231, pass → fail 44, partial → fail 40. `faq-content`: pass → fail 115. `content-length`: pass → partial 88. `no-js-dependency`: pass → partial 47.
- `answer-first`: fail → pass 132, partial → pass 60.
- `well-known-ucp`: fail → skip 124, and the ecommerce site-type checks drop out on about 107–124 domains (misdetected stores). The local-business checks drop out on about 74–83.
- `nextjs-static-generation`: partial → pass 95.
- The cascade through `developer-portal` (skip → pass 31) makes `scoped-permissions` (50) and `pkce-s256` (44) go from skip to fail.

`response-time`, `reach-*-user-agent` and `edge-agent-access` also move in both directions in roughly equal numbers. 3.1 did not change them, so they show crawl-to-crawl noise between the two runs. `agent-skills-index` (tracked, weight 0) appears on 1,188 domains for the first time; its rows were written after it was added.

## 3.0 — 2026-09-15

Major. `allChecks` 63 → 54 at cutover, of which 4 were tracked. `CATEGORY_CONFIG` is unchanged, so the delta can be attributed to check changes alone. Tracked checks added since cutover (see "3.0 tracked additions" below) bring `allChecks` to 57, of which 7 are tracked; they carry weight 0, so neither the sums below nor the measured delta move.

### Category intra-weight sums (scored checks)

| Category | Category weight | 2.0 | 3.0 |
|----------|-----------------|-----|-----|
| Bot Accessibility | 0.15 | 7 | 7 |
| Structured Data | 0.15 | 7 | 7 |
| Content Quality | 0.15 | 7.5 | 7.5 |
| Agent Discovery | 0.12 | 8 | 3 |
| Agent Protocols | 0.13 | 11.25 | 6.5 on ecommerce sites, and on any site where `well-known-ucp` passes; 6.0 when it fails on a site not detected as ecommerce (it becomes N/A) |
| Technical Foundations | 0.10 | 6 | 6 |
| Auth & Access | 0.20 | 22.5 | 16.5, plus a 0.5 `cimd-support` bonus that only counts when it passes |

These sums are registry maxima. On a given site, N/A cascades and `skip`/`error` results shrink the denominator further. Adding every non-tracked weight gives Auth & Access 17, because that total includes the bonus.

### Changed checks

Weight `—` = the check does not exist in that version. `0 T` = tracked.

| Check | Category | Weight 2.0 → 3.0 | Action | Rationale |
|-------|----------|------------------|--------|-----------|
| `robots-txt-ai-bots` → `ai-agent-access` | bot-accessibility | 2 → 2 | fix (rename, purpose-tiered) | Blocking a user-initiated agent fails; blocking a search fetcher is partial; training crawlers are reported but not scored (D-2: a training opt-out does not make a site agent-unready). A 5xx robots.txt fails; a 429 or no response is `error` |
| `response-time` | bot-accessibility | 1 → 1 | fix (detection) | Buckets are <500 / <1500 / <3000 ms. `skip` when no page carries a timing; untimed pages used to earn a free 100 |
| `content-negotiation` | bot-accessibility | 0.5 → 0.5 | fix (detection) | Adds a `.md` twin probe, a docs page, a `Vary: Accept` requirement (negotiation without it = partial) and catch-all controls |
| `llms-txt-exists` | agent-discovery | 2 → 0.5 | reweight | No governing body and a narrow set of consumers (coding agents). Kept because it is cheap |
| `llms-txt-valid` | agent-discovery | 1 → 0.5 | reweight | Same as above |
| `llms-txt-links-resolve` | agent-discovery | 1 → 0.5 | reweight | Same as above |
| `well-known-agent-card` | agent-discovery | 1 → 1 | fix (detection) | A2A v1.0 required fields = 100; v0.3 shape or a homepage-stub interface = 50; a card that only parses as JSON = 0 |
| `mcp-server-card` | agent-auth → agent-discovery | 1 → 0 T | fix → tracked | SEP-2127 is unmerged and 3 card shapes are live. Now read from `<endpoint>/server-card`, ai-catalog entries, then the legacy path |
| `well-known-agents-json` | agent-discovery | 1 → — | retire | Three incompatible formats and a dormant upstream. No longer probed |
| `well-known-ara` | agent-discovery | 0.5 → — | retire | No adopters. No longer probed |
| `well-known-ai-plugin` | agent-discovery | 1 → — | retire | Its consumer went away in 2024. No longer probed |
| `mcp-discovery` | agent-protocols | 1.5 → 1.5 | fix (rewrite) | The old probe used `/.well-known/mcp`, which no MCP revision defines. Now probes homepage links, `/mcp` and `mcp.<domain>` with `server/discover`, then `initialize`, then legacy SSE. A 401 Bearer with `resource_metadata` = 75. The discovered `mcpEndpoint` is the N/A sentinel for MCP-tier auth checks |
| `well-known-ucp` | agent-protocols | 0.5 → 0.5 (ecommerce only) | fix + gate | Requires a `ucp.version` date, `services` and `payment_handlers`. On a site not detected as ecommerce, a failing result becomes N/A, but a valid profile still passes and counts. D-1 policy exception: fails the stability bar but stays scored |
| `webmcp-declarative` | agent-protocols | 0.75 → 0 T | fix → tracked | Origin trial with an API still in motion. Denominator is task forms only |
| `webmcp-imperative` | agent-protocols | 0.5 → 0 T | fix → tracked | Detects `document.modelContext` and `navigator.modelContext` in inline and same-site scripts |
| `sim-claude` | agent-protocols | 1 → — | retire | Claimed an outcome from a surrogate. Anthropic publishes no Claude-User UA string, so there is no reach replacement |
| `sim-chatgpt` | agent-protocols | 1 → — | retire | Replaced by `reach-openai-user-agent` |
| `sim-gemini` | agent-protocols | 1 → — | retire | Replaced by `reach-google-user-agent` |
| `sim-perplexity` | agent-protocols | 1 → — | retire | Replaced by `reach-perplexity-user-agent` |
| `sim-deepseek` | agent-protocols | 1 → — | retire | No vendor-documented UA |
| `reach-openai-user-agent` | agent-protocols | — → 0.5 | add | Homepage returns 2xx with a non-empty body under the documented ChatGPT-User UA. HTTP only. Budget exhausted = `error` |
| `reach-perplexity-user-agent` | agent-protocols | — → 0.5 | add | Same test with Perplexity-User |
| `reach-google-user-agent` | agent-protocols | — → 0.5 | add | Same test with Google-Agent |
| `oauth-support` | agent-auth | 1.5 → — | merge → `oauth-discovery` | Root-only probing under-scored sites on Auth0/Okta |
| `oauth-protected-resource` | agent-auth | 1.5 → — | merge → `oauth-discovery` | Only checked that the document parsed |
| `oauth-metadata-rfc9728` | agent-auth | 1.5 → — | merge → `oauth-discovery` | Same fact as the chain |
| `oauth-discovery` | agent-auth | — → 3 | add (merge) | Follows 401 → PRM (path-inserted or root) → AS metadata (RFC 8414 / OIDC, off-origin allowed) and requires a matching issuer. Full chain = 100; PRM only, or a root AS alone = 50 |
| `pkce-s256` | agent-auth | 1.5 → 1.5 | fix (detection) | Reads `S256` on the AS that `oauth-discovery` resolved (a full PRM → AS chain, or its fallback to a root AS whose issuer is the site origin), not only the root AS. A docs mention = 50. Absorbs `mcp-pkce-s256` |
| `mcp-auth-mechanism` | agent-auth | 1 → — | merge → `mcp-auth` | `capabilities.auth.type` exists in no schema |
| `mcp-oauth-metadata` | agent-auth | 1 → — | merge → `mcp-auth` | Duplicated the PRM/AS branch |
| `mcp-pkce-s256` | agent-auth | 1 → — | merge → `pkce-s256` | Measured the same fact twice |
| `mcp-auth` | agent-auth | — → 1.5 | add (merge) | A 401 Bearer with `resource_metadata` plus a valid PRM for the MCP endpoint. N/A when there is no MCP endpoint, or when its PRM is the one `oauth-discovery` already scored |
| `cimd-support` | agent-auth | — → 0.5 bonus | add | Passes only on a full `oauth-discovery` chain whose AS has `client_id_metadata_document_supported: true`; otherwise `skip`, so it never lowers a score. MCP 2026-07-28 deprecates DCR |
| `api-catalog-rfc9727` | agent-auth | 1 → 1 | fix (detection) | Requires `application/linkset+json` and a `linkset` entry with `anchor` plus `item`/`service-desc`/`service-doc`. The old invented `apis[]` format now scores 0 |
| `web-bot-auth-directory` | agent-auth | 1 → — | retire → tracked `agent-operator-signing` | The directory describes the bot operator, not the audited site |
| `agent-operator-signing` | agent-auth | — → 0 T | add tracked | Checks for an Ed25519 JWK and a `signature_agent` equal to the audited origin |
| `agent-allowlist` | agent-auth | 1 → — | retire (merged into `ai-agent-access`) | Rewarded `Allow` boilerplate and deprecated tokens |

### Engine-level changes

| Change | Effect |
|--------|--------|
| Catch-all / soft-404 guard | A well-known file is credited only on a 200 with a JSON content-type (the exact media type for api-catalog and the signing directory) and a body that differs from a random-UUID control path. robots.txt and llms.txt served as HTML shells count as absent. On catch-all sites, same-origin developer-portal and key-doc paths are not credited, and the `catch-all-responses` warning is emitted. Sites that used to pass on catch-all 200s lose those passes |
| `error` status | Unmeasured, not a finding about the site. Excluded from category scores, impact estimates, `topIssues` and generate mapping, and listed in the `unmeasured-checks` warning |
| `tracked` checks | Weight 0 and flagged `tracked: true`. Excluded from category renormalization, `topIssues`, warnings and generate mapping. Rendered under "Tracked (not scored)" |
| N/A cascade | `oauth-discovery` is N/A when `public-api` fails and no MCP endpoint exists. `mcp-auth` is a sentinel on `mcpEndpoint`. `pkce-s256` is re-keyed from `oauth-support` to `oauth-discovery`: it is N/A when both `oauth-discovery` and `developer-portal` fail or are N/A. `well-known-ucp` fail becomes N/A unless the site is ecommerce; a pass is kept (non-sentinel) |
| Retired probes | `/.well-known/agents.json`, `ara`, `ai-plugin.json`, `mcp` and `mcp.json` (the 2.0 server-card path) are no longer requested |

### 3.0 tracked additions (no score change)

Added after the 3.0 cutover, at weight 0 and `tracked: true`. No version bump: a tracked check is excluded from category renormalization, `topIssues`, warnings and generate mapping, so it changes no score on any site. Expected median delta: **0, by construction**; no measured delta is owed.

| Check | Category | Weight | Added | Rationale |
|-------|----------|--------|-------|-----------|
| `usage-preference-declared` | bot-accessibility | 0 T | 2026-09-15 (P2-3) | Reports the AI-usage preferences a site declares — `Content-Signal:` and `Content-Usage:` in robots.txt, `Content-Usage` on the homepage response, `License:` (RSL 1.0) and `/.well-known/tdmrep.json` — and whether the robots body is a CDN-managed default. Reported in the same category as `ai-agent-access`, so a deliberate opt-out is visible next to the access result instead of being mistaken for a misconfiguration. Tracked because none of the four vocabularies has been stable for two rubric cycles (the bar above), and because `ai-agent-access`'s D-2 already holds that a training opt-out does not make a site agent-unready — so there is nothing to score here, only something to show |
| `edge-agent-access` | bot-accessibility | 0 T | 2026-09-15 (P2-2) | Compares how a site's edge (CDN/WAF) answers the documented agent user-agents against how it answers our own declared crawler on the same pages. Outcomes: `agent-blocked` (a challenge, 403 or 429 where the control got 2xx), `agent-rejected` (any other non-2xx except 402), `paywalled` (402 — informational), `consistent` (only when some comparable page was answered 2xx by every probed agent UA), `unmeasured` (no comparable control page — non-2xx, failed, or itself challenged — every agent fetch skipped/failed, or no page answered by all probed UAs). Tracked, not scored, because our request carrying `ChatGPT-User` comes from our own network and is therefore not a *verified* ChatGPT request (Cloudflare verifies by IP list, reverse DNS or Web Bot Auth), so the observation is "requests identifying as X from a third-party network" and what the real agent gets may differ in either direction. Promotion to a scored weight is a 3.1 decision, taken on the prevalence this tracked run measures |
| `agent-skills-index` | agent-discovery | 0 T | 2026-10-14 | Validates `/.well-known/agent-skills/index.json` from the Agent Skills Discovery RFC v0.2.0. The RFC is a Cloudflare-led draft, not governed by the IETF or a foundation, so §7 criterion (a) is not met. v0.1 to v0.2 renamed the path and replaced the schema. Tracked at weight 0, no version bump. Absent index = skip; the check reads the crawler's well-known fetch and never fetches a skill URL |

**2026-09-17 — `edge-agent-access` inputs widened, no version bump.** The probed set is now derived from the registry (`crawler.ts`) instead of a hardcoded three, so the homepage is fetched under all six documented user agents that publish a UA string: the three that back a scored `reach-*` check first, pinned in their historical positions and keys (ChatGPT-User, Perplexity-User, Google-Agent), then every other `purpose: "user"` token with a `uaString` in registry order (Amzn-User, MistralAI-User, Meta-ExternalFetcher). Extra key pages stay at the first three (`EDGE_EXTRA_PAGE_TOKENS`), because the pass runs on a `min(timeout*3, 15s)` wall-clock budget and six UAs on every page would buy `unmeasured` results rather than coverage. That forced the completeness rule to become per page — each comparable page judged against the tokens probed *on it* — plus an explicit gate that no probed token went unanswered everywhere, which the old union rule gave for free. `notProbed` is now Claude-User alone; a token probed on the homepage but not on an extra page is reported per page in `details` as `<url>.notProbed: … (extra-pages-only)`.

**Why the scored probe positions are pinned.** The homepage agent loop is budget-gated *per fetch*, and `reach-openai-user-agent`, `reach-perplexity-user-agent` and `reach-google-user-agent` are scored at weight 0.5 each. A token's position in that queue therefore decides whether its check is measured at all on a slow site: had the three simply been reordered into registry order, a site exhausting the budget after two fetches would have moved `reach-perplexity` from `pass/100` to `error/unmeasured` and `reach-google` the other way, on identical input. That is a scored move, and it is exactly what the minor-bump rule exists to catch. Pinning the three by position **and** by key is what keeps this change score-neutral; the derived tail queues behind them and can only cost itself. Keys are literals for the same reason: derived from `vendor`, a registry typo (`"OpenAI "`) would store the result under `"openai "` and zero a scored check with no throw anywhere.

No bump is owed, argued from the rules themselves. The major row covers promotion, demotion and weight changes, and none happened: the check stays `weight: 0` and `tracked: true`, excluded from category renormalization, so it appears in no denominator on any site. The minor row — "a detection fix that changes pass rates" — does apply to `edge-agent-access`, whose pass rate genuinely moves (per-page completeness plus the unanswered gate). It carries no bump here because the rule's purpose, stated in the tracked-arrival row above, is that a *score* move must be attributable to a rubric version, and a weight-0 tracked check feeds no score. The scored checks whose pass rates the same rule protects — the three `reach-*` — are unchanged by construction, which is what the pinning above buys and what the byte-identity check below verifies. Expected median delta: **0**. No measured delta is owed.

**Verified, not asserted:** the three `reach-*` `CheckResult`s were captured over seven fixture scenarios (all-200, mixed 403/empty-200/200, a 500, a challenge to everyone, a 402, budget exhaustion, transport failure everywhere) before the change and re-captured after it; the two dumps are byte-identical (`shasum aac59539fe21fb0e79f0cd683a29c4ac4961a0d2`). Budget exhaustion *between* agent fetches — the case that discriminates the orders — is pinned separately in `tests/edge-probe.test.ts`.

Observable consequences at the next rescore, none of them a score change:

- More `edge-agent-access` results may read `unmeasured`, from two independent causes: the pass now runs 12 agent fetches per site (6 on the homepage, 3 on each of up to 2 extra pages) instead of 9, against the same budget, so `budget-skipped` is likelier; and the unanswered gate fires when a probed token has no comparable page at all — a homepage whose own control is non-comparable leaves Amzn-User, MistralAI-User and Meta-ExternalFetcher with no evidence anywhere, where the pre-change code could still report `consistent` from the extra pages.
- **The population this can move is the ~1225 `ok` sites, and the size of the shift is currently unmeasured.** §5's owner re-run covers the failed statuses only (`--status=blocked,unknown_failure,timeout,unreachable,rate_limited`), so it will not size this: a site can flip `edge-agent-access` from `consistent` to `unmeasured` while its `audit_status` stays `ok`. Sizing it needs a rescore of the `ok` population (or a dry-run comparison over a sample of it) and a before/after count of the tracked check's outcomes. No claim is made here that the shift is small.
- `details` grows: three more `<url>.<token>:` lines on the homepage, and an `<url>.notProbed: … (extra-pages-only)` line on each extra page that carries a probe set. `details` is **not** summarised out of the stored report: the DB column `audit_history.check_results` holds `{status, score}` only, but the platform writes the full report JSON to blob storage (`lib/audit-storage.ts`), so `details` is readable there and in the rendered report — just not in SQL.
- The `EdgeEvidence` payload attached to a failed audit's `AuditError` carries six agents in probe order, and its `notProbed` shrinks to Claude-User.

**2026-09-17 — DataDome and PerimeterX challenge fingerprints, no version bump.** `CHALLENGE_FINGERPRINTS` gains two body entries written from dated live captures: DataDome `geo.captcha-delivery.com` and PerimeterX `id="px-captcha"`, each with a negative control that must not match. Body fingerprints apply only on a challenge status (403/429/503) or a `cf-mitigated` header and read only the first `CHALLENGE_BODY_PREFIX_BYTES` (4 KB), so the PerimeterX entry is dormant today: both captured markers sit past that prefix. Akamai and Imperva get no entry, because their captures were hard blocks, not challenges. Expected median delta: **0**. A matching homepage moves from `unknown_failure` to `blocked`, and both throw before any score is computed; the multi-UA pass feeds the tracked, weight-0 `edge-agent-access`. The one path that can touch a scored input is the shared fetcher, which already stops retrying a matched 429/503 on any fetch (Phase 2); the two new patterns extend that path, with the same result as retries exhausting against a persistent challenge.

**2026-12-05 — non-2xx and 202/204 homepages are unscorable, no version bump.** `classifyHomepage` now returns `unknown_failure` for any final homepage status outside 2xx and for 202 and 204 (RFC 9110: processing not complete, no content), so a 404, a terminal 3xx, a 5xx other than a challenge, a 401 without `WWW-Authenticate` and a 202/204 bot wall throw before any check runs. This supersedes the Phase 2 D-2 row that let 2xx, a terminal 3xx, 404 and 5xx other than 503 proceed; that row preserved the then-current behaviour, and no reason to score an error page was recorded. The 403, 429, 503, challenge and `auth_gated` rows are unchanged, and `unknown_failure` messages for statuses other than 403 now say "answered ... with HTTP N instead of a page" (a 5xx says to try again later). Every other 2xx status is still scored, including an empty-body 200. Measured population: re-auditing the 1,206 sites scored `ok` in the 2026-12 rescan at the URL the rescan audits made 9 (0.7%) newly unscorable, with statuses 404 x2, 401 without `WWW-Authenticate` x2, 412, 402, 405, 525 and 202; each scored 9-34 before. The median stays 51 (51 over the remaining 1,197). No bump is owed: no check, weight or threshold changes, and the sites leave the scored population as failure rows, exactly like the 2026-09-17 challenge-fingerprint entry above.

**2026-09-17 — methodology spec v1.0 published, no version bump.** [`docs/spec/agent-readiness-spec-v1.0.md`](spec/agent-readiness-spec-v1.0.md) documents rubric 3.0 as the engine runs it: the scoring algorithm, audit-level failures, the N/A cascade, every check's detection rule, evidence boundary, maturity tier and weight rationale, and the emerging-standards policy. The spec text is licensed CC BY 4.0 ([`docs/spec/LICENSE`](spec/LICENSE)); the code keeps the MIT license. Prose only: no check, weight or detection changed. Expected median delta: **0**. Weights remain set by rationale; outcome calibration (P4-2) is pending, and any weight it changes ships as a bump logged here.

### Planned in the improvement plan but not in 3.0

`machine-file-linked` (P3-1), graded `openapi-spec` (P3-2), `ai-catalog-manifest` (P3-3), `acp-discovery` (P3-5). None of them was in `allChecks` at 3.0; `ai-catalog-manifest` shipped in 3.3 as a tracked addition. `agent-skills-index` (P3-4) shipped as a tracked addition (see the table above). Bot Accessibility stays at 7 scored weight, not 9, and Agent Discovery is 3, not 4 — `usage-preference-declared`, `edge-agent-access` and `agent-skills-index` shipped as tracked additions above, and weight 0 leaves those sums untouched.

### Expected median delta

- API and dev-tool sites: **up**. OAuth discovery now follows real chains and the MCP probe finds real servers, so the Auth & Access bucket activates.
- Content sites: **roughly flat**.
- Sites that passed on catch-all 200s: **down**.
- Agent Discovery (8 → 3) and Agent Protocols (11.25 → 6.0/6.5) now rest on fewer checks, so single checks swing those category scores more.

### Measured delta

Dual-run on 2026-09-15 over the 359 leaderboard sites (`scripts/rescore-all.ts --rubric-compare --leaderboard-only` in the platform repo): the frozen 2.0 engine and the 3.0 engine each crawled every site live, back to back. 345 sites produced both scores. 14 failed in at least one engine: bot protection or unreachable (e.g. reuters.com, expedia.com, nasa.gov); zillow.com, wayfair.com and uber.com failed only on the second (3.0) crawl.

Median delta, 3.0 minus 2.0, in points:

| Site type | Sites (scored) | Overall | Auth & Access | Agent Discovery | Agent Protocols | Bot Accessibility | Structured Data | Content Quality | Technical |
|---|---|---|---|---|---|---|---|---|---|
| All | 359 (345) | +0 | +3 | −2 | −7 | +2 | +0 | +0 | +0 |
| Ecommerce | 60 (60) | +0 | +3 | −1 | −8 | +1 | +0 | +0 | +0 |
| Local business | 98 (98) | +0 | +3 | −1 | −6 | +2 | +0 | +0 | +0 |
| Other | 201 (187) | +0 | +3 | −2 | −8 | +2 | +0 | +0 | +0 |

Overall spread: mean 53.6 → 52.7; p10 −9, p25 −3, p75 +2, p90 +6. 33 sites fell 10 or more points and 7 rose 10 or more.

Largest check transitions:
- `llms-txt-exists` pass → fail on 47 sites and `robots-txt-exists` pass → fail on 21 (e.g. linkedin.com, office.com): these sites answer the file path with an HTML page (a bot challenge, a login redirect or a soft-404), which 2.0 credited.
- `mcp-discovery`: fail → pass 61, partial → pass 9, partial → fail 59 (real `server/discover`/`initialize` probes replace path existence).
- `well-known-ucp`: 285 now N/A (not ecommerce); 6 ecommerce passes → fail (no `payment_handlers`).
- `well-known-agent-card`: pass → partial 10 (stub cards), pass → fail 3.
- `content-negotiation`: fail → pass 20.
- `response-time` moved in both directions on about 140 sites: live timing noise on top of the new buckets.

Single-site swings of 15+ points that re-crawl differently (e.g. aliexpress.com −38, where the 3.0 crawl got a bot-challenge page) are crawl variance rather than rubric change; the post-cutover rescore re-crawls every site.
