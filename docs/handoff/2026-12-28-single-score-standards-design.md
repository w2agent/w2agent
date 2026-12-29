# Declared API files count, rubric 3.3

Branch `implement-loop/2026-12-28-single-score-standards-design`, from `314e37a`. Not pushed or published.

## Task 1: read what a website declares about its API

**Decisions**
- `SiteMetadata.declared.openapi` is evidence only. `metadata.openapi` keeps its meaning, and no check reads `declared` yet.
- Order: `service-desc` of the homepage (header, then HTML head), the well-known API catalog, then linked catalogs. The first accepted target ends the search.
- A target counts with at least one operation. `parseOpenAPISpec` is not used: its endpoint limit and server rule are for generators.
- A cut file is closed by bracket structure and parsed. A text search for `openapi` and `paths` would accept HTML and unrelated JSON.
- Without a caller guard, a public site may not point at a private host, and a private site may not point at a metadata address.
- `www.` effect on `generate`: a file of `example.com` whose server is `www.example.com` (or the reverse) is now used. A file on another host still never reaches a generator.

- Limits: 100 pointers read per source and relation, duplicates and refused ones included. An address or `<base href>` over 8,192 characters is ignored. 5 targets, 2 linked catalogs, 15 s together.

**Rejected**
- `fetchText` for targets: it retries, waits 30 s for a body and does not say that it cut the text.
- The `www.` rule in `isOriginAllowed`: it also guards form and search actions of generators.
- `loadHtml` for the head links: `parseOnce` is the existing reader that keeps no new DOM.

**Assumptions**
- The default guard judges the host name only, as the rest of the engine does. A public name that resolves to a private address passes. Check: `isPrivateHost` does no DNS lookup.
- Homepage pointers are read whatever the status of the homepage.

**Deferred**
- The default guard (no `isAllowedTarget`) judges the spelling of a host. Names such as `metadata.google.internal`, and rare IPv6 forms (`::127.0.0.1`, 6to4), pass it, as in the rest of the engine. The CLI has its own guard, which checks the real address.
- YAML API files do not count, as before.
- A file whose version or first path comes after 1 MB does not count.
- Checks and rubric: the next task.

**Touches**
- New: `shared/link-header.ts`, `audit/shared/declared.ts`.
- Types: `SiteMetadata.declared`, `FetchedPage.finalUrl`.
- `shared/openapi.ts` (`readDeclaredOpenapi`, `completeJsonPrefix`, `www.` rule), `shared/url-policy.ts` (`stripWww`, `isSameWebsite`), `audit/crawler.ts`, `audit/checks/agent-auth.ts`, `shared/fetcher.ts` (`fetchText` also returns `url`).
- `generate` also reads the pointers, because it uses `probeSiteMetadata`: up to 15 s more when the pointers are slow.

## Task 2: three checks use the declared API file

**Decisions**
- `openapi-spec`, `public-api` and `api-endpoints` pass with a declared file only where they did not pass before. `describeDeclaredOpenapi` in `audit/shared/declared.ts` builds the common message part.
- The CLI guard tests allow the loopback hosts that must answer by name (`site.test`, `api.test`, `hop.test`), as `--allow-host` does. All other hosts keep the normal rules.
- Release cases name `notPassed` checks. A forbidden pass fails the run, also when the old version passed it, and is not repeated.

**Rejected**
- A guard test without allowed hosts: every loopback connection of a public name is refused, so the homepage is never read and each negative case passes for no reason.
- Comparing scores to show a gained pass: scores are compared only between equal rubric versions.

**Assumptions**
- The release test cannot see a connection to the metadata address. The refusal itself rests on the unit tests of the pointer reader. Check: `tests/declared-openapi.test.ts`.
- Port 2 of the loopback address has no listener.

**Deferred**
- `RUBRIC_VERSION` and the check guides are unchanged.

**Touches**
- `audit/checks/agent-auth.ts`, `audit/checks/protocols.ts`, `audit/shared/declared.ts`.
- `scripts/release/`: `respond` accepts `{ status, headers, body }`; `audit` results carry `passed`.
- New tests: `packages/core/tests/declared-generate.test.ts`, `packages/cli/tests/target-guard-declared.test.ts`.

## Task 3: rubric 3.3, changelog and check documentation

**Decisions**
- The two fixes made after 3.2 moved into the 3.3 entry: a behaviour change belongs to one version. The sitemap fix is an engine-level row, `mcp-discovery` a changed check.
- The changelog names only `developer-portal`, `api-catalog-rfc9727` and `oauth-discovery` as newly applicable. `applyNaCascade` treats a failed parent like a skipped one, so `agent-auth-docs`, `scoped-permissions` and `pkce-s256` do not change.
- The `www.` rule is listed as its own detection change: it also affects discovered files, not only declared ones.
- The limits and the guard are in spec §6.0, once. Other places point there.

**Rejected**
- Listing all six auth checks as newly applicable: not true for the cascade code.
- A change to `README_CN.md`: it states no rubric version.

**Assumptions**
- The expected score deltas are reasoning. No sites were scored under 3.2 and 3.3.

**Deferred**
- Measured delta: pending in the changelog.
- The `rubricVersion` value in `scripts/release/release.test.mjs` is synthetic input of a comparison test and stays.

**Touches**
- `RUBRIC_VERSION` 3.3 (`audit/types.ts`), `guides.generated.ts`, `docs/` (changelog, spec v1.3, checks, architecture), two check guides, `README.md`.

## Gate fixes, cycle 1

**Decisions**
- A relative or missing server of a file that the `www.` or bare-domain twin delivered is made absolute in discovery, then judged by the origin policy. `parseOpenAPISpec` is unchanged.
- In all three phases the first file with an endpoint wins. Else the first readable file without one is the result. A refused file does not end the search.
- Release cases can name `mustPass` checks. They judge the new version only, and a miss is not repeated.
- The catalog pointers have their own hostile case, because the homepage pointers use up the 5 targets.
- This supersedes the task 1 note on the `www.` effect on `generate`: it also covers files found on the `www.` twin, and relative servers.

**Rejected**
- A new field on the exported origin policy: only discovery knows which address delivered a file.
- `mustPass` in `isBad`: an older version would count as bad and its resource comparison would be skipped.

**Assumptions**
- Only a server without a scheme counts as relative. The form `https:path` stays as written.

**Deferred**
- A relative Swagger UI spec address is still resolved against the requested page address, not the one after redirects.
- After a file without endpoints, discovery now reads more candidates, within the same limits.

**Touches**
- `shared/openapi.ts`; `scripts/release/` (`hostile-cases.mjs`, `hostile-verdict.mjs`, `hostile.mjs`, `release.test.mjs`); changelog and spec §6.7.

## Slice 1: gate result

Reviewed at `addbc21` by a fresh reviewer and by gpt-6.2-sol. Fixes in `6b36b0e`, rechecked by gpt-6.2-sol.

**Evidence on `6b36b0e`**
- `turbo test` 16 of 16 tasks (core 3787 tests, CLI 520), lint, agent surfaces 23, release tests 10: all pass.
- `pnpm release:hostile --jobs 4`: 108 cases, `PASS`. Slow pointers add 15 s of time, no CPU time and no memory. No hostile pointer passes a check; the real file passes all three.
- CLI audits (`--json --depth 10`) of three public websites that declare an API file: `openapi-spec`, `public-api` and `api-endpoints` pass on each. Compared with the 3.2 build, no other check changed except one response time.

**Rejected findings**
- Without a caller guard, the well-known catalog probe follows redirects and is outside the 15 s: this is the older probe of `api-catalog-rfc9727`, unchanged. `AuditOptions.isAllowedTarget` documents "unset = native fetch behaviour". The CLI always passes its guard for a public site.
- `openapi: "bogus"` with an empty operation is accepted: discovery has the same rule, and a site that wants to fake a file can write a correct version as easily.
- A file that has only webhooks is no result of discovery: older parser rule, and it has no endpoint to call.

**Deferred findings**
- The default guard judges host names, not addresses (task 1). Callers other than the CLI should pass `isAllowedTarget`.
- One pointer list is read up to 100 entries, so 100 bad pointers before a good one hide it.
- Known defect from the fix round: a Swagger 2 file that `www.` delivers and whose `host` names the bare domain gives tools that call `www.`. Discovery has never read `host`. Rare: it needs the old format, and a host that is not the one that delivered the file.
- A conventional path that redirects to another public host still reaches generators. Older behaviour.
- A file whose only operation is `trace`, and `rel="service&#45;desc"` with an encoded character, do not count.
- Release test: a repeat after a time limit can replace a run that passed `mustPass` by one that did not.

**Trail flags of gpt-6.2-sol**
- The log defers the host name gap of the default guard although the design asks for a guard. Answer: the design asks for the caller's guard, which every request uses.
- The isolation of generators does not cover redirects of conventional paths. Answer: true and older, see above.
- The hostile case with a metadata address checks the result, not the connection. Answer: the refusal rests on the unit tests.
- No release run in the log. Answer: added above.

implement-loop: slice 1 shipped 6b36b0e; remaining: [2, 3, 4, 5]

## Slice 2, task 1: find the MCP server that a server card declares

**Decisions**
- New `audit/shared/server-card.ts`: catalog entries, one card loader (WeakMap by `metadata` object, then URL), remotes, claim rule. `mcp-probe.ts` only gained `probeDeclaredAddress`.
- Declared servers are read after the guesses fail. One lazy 15 s budget (`lazyBudget`) is shared with the OpenAPI pointers.
- A request that ran out of time is not kept by the loader, so the check can try it again. All other answers are kept.
- The 3 entry cap counts per consumer: the check counts linked cards only (as before), the probe counts linked and inline ones.
- An entry with a usable `url` is linked; else an object in `data` is inline.
- `mcpLoginUnknown` is new and unread. `mcpUnchecked` still comes from the guesses only.
- The `mcp-server-card` check now passes the default guard when the caller gives none.

**Rejected**
- `error` for a declared card that could not be checked: it removes a 0 from the denominator.
- A hostname rule for card redirects: the design limits only declared addresses; the guard judges each card hop.
- Claim by parent or subdomain: needs a public suffix list to be safe.
- A second field on `declared` for every declared address: one confirmed server is what a reader needs.

**Assumptions**
- OpenAPI pointers can start the budget while the guesses run, so declared cards can get less than 15 s. The result is then `fail` with `mcpLoginUnknown`.
- The claim is the website's own statement. A website can name a third party's server and get its score (spec §6.5).
- `localhost` reaches a listener on 127.0.0.1 (hostile control). Seen on this machine only.
- An identifier with a Unicode domain does not match the punycode hostname.

**Deferred**
- `mcp-server-card` does not read inline cards. Nested catalogs are not followed.
- `AGENTS.md` of `generate` says "MCP server available" when `mcpInit.success`, so also for a declared server. It names no address. `declared` is read by no generator.
- `oauth-discovery` and `mcp-auth` now can read a declared endpoint on another host, with the caller's guard only (none: native fetch, as before).
- `pnpm release:hostile` not run. The new cases passed with the built CLI.

**Touches**
- Types: `SiteMetadata.declared.mcp`, `SiteMetadata.mcpLoginUnknown`.
- `audit/crawler.ts`, `audit/shared/{declared,mcp-probe,server-card}.ts`, `audit/checks/{discovery,protocols}.ts`.
- `scripts/release/hostile-cases.mjs`; rubric changelog, spec §6.0 and §6.5, checks, architecture, one check guide.

### Task 1 fixes

**Decisions**
- OAuth discovery for a declared endpoint: own inputs first, the declared one only on outcome `none`, in the rest of the 15 s. A guessed endpoint keeps its precedence.
- The default guard covers only what a declared server leads to (the second discovery run and `mcp-auth`), so the run on the website's own inputs is as before. Supersedes the note on native fetch above.
- A declared server adds no `AGENTS.md` line: generator output does not change. Supersedes the `generate` note above.
- Relative `remotes` of an inline card and of the website's own card resolve against the address after redirects. Catalog entry `url`s resolve as before, so the probe and the check ask the same address.

**Assumptions**
- The release case with the metadata address checks the result only, not the connection. The refusal rests on the unit tests.

**Deferred**
- Redirect targets of declared addresses are not deduplicated. Bounded by 3 addresses and the budget.
- The website's own card that the crawler did not credit is requested a second time. One request.

**Touches**
- Also `audit/checks/agent-auth.ts`, `generate/agents-md.ts`.

## Slice 2, task 2: `markdown-alternate` reads the `Link` header

**Decisions**
- The header is read in `run`, outside `pageFact`: that cache is keyed on URL and HTML, not on headers.
- The message counts header-only pages. With none, it is byte-identical to before.
- The `<link>` `type` is compared without case. `rel` in any case already matched (tested).

**Rejected**
- Header inside the `pageFact`: a stale value for the same HTML with other headers, and every `readPageFacts` caller would pay for it.
- A multi-valued `rel` in the HTML path: not in this task.

**Assumptions**
- Page header keys are lower case and repeated `Link` headers are joined with ", " (`fetchPage` uses `Headers`).

**Deferred**
- The guide's fix steps and `fixSnippet` stay `<link>` only.
- A header pointer is not fetched, as for the `<link>` pointer.

**Touches**
- `audit/checks/discovery.ts`, its test, `guides.generated.ts`, one check guide, rubric changelog, `docs/CHECKS.md`, spec §6.4 and v1.3 line.

## Slice 2, task 3: the login rule in `applyNaCascade`

**Decisions**
- New rows stand before the old row of the same id. A later row sets the message, so the older text stays where both apply.
- Open is `mcpInit.success === true` only. Conclusive is neither `mcpUnchecked` nor `mcpLoginUnknown`, and gates only the new conditions.
- The new conditions read the exact status (`skip`, `fail`). A missing result does not meet them.
- `pkce-s256` and `scoped-permissions` read the `oauth-discovery` status after its rows ran. That check never returns `skip` itself.
- This supersedes the task 1 statement that `mcpLoginUnknown` is unread: the cascade reads it.

**Rejected**
- One combined `naWhen` per id: one message for two different reasons.
- `isFailOrNa` in the new conditions: a failed or absent parent would drop checks of a website that does ask for a login.
- Treating an OpenAPI file without security schemes as open: not in the rule.

**Assumptions**
- The expected results of real websites rest on unit data with their check statuses. No website was audited. Check: `tests/engine.test.ts`, "login rule".
- A completed handshake means no login for the server. A server that asks for one only on tool calls counts as open.
- Correction: `mcpLoginUnknown` is now also set when an endpoint was found after a candidate that was unchecked or answered a bare 401. So an open server found later is not proof. `mcpUnchecked` and `mcp-discovery` are unchanged.
- Candidates after the endpoint that answered are not asked, so a login there is not seen.

**Deferred**
- A website that hides its API or credential documentation can make these checks not applicable (stated in spec §5 and the changelog).
- Measured delta stays pending.

**Touches**
- `audit/engine.ts` (`applyNaCascade` takes more `metadata` fields), its test, `guides.generated.ts`, one check guide, rubric changelog, `docs/CHECKS.md`, spec §5, §6.5, §6.7 and v1.3 line.

### Slice 2, gate fixes

**Decisions**
- Supersedes the task 3 conditions: the three new ones also need that no own login was seen. It is a 401 of an API probe, or a published OAuth metadata file, valid or not.
- `sawOwnLogin` in `checks/agent-auth.ts` reads the cached probes and sends nothing. `applyNaCascade` takes it as `ownLogin`, default false.
- Card entries over 3, remotes over 10 and a card with 401 set `declaredUnchecked`, only for what comes before an endpoint. A 401 card stays memoised.
- The unit row with `mcpUnchecked` next to an endpoint is gone: the crawler cannot produce it.

**Rejected**
- New probes in the cascade: a custom check list would send requests that nothing asked for.
- The flag from the OAuth discovery result: a broken file gives outcome `none`.

**Deferred**
- Without the API probes (custom check list) only the published files count.
- A metadata file served without a JSON content type is not seen, as before.

**Touches**
- `audit/{engine.ts,checks/agent-auth.ts,shared/server-card.ts}` (`applyNaCascade` parameter, `ServerCardAnswer.needsLogin`), two test files, two check guides, spec, changelog, checks.

## Slice 2: gate result

Reviewed at `b9b382c` by a fresh reviewer and by gpt-6.2-sol. Fixes in `b43069f`, rechecked by gpt-6.2-sol. Task 1 (`462ef0f`) also had its own review with one fix round.

**Evidence on `b43069f`**
- `turbo test` 16 of 16 tasks (core 3922 tests, CLI 522), lint, agent surfaces, release tests: all pass.
- `pnpm release:hostile --jobs 4`: 120 cases, `PASS`. This supersedes "not run" in the task 1 entry. The control card passes `mcp-discovery`; no other card does. Slow cards add 15 s of time, no CPU time and no memory.
- CLI audits (`--json --depth 10`) against audits made with rubric 3.2. No other check changed:

| Website | Score | Changed checks |
|---|---|---|
| github.com | 52 to 61 | `mcp-discovery` 0 to 75: the declared server asks for a login. Its challenge leads to a complete OAuth chain with S256, so `oauth-discovery` and `pkce-s256` go 0 to 100 |
| linear.app | 64 to 66 | `markdown-alternate` 0 to 100: `Link` header on 10 pages |
| shopify.com | 54 to 57 | `oauth-discovery`, `pkce-s256`, `scoped-permissions` fail to N/A: open MCP server, no public API |
| anthropic.com | 57 to 59 | `pkce-s256` fail to N/A. `scoped-permissions` still fails: the documentation mentions credentials |
| wikipedia.org | 37 to 38 | `pkce-s256`, `scoped-permissions` fail to N/A |
| stripe.com, mintlify.com, w2agent.dev | 65, 66, 87 | None |

**Rejected findings**
- An address on the audited site counts with any identifier: intended. The claim rule is for other hosts.
- A dead or unreachable declared card keeps `pkce-s256` failing where no card would make it N/A: intended. A search that could not finish keeps the 3.2 result.
- A reply with another request id or an empty `supportedVersions` list counts as a handshake: older probe rule, and a site that wants to fake a reply can write a correct one as easily.
- OAuth discovery and `mcp-auth` can each take 15 s: older limits, the same for a guessed endpoint.

**Deferred findings**
- The default guard judges host names, not addresses (slice 1). Callers other than the CLI should pass `isAllowedTarget`.
- A relative card link resolves against the catalog address before redirects. A relative remote uses the address after them.
- For a site on a subdomain, a 401 of `api.<parent domain>` counts as a login of the site. The API probe has always used that host. The result is then the one of 3.2.
- The API probe cache is keyed by the page list, so a caller that reuses one list for two audits with different checks shares the 401. Older design.
- More than 10 remotes with repeated addresses count as an unfinished search. The result is then the one of 3.2.
- A 302 to a login page or a 403 at a guessed address is still a plain "no endpoint".
- A linked card with a complete JSON object before the 256 KB limit and only spaces after it is read.
- Test gap: the "open server" assertion in `engine.test.ts` would also accept a protocol error.

**Trail flags of gpt-6.2-sol**
- The test of an oversized card cuts inside a string. Answer: true, see the deferred item. The read limit itself holds.
- The release case with a metadata address checks the result, not the connection. Answer: the refusal rests on the unit tests.

implement-loop: slice 2 shipped b43069f; remaining: [3, 4, 5]

## Slice 3, task 1: tracked `ai-catalog-manifest` check

**Decisions**
- The evaluation is in `checks/discovery.ts` next to the skills index. It imports `isObject` and `catalogUrlOf` from `shared/server-card.ts`.
- `summarizeProblems` takes an optional total, so the check keeps only 3 problem strings and counts the others.
- An invalid entry is one problem, with all its faults in one string.
- A `url` with credentials or over 8,192 characters is not valid: `resolveTarget` already refuses these.
- Site strings in messages and details are cut and control characters become spaces.
- Changed one sentence of the 3.0 "Planned" paragraph in the rubric changelog, because it said the check is not in `allChecks`.

**Rejected**
- Changing `catalogCardEntries` to use the new entry rules: it feeds the scored `mcp-discovery`, which accepts `url` and `data` together.
- Evaluating in `shared/server-card.ts`: it would need the problem summary from `discovery.ts`, which imports that file.
- A compare of the version as a number: the major is compared as text, so `01.0` is not accepted.

**Assumptions**
- The specification rules are those of the task text. Check: https://github.com/Agent-Card/ai-catalog.
- `specVersion` "0.x" for any x is accepted, not only "0.9".

**Deferred**
- Promotion conditions for the tracked standards: a later task.
- The catalog address before redirects is the base of a relative `url`. Only the scheme matters here, so a redirect changes the result only across schemes.
- The check parses the catalog again. The file is at most 1 MB.

**Touches**
- `checks/discovery.ts` (new check, `summarizeProblems` signature), `shared/server-card.ts` (two exports), `guides.ts`, guide `agent-protocols.md` and `guides.generated.ts`.
- Public surface: check id `ai-catalog-manifest`; core check count 58, tracked 8. README, CHECKS, spec, rubric changelog.

## Slice 3, task 2: two tracked checks detect more

**Decisions**
- `toolManager`: two regexes on one script, the global access and a `registerTool` member use. A third matches the bare name.
- The bare name is refused after `.`, `#`, `$` or a word character, and after a dot with up to 64 spaces.
- An inline card over 256 KB or too deeply nested is "found but invalid" (`fail`). "No MCP server card" would be false.
- Linked and inline cards each have a limit of 3. Order is the catalog order.
- `name` is cut at 200 characters and `version` at 128. Runs of whitespace and control characters become one space.
- This supersedes "`mcp-server-card` does not read inline cards" of slice 2.

**Rejected**
- One regex for access and registration: it misses aliases, or it must span the script.
- Refusing a spaced dot with an unbounded lookbehind: not linear.
- Ignoring an oversized inline card: the message would deny a card that is there.
- One shared cap of 3: bad inline cards would push out a linked card that passes today.
- A `toolmanager` origin-trial feature name: no evidence that a token uses it.

**Assumptions**
- The origin-trial feature name of the new API still contains "webmcp" or "modelcontext". Not verified. Check: a real token.
- The final card shape is that of the task. The schema file was not fetched by this task. Check: the extension repository.
- A bare `toolManager.registerTool` is WebMCP. A library variable with that name also passes.
- `self.toolManager` is the global. Code with `var self = this` can pass by mistake.

**Deferred**
- The generator still emits `document.modelContext`. It needs its own change and tests.
- The old `serverInfo` card shape still fails.
- An oversized linked card is still ignored, not reported: only its first 256 KB are read.
- `registerTool` through brackets or destructuring is not found on the new global.

**Touches**
- `checks/protocols.ts`, `checks/discovery.ts` (`shown` moved up), `shared/server-card.ts` (`isSmallEnough` exported), three test files.
- `scripts/release/hostile-cases.mjs` (three cases; only these were run).
- `docs/CHECKS.md`, spec, rubric changelog, `TRADEOFFS.md`, `generate-pipeline.md`, one check guide, `guides.generated.ts`.

## Slice 3, task 3: fix texts, guides and what tracked standards still need

**Decisions**
- "Only a real target earns points" is said only for the declared API file and the declared MCP server. `api-catalog-rfc9727` checks the catalog shape, and `markdown-alternate` does not fetch the twin.
- One shared snippet for `public-api`, `openapi-spec` and `api-endpoints`. `mcp-discovery` reuses the AI Catalog snippet.
- `applyNaCascade` now removes `fixSnippet` from a check it sets to N/A. A check that does not apply must not ask for a file.
- No snippet for an unmeasured `mcp-discovery` or a skipped server card.
- The conditions are spec §7.4, informative. They add no rule to §7.1.
- Agent Skills index: only criterion (a) is missing now. Corrected in spec, CHECKS and the 3.0 changelog row.
- Corrected one 3.1 changelog line that called PR #2127 unmerged.

**Rejected**
- A link type in the linkset example: not needed to pass.
- A Next.js recipe for the `Link` header: not verified.
- Conditions for `agent-operator-signing` and `edge-agent-access`: §6.8 gives other reasons.

**Assumptions**
- The states of the standards are those of the task text. Only that the source links answer was checked.
- The conditions for AI Catalog and WebMCP are one reading of §7.1.

**Deferred**
- The `edge-agent-access` text still says promotion is a 3.1 decision. That decision is not part of this task.
- `checks/protocols.ts` imports `parsePage` without use. It did so before this task.

**Touches**
- `engine.ts` (cascade), `checks/agent-auth.ts`, `checks/discovery.ts` (`AI_CATALOG_FIX_SNIPPET` exported), `checks/protocols.ts`, `shared/declared.ts`.
- Three guides and `guides.generated.ts`. Spec, CHECKS, rubric changelog. New `tests/checks/fix-snippets.test.ts`.

### Slice 3, gate fixes

**Decisions**
- On `window.toolManager`, `registerTool` must be called on the global, on a name assigned from it, or on a bare `toolManager`. This supersedes the task 2 wording that access and registration are searched apart.
- Alias search is two static passes (assignments, then `name.registerTool` against a set of at most 32 names). No regex is built from page text.
- The gap after `=` is at most 120 characters, without `;`, `,` or another assignment. `,` gives the nearest name of a comma chain. The `=` of a comparison stays, for `typeof window !== "undefined" ? ...`.
- Texts: only `openapi-spec` accepts nothing but a read file. `public-api` counts homepage `href`s, and `api-endpoints` counts `<a>` links and `<link rel="api">`, both unopened.

**Rejected**
- One regex per alias: it needs escaping and one pass for each name.
- Changing the API link scoring: older, and out of scope.

**Deferred**
- Not followed: a property alias (`this.tm = window.toolManager`), destructured `registerTool`, a function parameter that receives the global, a gap with a comma (`pick(a, window.toolManager)`), `||=`.
- Scope is not read: the same short name reused elsewhere in a minified script can pass.
- An alias name after a spaced dot (`app.\n tm.registerTool`) passes when an alias has that name.

**Touches**
- `checks/protocols.ts`, `checks/discovery.ts` (snippet `specVersion` 0.9), `shared/declared.ts`, two test files, `CHECKS.md`, spec, rubric changelog, three guides, `guides.generated.ts`.

## Slice 3: gate result

Reviewed at `8ebf318` by a fresh reviewer and by gpt-6.2-sol. Fixes in `b911777`, rechecked by gpt-6.2-sol. No task had its own review: none was in a risk category.

**Evidence on `b911777`**
- `turbo test` 16 of 16 tasks (core 4052 tests, CLI 522), lint, agent surfaces, release tests: all pass.
- `pnpm release:hostile --jobs 4`: 126 cases, `PASS`. Three cases are new.
- A test runs the real audit with all checks. The catalog check, the server card check and the WebMCP check can pass, fail or skip: overall score, category scores, top issues and warnings stay the same.
- CLI audits (`--json --depth 10`) of 12 public websites, compared with saved scans of a second public scanner. Presence means "pass"; WebMCP is present when one of the two checks passes.

| Website | AI Catalog | Server card | WebMCP | Agrees |
|---|---|---|---|---|
| allbirds.com | no | no | yes | 3 of 3 |
| cloudflare.com | yes, 5 entries | yes, older shape | yes | 3 of 3 |
| github.com | yes, 1 entry | yes | no | 3 of 3 |
| supabase.com | yes, 7 entries | yes | no | 3 of 3 |
| vercel.com | yes, 6 entries | no | yes | 3 of 3 |
| w2agent.dev | yes, 2 entries, version 0.9 | yes | yes, a form | 3 of 3 |
| anthropic.com, linear.app, mintlify.com, shopify.com, stripe.com, wikipedia.org | no | no | no | 18 of 18 |

- No disagreement on presence. One difference in wording: where nothing is found, the other scanner reports `fail` and this audit `skip`, because these standards are optional.
- The two tools can disagree on other websites: this audit reads script text and the other scanner runs the page.
- Scored checks against the audits of slices 1 and 2 (9 websites): only response times, the `llms.txt` link check and, for anthropic.com, one page or probe that the website did not answer. A single audit of anthropic.com gave the earlier values again.

**Rejected findings**
- An inline card is reported before a valid card at the older well-known address: intended. The catalog is the discovery route of the standard, and the result is `pass` in both cases.
- A catalog served as `text/plain` counts as absent: the crawler has this rule for every well-known JSON file.

**Deferred findings**
- A catalog over 1 MB is cut by the crawler without a mark. If the part before the cut is complete JSON, it passes. This needs padding of exactly that kind.
- WebMCP: a call through parentheses or after a comment (`(window.toolManager).registerTool`), an alias with a non-ASCII name or over 64 characters, is not found. An alias of an expression that only reads the global (`window.toolManager && {}`) passes.
- A dead `<link>` to an API-looking address gives points on `public-api`. Older rule; the texts now say it.
- The limit of 3 kept problem strings of the catalog check has no test. The output is the same without it.

**Trail flags of gpt-6.2-sol**
- Task 2: no evidence for the origin-trial feature name of the new interface. Answer: true, listed there as an assumption. A registration in the code is found without it.
- Task 2: the hostile run had no recorded result. Answer: added above.
- Task 3: the states of the standards were not verified by that task. Answer: they were read at the sources on 2026-12-28 before the task: the MCP pull request and SEP file, the IANA registries for well-known addresses and link relations, the IETF datatracker, and the AI Catalog, Agent Skills and WebMCP documents. The Chrome trial state was not checked again.

implement-loop: slice 3 shipped b911777; remaining: [4, 5]

## Slice 4: measured effect

**Result.** 3.1 against 3.3 on 272 public websites: 258 pairs, median change +1, two confirmed falls (1 and about 5 points), both from the platform detection of 3.2. The numbers are in `docs/RUBRIC-CHANGELOG.md`, 3.3, "Measured delta". No code changed in this slice.

**Deferred.** With both engines, a connection attempt sometimes ends after about 250 ms (`ETIMEDOUT`), and the audit then reports `llms.txt` or the sitemap as missing. The likely cause is the default `autoSelectFamilyAttemptTimeout` of Node.js; this is not proven. It is older than this change.

implement-loop: slice 4 shipped (measurement, docs only); remaining: [5], blocked-prerequisite
