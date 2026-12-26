# Dependency advisories and hostile pages: w2agent 0.1.1, @w2agent/core 0.2.1

Branch `implement-loop/2026-12-26-dependency-advisories`, from `146f599`. Not pushed, tagged or published.

## Task 1: remove the advisories and make an audit safe against a hostile page

### What was measured

`npm audit` in an empty folder with the 0.1.0 and 0.2.0 tarballs: 12 findings (11 high, 1 moderate). They come from two direct dependencies of core: `cheerio` 1.2.0 (parse5 7, css-select 5, css-what 6, domutils 3, htmlparser2) and `zod` 3.

The advisories are reachable. A page of 100 KB was enough to keep `runAudit` busy for more than 40 seconds; the crawler accepts 2 MB. The causes, by share of the cost:

- parse5 7 and domutils 3: nested or unclosed elements, many attributes.
- Behaviour the HTML standard asks for: parse5 copies every open formatting element into each new block, so a small page builds a very large tree. No version of parse5 fixes this.
- Our own code: about 20 regular expressions that restart at every `<`, one `find` per form label, one parse per check, and one text walk per nested element.
- Crashes: recursion on deep trees, JSON-LD `null`, a JSON-LD `@context` whose `toString` is not a function, very wide `@graph` lists, and an input `id` that holds a quote.

### Decisions

- **Drop cheerio and use parse5 8, css-select 7 and domutils 4 directly**, behind one file: `packages/core/src/shared/dom.ts`. It has the subset of cheerio that core uses. Cheerio's main branch has the fixed majors, but they are not released and it will need Node 22.19 or later.
- **Limits on each page**: 512 nested nodes, 100,000 elements and comments, 250,000 attributes. In a sample of 40 public pages the maximum was 35 levels, 18,200 elements and 14 attributes on one element. A page over a limit is read up to the limit, and the report gets the warning `html-limits-exceeded`.
- **Parse each page once per audit** (`parsePage`).
- **Linear scans** in `packages/core/src/shared/html-scan.ts` replace the regular expressions.
- **zod 4.** Core does not import zod at run time, so it is now a dev dependency. Generated servers ask for `zod ^4.6.7` and `@modelcontextprotocol/sdk ^1.25.0`, the first SDK line that accepts zod 4.
- **Node 20.19.0 or later** (was 20.18.1). The fixed packages need it.
- **`generate` has limits too**: 4,000,000 characters of markdown (or twice the page size, if that is more) and of `<details>` text per page. Nested tables, lists and articles repeat their content.
- **At most 50 OpenAPI links from the homepage are fetched**, for up to 60 seconds. They are fetched one after the other, so a page of links could hold an audit for hours.

### Advisers

Fable and gpt-6.3-astra read the same brief. Both chose the direct parse5 and css-select option, and both corrected the brief: parse5 8.1.1 is linear in nesting depth and attribute count, so no guard in front of the tokenizer is needed.

- Followed from Fable: keep the part of a page inside the limits and add a warning, 100,000 nodes, one parse per page, no selectors built from page data, cheerio kept as a dev dependency to compare results.
- Followed from gpt-6.3-astra: `<noscript>` content shares the budget of its page, a limit on attributes, form labels looked up by exact id.
- Not followed from gpt-6.3-astra: fail the audit of a page over a limit (one odd page would deny a report, and the public `parseHTML` would throw); 50,000 nodes; minor versions instead of patch versions (see Deferred).

### Rejected

- **Bundle a patched cheerio.** It hides the packages from `npm audit`, and we would have to ship their licences and follow their advisories by hand.
- **Only a guard in front of cheerio.** The advisories stay in `npm audit`, and a scan that is not a parser disagrees with the parser.
- **npm `overrides`.** They apply only in the root project, not for people who install w2agent.
- **Wait for cheerio.** No release date.

### Assumptions

- Callers use only the listed subset of `parseHTML(...).$`. A caller that passes its own cheerio document to the local-business functions still compiles and works; a test checks it.
- One audit covers at most a few tens of pages. Ten hostile pages of 2 MB need about 1 GB of memory.

### Known differences

- `parseHTML` returns one more field, `truncated`.
- parse5 8 closes an SVG `<title>` that holds an unclosed HTML element in a different place than parse5 7. No saved page has this.

### Verification

- Full JSON of the audit, `parseHTML`, markdown and `generate` for 40 saved public pages and 4 repo fixtures: identical before and after, except for `truncated`.
- Random tag soup, old build against new build: no other differences.
- 180 hostile page shapes at 200 KB, 400 KB and 2 MB: no timeout and no crash.

### Deferred

- `parseHTML(...).$` is no longer a `CheerioAPI`. A caller that uses other cheerio methods on it will not compile. Strict semver would make this core 0.3.0; the version was set to 0.2.1 by the task.
- `pnpm audit` in this repo still reports cheerio, because the comparison test uses it. It is not installed for users.
- `docs/SMOKE-TESTS.md` and `evals/` keep `0.1.0`: the first is a dated record, the second is test input.

Touches: `packages/core` (parser, checks, adapters, crawler, generators), version pins in the docs, the plugin manifests and the GitHub action.

## Task 1b: text and form fields that a page can multiply (security review of task 1)

Two findings, both real, both in `generate` (the audit does not run this code). CPU time and peak memory of one page of 200 KB / 400 KB / 2 MB, on one machine:

| Shape | Before | After |
|---|---|---|
| Fields and labels that share one id | 0.9 s / 3.1 s / more than 40 s | 0.3 s / 0.4 s / 1.6 s |
| 500 nested `<main>`, `<article>` or `role=main` around one text | 0.3 s / 0.3 s / crash (`Invalid string length`) | 0.2 s / 0.3 s / 1.0 s |
| Forms that share one id, and outside controls for it | 3.7 s, 0.8 GB / 15 s, 2.5 GB / more than 40 s | 0.3 s / 0.4 s / 1.2 s, 0.4 GB |
| Radio or checkbox groups with different values | 0.2 s / 0.4 s / 2.7 s | 0.2 s / 0.3 s / 0.9 s |

The last two came from the search for the same patterns in other places.

### Decisions

- The text of a label id is read once per page.
- The forms of one page may add up to 4,000,000 characters. After that, no more fields are read.
- `text()` of several nodes stops at 4,000,000 characters, or at the page size if that is more. Nodes that are not nested cannot reach it. The limit is in `dom.ts`, so it covers every caller.
- Option values are compared through a set.

### Rejected

- Only the first label of an id, or only the outermost match: both change the result for ordinary pages.

Touches: `packages/core/src/shared/dom.ts`, `packages/core/src/generate/html-to-markdown.ts`, their tests.

## Task 2: hosts and URLs in shell commands

A host may legally hold `&`, `'`, `"`, `$`, `;`, `(` or a backtick. The crawled URL went unchanged into commands in the generated install notes and the Next.js fallback route, and the WordPress admin page printed `home_url()` in a command. In a test, `sh` ran part of such a host as a command. The CLI quoted its commands for POSIX shells only; `cmd.exe` does not read `'…'` as quotes.

### Decisions

- **One function, `commandUrl` in `packages/core/src/shared/command-url.ts`.** It returns the URL when it starts with http(s) and has only letters, digits, `_ . - /` and a port. Otherwise it returns `https://your-site.example`. A URL with `@`, an encoded `@` or a backslash is always replaced, because it can hold credentials. An international domain name is written in its ASCII form.
- **A placeholder, not the origin.** A shorter URL would look correct and point at a different page.
- **The CLI's `npxCommand` no longer quotes.** Site URLs go through `commandUrl`. Other values that are not safe become `./your-folder`, `your-site.example`, `YOUR_VALUE` or `YOUR_API_KEY`. The `next` arrays in JSON output are not shell text and did not change.
- **The WordPress plugin has the same filter in PHP**, followed by `esc_html`.
- **The Next.js routes escape the URL inside their string literals.** A host with a double quote could end the literal and add code to the generated route. This was not in the request, but it is the same input in the same files.

### Known differences

- A printed command for a URL with a query, for example `/?a=1&b=2`, now shows the placeholder. It was quoted before.

### Checked and not changed

- The generated build scripts call `execFileSync` with an argument list, without a shell, and write the URL with `JSON.stringify`.
- `setup.sh` for the Cloudflare server uses fixed names only.
- `packages/wordpress` and `packages/shopify-app` print no command with a variable.

### Verification

- Every generated note and script for 12 hostile hosts: no part of the host in a command, valid TypeScript and JavaScript syntax. `sh`, `bash` and `zsh` run the commands against a stand-in `npx` and pass one plain URL.
- PHP 7.4 and 8.3: `php -l` passes for the plugin, and its filter gives the expected result for nine URLs.
- `cmd.exe` and PowerShell were not run. The allowed characters have no meaning there.

Touches: `packages/core/src/shared/command-url.ts`, the adapter templates, `packages/cli/src/agent/output.ts`, their tests.
