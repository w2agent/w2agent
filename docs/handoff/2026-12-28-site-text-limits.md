# Limits for text and files that a website or project controls

Branch `implement-loop/2026-12-28-site-text-limits`, from `58c5721`. Not pushed or published. Tasks 1 and 3 are also on the 3.1 line, see `2026-12-26-core-0-2-0-hardening.md` there.

## Task 1: output that grows faster than the page

A small site could fill the memory of `generate`. The table gives all files of one run and the peak memory of the process, for 11 gzipped pages of 1.9 MB and a heap of 1 GB.

| Page content | Files before | Files after | Memory before | Memory after |
|---|---|---|---|---|
| Form control with a long name of `<` | out of memory | under 0.1 MB | | 188 MB |
| Many names of 900 `<` | out of memory | under 0.1 MB | | 293 MB |
| Form actions with many quotes | out of memory | under 0.1 MB | | 174 MB |
| Many small forms, Next.js files | 239 MB | under 0.1 MB | 1,840 MB | 480 MB |
| Control characters in text | 167 MB | under 0.1 MB | 744 MB | 209 MB |
| Control characters in an FAQ answer | 509 MB | under 0.1 MB | 1,282 MB | 230 MB |
| Plain text, Next.js files | 86 MB | 55 MB | 553 MB | 546 MB |
| A mix that fills each limit, Nuxt files | 425 MB | 61 MB | 1,854 MB | 429 MB |

**Decisions**
- A control name, option or control value, form id, form name or type over 1,000 characters is left out, because a cut one names something else. A label is cut there. A form with such a control name is not offered. Neither is one with an action over 2,000 characters, or with a required radio button or checkbox whose value is too long.
- The forms of a page have at most 1 MB of data (4 MB before), those of a site 5 MB (20 MB before).
- The two WebMCP files have at most 8 MB together, measured on the text that is written. The form tools of a generated server have at most 10 MB, from an estimate that is higher than each of the three server templates. A form that does not fit is left out, and later ones can still fit.
- Page text, titles, single values and FAQ entries lose the C0 controls except tab and line feed, DEL and the C1 controls. Vertical tab, form feed and carriage return become a space, because they separate words.
- The limits for page text, FAQ text and API files count the bytes that JSON writes. The limit for the text of a site is 15 MB (60 million characters before), because the text is written three or four times. The FAQ limit is 5 MB (20 million characters before), because three files hold it.
- The products of a site have at most 3 MB of data, and the titles and descriptions of pages count as page text. Before, 100 pages with long product values gave 90 to 135 MB of files. Products after the limit are left out.
- Options without a value count too. Many forms can point at one select, and each form reads all its options.
- A site with more than 15 MB of text keeps every page, but the later pages are cut: 20,000 bytes are kept free for each page that is still to come. 15 MB is 150 KB of text for each of 100 pages. A later page that starts with one paragraph over its part is left out.

**Other output with the same growth**

| Writer | Growth of one character | Limit |
|---|---|---|
| `JSON.stringify` (`pages.json`, `faq.json`, `products.json`, `business.json`, `openapi.json`, `schema-org.json`) | 6 for a control character or a lone surrogate, 2 for a quote or backslash | the limits above; single values have at most 10,000 characters |
| `yamlScalar` (front matter) | 6 for a control character | titles have at most 10,000 characters |
| `toScriptSafeJson` (`webmcp.js`, and its copies for PHP, Liquid and the script components) | 6 for `<`, `>` and `&`; a name is written several times | WebMCP limit |
| `escapeAttr` (`declarative.html`) | 6 for a quote | WebMCP limit |
| JSON of `webmcp.js` (`WebMcpScript.tsx`) | 2 for a quote or backslash of the script | WebMCP limit |
| JSON inside JSON, and `URL.href` (form tools of a server) | 4 for a quote or backslash; 9 bytes for a CJK character in an action | limit for form tools |
| `mdCell` (product catalog, business info) | 9 bytes for a CJK character in a URL | 10,000 characters for a value |

**Measuring costs no more than the limit.** A text is measured only when its plain length still fits, and a sum stops at its limit. Checked: `textLength`, `MarkdownLines.push`, `fieldText`, `faqReader`, the length of the finished text of a page, `charge` in `extractForms`, `formToolSize` with the names for the README, the size of the WebMCP files, title and description (once per page, at most 10,000 characters each), products (once each, at most 10,000 characters per value), options (counted, not measured). The first four needed a change.

## Task 2: project files that `--install` reads

A project folder can come from someone else. A link to a device or a pipe stopped the command, and a folder with the name of a file ended it with an error.

**Decisions**
- `install/project-file.ts` is the one reader for all adapters: a regular file, after links are followed, inside the project, at most 1 MB. All else is read as "no file".
- One exception: `node_modules/next/package.json` and `node_modules/nuxt/package.json` can be outside the project, because a workspace keeps installed packages in one place. They must still be regular files of at most 1 MB. Without this the version of the framework is unknown in a workspace.
- An own settings file (`next.config`, `nuxt.config`, `astro.config`, `docusaurus.config`, `package.json`) that is not read gives a warning, because the plan then uses default settings. A link from an application to a shared file above it is the likely case. Before, such a link was followed.
- An installed file is compared with the new one only when both have the same size.
- A `wp-config.php` that is not read gives a warning, and the default plugin folder is used. Some hosts keep this file outside the site folder behind a link. Before, `WP_PLUGIN_DIR` was read from there.
- Comments in `nuxt.config` are removed in one pass, and only the first 50 places that name `srcDir` or `dir` are read. The old patterns took quadratic time, for example on a file of line breaks.

## Task 3: tables inside tables

A table reads the text of each cell, which includes the tables inside it. The limit counted that text after its outer spaces were removed, so 120 nested tables around 1 MB of spaces were read 7,261 times. A page may now read 50 million characters of cell text. The table that goes over this limit ends there.

## Task 4: a secret in the start URL

**Decision**: the crawl uses the start URL as it was typed. Before any file is written, parameters with a well-known secret name (`token`, `access_token`, `api_key`, `key`, `secret`, `signature`, `auth`, `password`, `x-vercel-protection-bypass` and similar) are removed from it. The address of every other page loses the same parameter when it has the same value. The same name with another value stays, because `?key=2` can be another page than `?key=1`. A page that is then in the list twice is used once.

**Rejected**
- Removal of the whole query: it can be a real part of an address (`?page_id=7`, `?lang=de`).
- Use of the canonical address: many sites have none, and a wrong one would change the address of the homepage.
- The existing functions: `commandUrl` replaces a whole URL that has a query, and the CLI hides values only in its own output.

**Open**
- A site that writes the secret into its own text, links or form addresses still brings it into the files.
- A secret with an unknown name, or in the path, stays. `session` and `code` are not in the list, because they are often ordinary.

## Review

A fresh reviewer read both diffs. Fixed after it: product data without a limit, options that were not counted, pages that merged when they shared a secret name, settings files that were skipped without a warning, comparison of very large installed files, words that joined where a form feed was removed.

## Checks

- Five ordinary local sites (documentation, shop, restaurant, blog, Nuxt application) give the same files as before, byte for byte.
- `pnpm release:hostile` has six new cases, and a case can now limit the size of the files. Such a case is not compared with the size in the published version, because smaller files are its purpose; it must keep all 100 pages.

Touches: `packages/core/src/generate/`, `src/install/{project-file,guard}.ts`, `src/adapters/*/install.ts`, `src/shared/{openapi,secret-parameters}.ts`, `scripts/release/`, tests.

**Open**: the changes after the review were tested, but not reviewed again. The address in the result object of a run still holds a login that is typed as `user:password@`; the files do not.

## After the merge (2026-12-29)

Merged with `safe-writes` into `integration/2026-12-28-rubric-3.3`.

- **Fixed after the merge:** code that shows a fence gets a longer fence around it (40587ca); control characters are removed before the fence is measured (500ab9c); the characters that a code block loses count toward the limit of the page (8afd044).
- **Documented, not fixed:** on a file system that gives files no number, only the exact name of the default output folder is recognized.
- **Evidence:** core 4,374, CLI 600 (at the merge), plugins 380 (at the merge) pass. `pnpm release:hostile` passes 138 of 138 at the merge, and 8 of 8 affected cases at 8afd044. A fresh reviewer checked the merge and the last fixes before it: nothing serious. The three commits above came after that check; an automated review of each commit led to the last two.

## Review before the trial 0.1.2-rc.0 (2026-12-30)

A fresh reviewer read the three commits above.

- **Fixed:** a code block that did not fit was read in full and counted for nothing, so one page of 2 MB took up to 55 s. It is refused before its text is read now (0.1 s). The hostile test has a case for it, which fails without the fix.
- **Fixed, older:** text outside a code block could open one, and the generated `search-site` tool could cut one without closing it, or write `...` on its closing line.
- **Known, older, not fixed:** text that starts with an HTML opener such as `<!--` is written as it is. A program that renders the Markdown can hide the text after it; one that reads the file sees all of it.
- **Recheck:** nothing serious is open.
