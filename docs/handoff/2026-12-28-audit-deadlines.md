# Time limits for slow websites

Branch `implement-loop/2026-12-28-audit-deadlines`, from `9abb292`. Not pushed or published.

## Task 1: carry the time limits over from the 3.1 line

The limits exist on a branch of the rubric 3.1 line (`5730408..263e274`). Its tests were run against this line first, to see what is missing here.

| Behaviour of that branch | On `9abb292` |
|---|---|
| Limits on parsing, text, forms, FAQ, robots lines, OpenAPI references, event streams, long product URLs, file names; one parse per page; long fields and business data; `isPrivateHost` by value; safe text in generated files | present |
| `pageDeadline` and `deadline` for an audit and for `generate`, with an `AuditError` of kind `timeout` | missing, now here |
| No request after `deadline`, also in abandoned work | missing, now here |
| Warning `pages-not-read` | missing, now here |
| `unreadPages`, `unansweredUrls`, `isUnanswered`, export of `slowPageBudget` | missing, now here |
| `generate` stops between two pages at `deadline` | missing, now here |
| `generate` rejects when the homepage does not answer | present, also without a deadline; a chosen platform is the exception here |
| 10 pages are always asked for without a deadline | present |

Values that differ on purpose and did not change: 60 and 20 million characters of page text and form text for a site (30 and 10 there), 4 million characters of HTML with a kept DOM (20 there), zod 4 in generated servers (3 there).

**Decisions**
- The deadline is not a part of `isAllowedTarget`, as it is on the other branch. There, a wrapper refuses late requests. Here, four places use `isAllowedTarget ?? defaultGuard(...)` for addresses that the website declares, and a wrapper would switch that guard off. The deadline travels in an `AsyncLocalStorage`, and `guardedFetch` reads it. The hook of the caller stays the same object.
- In a run with a deadline and no hook, `guardedFetch` follows redirects itself, so that no redirect is followed after the deadline.
- Without `pageDeadline`, the page crawl stops at `deadline`.
- Also limited, and only on this line: files that the website declares, child sitemaps, the login check after the other checks, and the homepage of an audit with prefetched pages.
- A deadline more than 24.8 days ahead works. `setTimeout` alone would fire at once.
- `crawlSite` ends without an error when only pages are left at `deadline`. `runGenerate` then rejects, because it has no time left to convert the pages.
- An audit with a deadline works on copies of the prefetched array and metadata object. The checks keep answers for these objects, and a late refusal must not reach a later audit.
- The sitemap fallback of this line can also be stopped. Its pages count as unread only when no selected page is unread.

**Rejected**
- An abort of the requests that are in progress at `deadline`: the abort can reach a check as an answer of the site before the run ends.

**Assumptions**
- Every request of a run goes through `guardedFetch`. Check: no other call of `fetch` in `packages/core/src` outside generated code.

**Deferred**
- When the page deadline ends the read of a child sitemap, the number of its pages is not known, so there is no warning.
- Without a deadline the pages of a run are the same as before. A crawl of more than 10 pages that used up the 120 s now also gets the warning.

Touches: `packages/core/src/shared/{deadline,fetcher}.ts`, `src/audit/{crawler,engine,types}.ts`, `src/generate/{engine,types}.ts`, `src/index.ts`, tests, `docs/architecture/audit-engine.md`, `docs/GENERATE.md`.

## Task 2: header and change log of the specification

The header names core 0.2.2. The entries for v1.1, v1.2 and v1.3 said that the measured change is pending; they now give what `docs/RUBRIC-CHANGELOG.md` says. A paragraph about time limits is new.

Touches: `docs/spec/agent-readiness-spec-v1.0.md`.
