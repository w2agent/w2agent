# Release rules and w2agent 0.1.2, @w2agent/core 0.2.2

Branch `implement-loop/2026-12-26-release-gate`, from `bdb1491`. Not pushed, tagged or published.

0.1.1 was released with seven problems of the kind that it was meant to fix. The reviews had read mostly the diff, and `generate` was never measured on a large site. This run adds release rules and a test that would have found them, and fixes the problems.

## Task 1: cost and safety defects of core 0.2.1

| Defect | Also in 0.2.0 | Before | After |
|---|---|---|---|
| Numbering many forms with one name | yes | quadratic | linear |
| Long runs of "/" in a URL | yes | quadratic (seconds per 100 KB) | linear |
| Long capital `operationId` | yes | quadratic (seconds per 100 KB) | linear |
| `generate` keeps every parsed page | yes (when detection reads all pages) | 1 DOM per page | none |
| Very long lists passed as call arguments | yes | `RangeError` | complete output |
| Event stream parsed again after each read | yes | quadratic | each event once |
| Forms with a script action reach WebMCP files | yes | written | left out |
| Crawl of pages that never finish | not measured | 100 such pages: about 39 min | 2.5 to 3.5 min |

**Decisions**
- Parsed pages: `shared/page-facts.ts`. `generate` parses each page once for all detection facts and keeps small values, not DOMs. Audits keep the shared `parsePage` result. Parse count for a 100-page run: 202 for `llms-txt` only, and since Task 7 also for the default formats.
- `PageMarkers` holds booleans in place of `$`; site type detectors read one page at a time, then merge.
- Script schemes are refused in `formRequestUrl`, which both form generators use. `mailto:` stays.
- Crawl budget: `SLOW_PAGE_BUDGET_MS` 120 s, only fetches slower than `options.timeout`. The sitemap crawl and the link crawl of `generate` each have their own. No new report field or warning: a user sees fewer pages scanned.
- What else `generate` holds per page: the HTML, the Markdown (bounded by `MIN_MARKDOWN_LIMIT`) and the form data (bounded by `MAX_FORM_DATA`), all needed for the output. The other generators parse, read and drop the DOM.
- `claimName` and `trimTrailingSlashes` are in `shared/strings.ts`; generated names are unchanged.

**Rejected**
- A page-count threshold that skips the parse cache: up to three parses per page on a large site.
- A small LRU of parsed pages: each detector loops over all pages, so it would miss every time.
- One budget shared by the two crawls of `generate`: needs a new field in the crawl result.
- A bound on the DOMs of `audit` with many pages: its checks run over all pages one after another, so dropping DOMs costs a parse per check.

**Assumptions**
- A retried page (for example a long `Retry-After`) counts as slow. This did lose pages in an audit of ten; see Task 7.

**Deferred**
- `audit -d 100` still holds every DOM (about 2 MB per 100 KB page, 12 MB per 500 KB page).
- Regexes of the same kind that only read the user's own input or bundled text are unchanged.
- The regex scan covered literals at 20 and 40 KB. `new RegExp` patterns (`html-scan.ts`, `agent-auth.ts`) were read, not timed.
- `fillFromSitemap` was already bounded (5 pages and a time limit).

**Touches**
- `packages/core/src/{adapters,audit,generate,shared,site-types}`, `packages/cli/src/auth.ts`, core tests.
- Internal type `PageMarkers` changed. No public export, config or rubric change.

### Follow-up: memory of an audit with many pages

- The hostile test showed that `audit --depth 100` on 100 large pages runs out of memory with a 1 GB heap, in every published version.
- `limitKeptDoms`: an audit keeps the DOM of pages up to 20,000,000 characters of HTML together (4,000,000 since Task 7). A later page keeps all values that were read from it, and its DOM is parsed again when a check needs it. Audits below that size do the same work as before.
- Platform, site type and simple element checks now read their facts in one pass (`readPageFacts`), so only three checks parse such a page again. 100 pages of 500 KB: 17 s of CPU time (12 s before), and a 1 GB heap is enough.

This replaces the entry "Deferred: `audit -d 100` still holds every DOM" and the rejected bound above.

## Task 2: release rules, hostile test, score comparison, publish workflow

**Decisions**
- The rules are in `AGENTS.md`, "Release checklist". The scripts are in `scripts/release/`.
- `pnpm release:hostile` installs the packed CLI and the last published version in temporary folders, and runs each case in its own process. It has no option for a target URL: it only talks to its own loopback server.
- The limit for work is CPU time, because the load of the machine changes the time on the clock. The time on the clock is a limit for the slow servers. A failed case runs once more alone.
- Cases that only wait run all at once.
- Our own two packages are downloaded without the `min-release-age` setting of npm, because the version to compare with can be new. The setting stays active for all other packages.
- `publish.yml` gave no `--tag`. npm 11 refuses a prerelease without one. `scripts/release/publish.mjs` derives the tag from the version, and publishes nothing when the version and the kind of the GitHub release disagree. It is tested with a stand-in for npm.
- `pnpm release:scores` runs both versions one after the other on each site. A difference counts only when it shows twice and the site itself did not change between two runs of the same version.

**Rejected**
- A run in GitHub Actions: slow shared runners, and the limits would have to be so wide that they find nothing.
- Raising limits so that a case passes.

**Touches**: `scripts/release/`, `AGENTS.md`, `package.json`, `.github/workflows/{ci,publish}.yml`.

## Task 3: whole-code review (rule 2) and its fixes

Two model families read all code that reads websites or writes files, in three areas each: Claude Opus 5.6 (with its own probes) and gpt-6.2-sol (reading only). gpt-6.3-astra was asked first. It declined this kind of review for all three areas; its one partial answer lists 11 accuracy findings, which are below. Each finding was reproduced before it was accepted.

**Serious, fixed.** One site could crash a run, or make it use minutes of CPU time or gigabytes. All of these are in 0.1.0 and 0.1.1 too, as far as they were run there.

| Problem | Fix |
|---|---|
| Content in many nested ancestors was read once per ancestor: forms, scripts inside SVG, `details`, lists, question lists | The parser bounds the sum of all depths (`MAX_NODE_LEVELS`, `MAX_ATTRIBUTE_LEVELS`). This closes the whole group, not single checks |
| The source of nested SVG scripts was serialized per level | `scriptText` reads only the text of the script itself |
| A shared OpenAPI reference was followed again for each use | Followed once per file, with a limit on its length |
| Product id from a long canonical URL took quadratic time | One search |
| WebMCP files of a wide form took quadratic time | One map per form |
| Report details could exceed the longest string that JavaScript allows | `DetailRows` counts all rows and keeps the first 20,000 characters |
| A page path equal to a built-in object property stopped `generate` | Own properties only |
| Parsed JSON-LD of 100 pages stayed in memory | At most 400,000 values per page, and large JSON-LD of pages past the DOM limit is parsed when needed |
| `generate` had limits per page but none per site for Markdown, forms and FAQ text | `siteBudget`, `MAX_SITE_TEXT` |
| Redirects and links of a public site could make the CLI send requests to the private network of the user | `publicSiteGuard` in the CLI. Its first version had three gaps, see Task 4 |

**Moderate, fixed**
- A long page path gave a file name that the file system refuses, and `generate` stopped half way. Two paths could give one name, and one page was lost.
- Site text in the pull request comment of the GitHub Action was live Markdown. It is a code span now.
- Site text could hold control characters for the terminal.
- Site text could leave its cell in `product-catalog.md` and `business-info.md`.
- Swagger UI links had no time limit together.
- The search tools of a generated MCP server had no limit on the number of words.
- `isPrivateHost` missed some forms of private addresses.
- A robots.txt that is too costly to match was reported as blocking checkout and booking pages.
- The Shopify app removed tags with a quadratic pattern.
- `release:scores` compared the wrong error field, and `release:hostile` repeated runs that had crashed.

**Not accepted as serious, with the reason**
- Generated MCP servers offer the public forms and API operations of the site without a login. They send no credentials, so a caller can do only what any visitor can do on the site. A login would be a product decision.
- Generated WebMCP files keep a form that posts to another origin. The form is on the page of the owner with that target, and the browser of the visitor sends the same request without the tool.
- Output folders follow symlinks and replace files. Only the user can create those links; a site cannot. `integrate --install` refuses both.
- A generated server does not check addresses again at run time. The owner deploys it for hosts that the owner allowed.

**Open, not serious**
- Accuracy after partial reads: an oversized robots.txt loses its "truncated" mark, so later rules are not seen by the access checks, the preference checks and the generated robots.txt; a few checks report "not found" when the time ran out; a failed control request for `.well-known` files; error statuses of secondary pages whose body failed. A fix can change scores, so it needs a rubric decision.
- Logins inside URLs that a site itself publishes are copied into generated files and reports. `deploy` sends the URL as typed.
- `generate -o` and `agent deploy` replace files without a message.
- `w2agent.config.yaml` accepts more keys than the documented ones.
- The Action finds its comment by a marker that any commenter can write, uses a fixed path in `/tmp`, and third-party actions are not pinned to a commit. The publish job builds and publishes in one job.
- WordPress: the settings page shows the saved key to administrators; a post that a membership plugin hides can still give an excerpt; many robots groups are copied quadratically.
- Shopify app: no limits on response size and total text, repeated deliveries count again, the llms.txt of the app does not escape Markdown, the image runs as root.
- Hosted commands (`deploy`, `login`, `agent status`) have no size limit for answers of the w2agent API.
- Generated webhook handlers: no deadline for the outgoing request, and the secret is not compared in constant time.
- `integrate --site-url` accepts unusual characters in a host name that the user types.

**Assumptions**: a page over the new parser limits is reported by the existing "read in part" warning. No saved page and none of the 40 public sites reaches them.

**Touches**: `packages/core`, `packages/cli`, `packages/github-action/action.yml`, `packages/shopify-app/app/lib/generate.ts`, `scripts/release`.

## Task 4: gaps in the private network guard

A review of the commit of Task 3 named three gaps. Each was reproduced with a failing test first (9 of 23 tests failed), on loopback and with a fake resolver.

| Gap | Fix |
|---|---|
| `integrate` looked for the reason of an empty crawl without the guard | The guard is passed on. Every other `fetch` was checked, list below |
| One private DNS record of the start host turned the guard off | A DNS answer never turns it off. Only `localhost` and a private IP address as start do. An intranet name keeps the guard and is itself allowed, when all its addresses are private |
| The name was checked and then resolved again, with a cached answer | No cache. The address of each connection is checked when it is open and before a request is sent, through the channel `undici:client:connected` of `node:diagnostics_channel` |

**Decisions**
- The channel needs no dependency and shows the address that is really used. Measured on Node 20.20, 22.24 and 24.14, HTTP and HTTPS: the request count of a refused server is 0. The socket event `lookup` alone is not enough: Node 20 does not publish TLS sockets.
- `fetch` with an own dispatcher was rejected: it needs the `undici` package, and its version must fit the one inside each Node.
- A failed lookup is not refused by name. `fetch` looks the name up again and the connection check decides. This keeps the error message for a wrong domain, and proxies that know names which this machine does not.
- Proxy: a connection to the proxy of `HTTP_PROXY` or `HTTPS_PROXY` is allowed, also on a private address. Tested with a loopback proxy on Node 22 and 24.
- 198.18.0.0/15 is not treated as private: some VPN and proxy tools answer it for every public name.

**Checked calls**: core calls `fetch` only inside `guardedFetch` (`shared/fetcher.ts`). Its callers all pass the hook: `fetchPage`, `fetchText`, the agent user-agent probe (`audit/crawler.ts`), `audit/checks/{agent-auth,bot-accessibility,discovery,protocols}.ts`, `audit/shared/{mcp-probe,oauth-discovery}.ts`, `shared/openapi.ts`, `generate/engine.ts`. In the CLI, `classifyEmptyCrawl` was the only one without it. The other CLI calls (`deploy`, `login`, `agent status`, `agent update`) go to the w2agent API, not to a site. The connection check covers every `fetch` of the process, also one that forgets the hook.

**Open limits**
- The channel is marked experimental in the undici documentation. If a later Node drops it, only the check by name is left. `tests/target-guard.test.ts` fails then.
- Behind a proxy, names that only the proxy can resolve are not checked.
- An intranet start whose name later gives another private address reaches that address.
- The guard is in the CLI. Users of the core package must pass `isAllowedTarget`, and core does not check the address of the connection for them.
- Intranet sites that redirect to another private host need `--allow-host` now.

**Touches**: `packages/cli/src/target-guard.ts`, `packages/cli/src/commands/`, `packages/core/src/shared/url-policy.ts`, `docs/CLI-AGENT-MODE.md`, `packages/github-action/tests/action.test.mjs`.

## Task 5: findings of the whole-run review

Two reviewers read the whole run and the guard fix: one fresh Claude reviewer and one of another model family. Each finding was reproduced with a failing test or a direct probe before its fix, except where the table says otherwise. This entry replaces the statements of Tasks 3 and 4 that it contradicts.

| Finding | Result |
|---|---|
| A public name that starts like a private address (digits and a dot) counted as private. As a start it turned the guard off; as a link it was refused | Fixed: the IPv4 patterns apply to a complete address only |
| The first DNS answer of a start name could make that name exempt for each address and port | Fixed: an intranet start is allowed only at the addresses of its first answer and on the ports 80, 443 and its own. Never at a link-local address |
| IPv6 literals of a proxy or of `--allow-host` did not match, because Node reports them without brackets | Fixed |
| Two runs in one process share connections and the subscription | Not changed: the CLI has one run per process. Written at the function |
| `compare-scores.mjs` excused any score change when only the text of the response time check changed | Fixed: only a changed score of that check excuses it, and the scores of the other categories must be equal |
| A release tag that is not the version of the commit ended green and published nothing | Fixed: it fails |
| The hostile test accepted a stack trace as an "error message", and repeated a native crash | Fixed |
| JSON-LD over the limit hid the later blocks without a warning | Fixed: only the large block is skipped, and the page counts as read in part |
| With `--sections`, other pages could use the text limit of the site first | Fixed |
| A document that the caller changed was read with old references | Fixed |
| A name with a hash could still be used twice | Fixed |
| Long file names and ordinary names in the product catalog changed against 0.1.1 | Fixed: names up to 255 bytes stay, and only characters that end a cell or start HTML or a link are escaped |
| Many inline images inside 52 levels were over the attribute limit | Limit doubled: a page of 2 MB can have 100 levels. New hostile case |
| Five fixes had no test that fails without them | Tests added |

**Decisions**
- The wall limit of the four hostile cases that only wait is now 300 s, not 240 s. The run ends after the sum of its request time limits, which is 232 to 239 s for "100 pages never answer" (276 to 284 s since Task 7). 0.1.1 does not end at all.

**Open limits**
- A start name of which the owner controls the DNS can still point to one private address on port 80, 443 or its own port. This is the same as an intranet site, and the CLI cannot tell them apart. The answer goes to the user only.
- An intranet site whose addresses change during the run, or with links to its other ports, needs `--allow-host`.

**Touches**: `packages/cli/src/target-guard.ts`, `packages/core/src/{audit,generate,shared}`, `scripts/release/`, `.github/workflows/publish.yml`, `AGENTS.md`, `docs/CLI-AGENT-MODE.md`.

## Task 6: metadata addresses in another spelling

A review of the commit of Task 5 found that the guard read an address in two ways. `isPrivateHost` decoded IPv4 inside IPv6, the check for link-local addresses did not. A start name with such an address counted as an intranet site. Tests first: 21 of 60 guard tests failed. Four of them were the opposite error: an intranet site was refused when the DNS answer and the connection spelled its address differently.

**Decisions**
- `canonicalHost` in `shared/url-policy.ts` is the one place that decodes. `isPrivateHost`, `isMetadataHost`, the guard, the `--allow-host` list and the proxy list all use it, and addresses are compared only in this form.
- `isMetadataHost`: link-local ranges, and exact metadata addresses outside them. Taken from the documentation of AWS, Google Cloud, Oracle Cloud, Alibaba Cloud and Azure; the one of Scaleway from the cloud-init documentation. Exact addresses, because private networks use the ranges around them. The local NAT64 range 64:ff9b:1::/48 is refused as a whole, because its IPv4 address cannot be read without the settings of the network.
- The Azure address is public, so a public start could reach it too. It now counts as private.
- `--allow-host` stays the choice of the user and goes before all of this.

**Open limits**
- A provider with another metadata address outside the link-local ranges is not in the list.

**Touches**: `packages/core/src/shared/url-policy.ts`, `packages/core/src/index.ts`, `packages/cli/src/target-guard.ts`, `docs/CLI-AGENT-MODE.md`.

**Recheck of Task 5 by the other model family**: the open part of the link-local rule is the subject of this task. Also fixed: a host of `--allow-host` waited for a local DNS answer; a stack trace without a location passed the hostile test; the FAQ tests used a question that the quality filter drops, so they did not test the limit. Not changed: the 300 s limit (reason in Task 5); a different order of equal categories counts as a difference in `release:scores`, which only makes it stricter; catalog names keep `*` and `&`, as in 0.1.1; titles of up to 100 pages stay in memory after the text limit. The attribute limit allows a full 2 MB page a little under 100 levels.

**Recheck of this task by the other model family**: the shared decoder, the exact addresses and the FAQ tests are confirmed. Fixed after it: a metadata address as start URL turned the guard off, now only that address is allowed; `wiki.` and `wiki` counted as one name; a NAT64 address with a zero high word was not decoded, now all eight groups are read; an allowed start host was looked up. Not changed: same-origin actions of a site opened through a local NAT64 address are refused, as for each private address.

## Task 7: long values of a page, and pages that cost an audit too much

The hostile test had no case with one very long value on each page. `generate` failed on 100 pages with a title, description or share image of 2 MB, in 0.1.1 too. The same search found more. Tests first: 28 of 36 failed before the fix.

| Problem | Fix |
|---|---|
| Title, description, share image, publication time, product and business fields had no limit, and several files repeat them for every page | `generate/field-text.ts`: text is cut at 10,000 characters, a longer URL is left out. At most 200 opening hours, 20 days each. Each kept value is a copy, because V8 keeps the whole text for a piece of it |
| The questions in `schema-org.json` had no site limit | They share the 20,000,000 characters of `faq.json` |
| Each generator parsed each page again (993 parses for 100 pages) | One pass reads all values (at most 202 parses) |
| `audit --depth 100` on pages of only links ran out of memory with a 1 GB heap | Pages after the first 4,000,000 characters of HTML keep no DOM, no list of more than 2,000 entries and no JSON-LD of more than 5,000 values. The checks read small facts instead |
| A site that asks to wait (`Retry-After`) could use the time budget, and pages were lost | The first ten pages of the main crawl are always read |
| With a homepage that never answers, `runGenerate` returned files made from empty templates. The CLI wrote nothing and ended with exit code 1 already, but gave no reason | The CLI names the reason. `runGenerate` rejects with an `AuditError`. A platform that the user chose still gives its files |
| A direct connection to the address of the proxy counted as use of the proxy | Only the socket to the proxy, or TLS on top of it, counts. Tested with loopback proxies over HTTP and HTTPS on Node 22 and 24 |
| `fec0::/10` and `::ffff:0:0:0/96` counted as public | Private |

100 pages of only links, `generate` with all formats: 143 s of CPU time before. The cause was the parse per generator, and about 100 searches of the whole document per parse that each walked the tree. The hostile test measured 71 to 74 s on the final code with six runs at once, 0.1.1 runs out of memory.

**Decisions**
- The form method needed no limit: this line accepts only GET and POST.
- The hostile test checks the text of an expected error, exit code 1, and that a site of 100 pages gives a report or Markdown files for all of them. "Only links" has 99, because its dead link takes one place.
- The new cases use the ordinary limits of 20 s of CPU time and 1,500 MB where they can.

**Reviews**: one fresh Claude review and one by gpt-6.2-sol of the whole diff, both with a full reading of `target-guard.ts` and `url-policy.ts`. Then the second model checked each round of fixes, six times. The serious findings were the kept text behind a cut value and the proxy exemption. Both are fixed. The last checks gave only the open points below.

**Open, not serious**
- "100 pages never answer" takes 276 to 284 s of the 300 s that the test allows. The first ten pages cost about 45 s more than before.
- JSON-LD of an array nested thousands of levels deep can change the result of two checks. It depends on the free stack, in 0.1.1 too.
- The link crawl of `generate`, used when the main crawl gave at most one page, can still stop before ten pages.
- A body that stalls after its headers is reported as "Could not reach", not as a timeout.
- More than 1,000 matching links with different paths on one page can hide a cart or booking link, and more than 100 search templates that are not allowed can hide one that is.
- A link such as `https:checkout` on a page of another origin can hide a `/checkout` link of that page.
- Equal long answers on many pages use the limit of the FAQ once per page.
- The first DNS lookup has only the time limit of the operating system. `http://ip6-localhost/` as start turns the guard off, like `localhost`. 6to4 addresses (2002::/16) with a private address inside count as public.

**Touches**: `packages/core/src/{adapters,audit,generate,shared}`, `packages/cli/src/{target-guard,agent/output,commands/generate,commands/mcp}.ts`, `scripts/release/`, `docs/GENERATE.md`.

## Audit

Results for commit 6f14b14, versions 0.1.2 and 0.2.2. Later commits change only one unit test and this file.

| Check | Result |
|---|---|
| Hostile test, candidate against 0.1.1 | PASS, 92 of 92, 448 s |
| Hostile test, 0.1.1 as the new version against 0.1.0 | Run before Task 7: FAIL as it must, 8 of 14 selected cases, exit 1. In the run above, 0.1.1 fails `generate` for each of the five long values: memory for title, description and share image, just over 20 s of CPU time for product and business fields |
| Scores of 40 public sites against 0.1.1 | 40 compared, 0 different. In the run, 0.1.1 gave no report for one site; a second run of that site compared it |
| Reports of 40 saved pages against 0.1.1 | Identical |
| Generated files of these pages against 0.1.1 | 569 identical. Different: the query limit in `mcp-server/server.ts`, and one page that 0.1.1 lost because another page had its file name |
| Unit tests, uncached | core 3621, CLI 515, Astro 45, Docusaurus 19, Nuxt 64, Shopify app 33 |
| Integration, evals, agent surfaces, release scripts, lint | PASS |
| Packed files on Node 20.20, 22.24 and 24.14 | Clean install, `audit` and `generate` work, `npm audit` reports 0 |

**Corrections to earlier entries**
- The statements of Task 3 on `publicSiteGuard`, and of Task 4 on DNS answers and intranet starts, are replaced by Tasks 5 and 6.
- The FAQ limit of Task 3 had no test that could fail until Task 6. Nine fixes, these included, were each removed once at the end: a test failed each time.
- "A few minutes" for the hostile test is 6 to 8 minutes.

**Deferred from the last recheck**: `--allow-host` with an IPv4 address and a final dot does not match. It fails closed, and the notice shows the right spelling.

**Models**: rule 2 asks for two model families. The first choice for the second family declined the security brief, so another model of that family (gpt-6.2-sol) did that review and all fix rechecks.

**Limits of this evidence**
- Every hostile case starts at 127.0.0.1, where the guard is off. The guard is tested by its unit tests, a probe with a loopback proxy and the run on public sites.
- On two hostile pages the score is lower than in 0.1.1, inside the tolerance of 2: deep JSON-LD 18 to 16, 100 pages of nested lists 29 to 28 in one run.
- The guard needed six rounds of fixes. The second reading of both files as a whole is done (Task 7).

**Open, because they need publishing**: rule 3 (trial version on `next`, real install) and rule 4 (one day between).
