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
- Parsed pages: `shared/page-facts.ts`. `generate` parses each page once for all detection facts and keeps small values, not DOMs. Audits keep the shared `parsePage` result. Parse count for a 100-page run is the same before and after: 202 for `llms-txt` only, 402 for the default formats.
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
- A retried page (for example a long `Retry-After`) may count as slow. It needs more than 120 s of such pages to matter.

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
- `limitKeptDoms`: an audit keeps the DOM of pages up to 20,000,000 characters of HTML together. A later page keeps all values that were read from it, and its DOM is parsed again when a check needs it. Audits below that size do the same work as before.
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
