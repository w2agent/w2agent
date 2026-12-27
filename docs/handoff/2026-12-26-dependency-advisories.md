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

## Task 3: findings of the whole-run review

Two reviewers and one security review read the branch. Each finding below was reproduced before the fix. The 180 page shapes of task 1 had missed them: that test had no `robots.txt` with many agents in one group, no OpenAPI body, no slow server and no nested forms.

| Finding | Before | After |
|---|---|---|
| A login form whose password field is after a limit became a public form tool. New in this branch. | tool written | no tool |
| Radio fields and forms were not counted in the form limit. New in this branch. | not limited | counted |
| Hundreds of nested forms around many inputs, audit of 2 MB | more than 40 s | 5.7 s |
| `robots.txt`, one group with many agents and many rules, less than 1 MB | out of memory | 0.1 s |
| 16,000 cart links against 16,000 robots rules | 15 s, quadratic | 1.0 s |
| 30,000 agents and 30,000 `Content-Signal` lines | minutes | 0.1 s |
| OpenAPI file where every operation shares one large schema | out of memory | 0.7 s |
| OpenAPI title that is a deeply nested list, `generate` | crash | ignored |
| A server that sends its headers and then no body, or one byte now and then | no end | the request ends after 30 s |
| A URL with a w2agent API key in its path, in a printed command | key shown | placeholder |

The robots, OpenAPI and slow server problems are older than this branch. They are fixed here because the purpose is that a hostile site cannot stop an audit.

### Decisions

- **Forms fail closed.** A page over any limit, of the parser or of the form data, gets no form tools. A partly read form can be a login.
- **All growth of the form data goes through two functions,** one for a field and one for an option, and each form's own attributes are counted. The simpler design, only the limits on elements and depth, is not enough: 100,000 elements and 512 levels still allow 50 million field copies.
- **`parseRobots` in `packages/core/src/shared/robots.ts`** gives robots-parser only the rules of the agent that is asked for. robots-parser copies each rule to each agent. A test compares both on 3,000 random files.
- **OpenAPI:** the 15 probed paths are read one after the other, and reading stops at the first valid file. Text fields accept only text. Parameters without a name are ignored.
- **A body has 30 seconds,** or the request timeout if that is longer. A body that takes longer counts as unreadable, like a broken connection.

### What happens at each limit

| Limit | When it is reached | Decision that depends on it |
|---|---|---|
| 512 levels, 100,000 elements, 250,000 attributes per page | the rest of the page is not read; the report lists the page | forms: none offered |
| Form data, 4,000,000 characters per page | no form is offered | the same |
| Joined text, 4,000,000 characters or the page size | the text is cut | none |
| Markdown, 4,000,000 characters or twice the page | the text is cut | none |
| `<details>` answers, 4,000,000 characters | further answers are left out | none |
| OpenAPI data, 4,000,000 characters or 200 endpoints | further endpoints are left out; an endpoint is never cut | the origin check of the server URL runs before it |
| OpenAPI links on the homepage, 50 links or 60 s | further links are not followed | none; the origin check runs first |
| MCP candidates, 2 | further links are not probed | none |
| Robots matching, 2,000,000,000 pattern × path characters | the URL counts as blocked | cart and booking checks: fail closed. The agent access check asks only for `/` and cannot reach it |
| Listed usage signals, 4,000,000 characters | further signals are not listed | the training opt-out is read from every line, also after the limit |
| Body time, 30 s | the resource counts as unreadable | none |

Core makes no decision from `noindex`. The credential filters read the whole URL and have no limit.

### Rejected

- **`<url>` in the WordPress notes is shell syntax** (reviewer). It is fixed text that tells the reader to put in a value, used across the docs. No value from a site is in it.

### Known differences

- parse5 8 writes `<` and `>` in attribute values as `&lt;` and `&gt;`, as the current HTML standard says. Markdown shows it only where page source is copied, for example a `<textarea>`. No saved page has this.
- A `<loc>` in a sitemap may now hold the line separator U+2028. The old expression refused it.

### Deferred

- `parsePage(page).$` is shared by all checks. A check that removes nodes would change it for the others. No check does.
- A server that delays every response can still make an audit slow: each request has its own limit, and there is no limit for the whole run. With every path stalled, the audit ended after 95 s.

Touches: `packages/core/src/shared` (`robots.ts`, `fetcher.ts`, `openapi.ts`, `command-url.ts`), `packages/core/src/generate/html-to-markdown.ts`, the checks that read robots.txt, forms and usage preferences, their tests.

### Second round: the recheck of these fixes

A second review of the fixes found six more defects. All are fixed, each with a test.

- An OpenAPI server URL that is not text was read as "no server", so the origin check was skipped. The file is refused. New in the first round.
- `parseRobots` searched all groups again for each URL, and an empty user agent did not use the `*` group. New in the first round.
- A page cut at the download limit of 2 MB still offered partial forms. `fetchPage` now marks such a page with `htmlTruncated`, and it gets no form tools. This is older than the branch.
- The size of an OpenAPI endpoint was measured by building its text, which references can make many gigabytes long. Lengths are now added up.
- A tab inside an API key hid the key from the filter of printed commands, and the URL parser then removed the tab. The filter now reads the final text.

Two download limits are older than this branch and belong in the table of limits:

| Limit | When it is reached | Decision that depends on it |
|---|---|---|
| 2 MB per page | the rest is not read | forms: none offered |
| 1 MB per text file | the rest is not read. A cut OpenAPI file is not valid JSON and is ignored | `robots.txt`: rules and opt-outs after 1 MB are not seen. Google stops at 500 KiB |

### Third round

The recheck of the second round found one more real defect: a `type` list with hundreds of thousands of entries was read again for each reference to it. A list of more than seven types is now ignored. One of the new tests measured time and failed once on a busy machine; it now counts calls.

Not changed, with the reason:

- The OpenAPI limit counts characters, not JSON escapes. Escapes make the output at most six times longer, so it stays limited.
- A server URL of `null`, `0` or `false` means "no server", as before this branch. The generated server then uses the site itself.
- When the first linked OpenAPI file is refused, later links are not tried, as before this branch.
- `https://x.test/w2a_key/../safe` is shown as `https://x.test/safe`. The key is not in it.

## Audit

Corrections to earlier entries:

- Task 1 says that 180 page shapes gave no timeout and no crash. That was true for those shapes, and they were not enough: see Task 3. The final code was tested with 375 page runs at 200 KB and 2 MB, 194 crash shapes and 61 runs against a hostile server. None hung, crashed or ran out of memory.
- Task 1b says that after the form limit "no more fields are read". Since Task 3 the page gets no form tools at all.
- The first full test run on Task 2 stopped at a formatting error, so the tests had not run on that commit. They ran on every later round.

Results on the final code (`4bd0776`):

- Build, lint, all package tests and the agent surface tests pass: core 3458, CLI 444. The 93 network integration tests and 140 eval tests passed on `87107b9`, before Task 3, and were not run again.
- `npm install` of both packed files in an empty folder: 0 advisories. 0.1.0 has 12 (11 high, 1 moderate). 34 packages instead of 47, and 7.9 MB instead of 19.7 MB.
- Packed size: `w2agent` 60 KB (was 60 KB), `@w2agent/core` 376 KB (was 357 KB). The only new files are the four new modules in `dist/shared`.
- `w2agent --version` and an audit of example.com work from that install on Node 24 and Node 22.24. Node 20.19 was not tested.
- Old and new CLI on six public sites: equal scores. Only the measured response times differ, and the response time check that uses them.
- 44 saved pages: the only difference is the new function in the WordPress plugin.

Deferred, from the last review: three tests would miss an unlikely regression. The type list test checks the result and not the order of the checks; the two call-count tests in `robots.test.ts` do not see work done while the file is first read, or a search that does not use `Set.has`.
