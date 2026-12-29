# Checked connections for audit requests

## Task 1 — connection layer of the engine

**Decisions**
- `undici` 7 fetch and Agent in `shared/connection.ts`; a connector function judges IP literals, a `lookup` judges every address of a name.
- `isPublicAddress`: IPv4 by a list of special blocks, IPv6 only 2000::/3 minus special blocks; `isPrivateHost` runs first, so metadata addresses in public ranges stay refused.
- A rule must answer `true` (a promise or a throw refuses); an `isAllowedAddress` that is not a function means the strict default.
- IPv4 first is asked from the resolver (`order: "ipv4first"`); Node keeps the family of the first record.
- The refusal names `host:port`, never the address of a name.
- Tests map `undici` to a shim, so a replaced global `fetch` still works; the engine never looks at the global one.

**Rejected**
- One IPv6 block list instead of an allowed range: new special blocks outside 2000::/3 would pass.
- Sorting the records in the engine: the resolver option does the same.
- Giving the default guard a rule here: it belongs to the next task.

**Assumptions**
- `dns.lookup` accepts `order` on all of Node >= 20.19 (checked on 20.20.2 only; run the tests on 20.19).

**Deferred**
- Default guard, CLI guard and environment proxy (next task). Until then the default guard is strict at the connection, so an audit of a loopback or private site without a guard reads no declared files: four tests of `declared-openapi.test.ts` (real server) fail. With `isAllowedAddress: (a) => !isMetadataHost(a)` for a private start address they pass.
- The answer form for `options.all === false` cannot be reached with address family selection on; it has no test.
- CLI suite: 9 tests of `target-guard*.test.ts` fail until the CLI guard has a rule (76/76 pass with loopback allowed in the built strict agent).
- CLI suite: `secret-redaction-cli` "reports as the URL" replaces the global `fetch` in the built CLI, which the engine no longer uses.
- The IPv4 and IPv6 blocks were not compared with the live IANA registries.
- On Node 20, importing `undici` before `fetch` was first used makes its agent the dispatcher of Node's own `fetch`.

**Touches**
- `packages/core`: `package.json`, `src/shared/{connection,url-policy,fetcher}.ts`, `src/audit/types.ts`, `src/index.ts`, `vitest.config.ts`, tests; `pnpm-lock.yaml` (also moves cheerio's transitive `undici` 7.22.0 to 7.30.5).
- Public API: `AddressRule`, `TargetGuard`, `isPublicAddress`; `AuditOptions.isAllowedTarget` is now a `TargetGuard`.

## Task 2 — rules that widen, and the environment proxy

**Decisions**
- `defaultGuard` uses `isPublicAddress` itself for a public base and one `allButMetadata` constant for a private base, so all calls share the agents.
- The CLI rule is `mayReach` with the connection's host and port, plus the same notice; the check on `undici:client:connected` stays as the second layer.
- `isEnvProxyOn` lives in `connection.ts`; agents are built at first use, so a bad proxy URL fails a request and not the import.
- The proxy agents get the checked connector as `connect` (direct `NO_PROXY` routes only) and the attempt timeouts as `proxyTls`.
- `user-agent: node` is added in `connectionFetch` when the caller names none; headers that name one pass unchanged.
- Cross-origin redirects filter the caller's object or pairs, so the other names keep their case.
- Test changes: two CLI tests wrapped the guard in a plain function (the wrapper now keeps or gets an address rule); the redaction test uses a loopback server.

**Rejected**
- A dispatcher interceptor to keep the place of the default `user-agent`: more code in the security boundary for header order only.
- Proxy agents at import: an invalid proxy URL would crash every program that imports the engine.

**Assumptions**
- A guard that is wrapped in another function loses `isAllowedAddress` and becomes strict. No wrapper in core or CLI sources (checked by search).

**Deferred**
- Place of the default `user-agent`: the global fetch sends it after `sec-fetch-mode`, this layer before `accept`. Names and values are equal.
- With the proxy on, the default guard of a public site goes through the proxy like every other request (it has a rule). The URL check still applies.
- No test of an HTTPS target through the proxy; undici builds that connection with its own connector.
- `docs/CLI-AGENT-MODE.md` still says that Node 20 opens and closes a refused HTTPS connection (documents task).
- CLI tests with `tests/fixtures/spy-fetch.mjs` (`api-url-cli`) are about the CLI's own API requests (login, agent, deploy, whoami), which use the global fetch. None is about the engine.

**Touches**
- core `src/shared/{connection,fetcher}.ts`, `src/audit/shared/declared.ts`, `src/index.ts` (exports `isEnvProxyOn`); CLI `src/target-guard.ts` (the guard has `isAllowedAddress`); tests of both.

## Task 2, after the review

**Decisions**
- The default guard of a public-looking site accepts its own host name at any address but metadata (split-horizon DNS); other names need a public address. The crawl without a guard already reaches that name.
- `user-agent: node` is now set by an interceptor on the agents, in place, so `rawHeaders` equal those of the global fetch (Node 20 and 24). This replaces `withUserAgent`, the interceptor rejection and the header-order item above.
- Comments only: the proxy switch on Node 20, proxy routes and the address rule, and the run-time difference of `Response` and `FormData`.
- The TLS test now also goes through a CONNECT proxy (no guard, rule, no rule).

**Rejected**
- One memoized rule per host name to keep a shared pool: an unbounded map in a long-lived process.

**Assumptions**
- A caller never sends a lower-case `user-agent: undici` on purpose; it would be changed to `node`.

**Deferred**
- Default guards of public sites no longer share a pool: each call of `defaultGuard` opens its own connections, which close when idle.
- A global `FormData` body is not supported by `guardedFetch`; documented, not converted.

## Review of tasks 1 and 2

Tasks 1 and 2 are one commit: after task 1 alone, tests of the default guard and of the CLI guard were red.

- A blind review found no way to connect to a refused address. Its one major finding (own host with a private address) and the header order are fixed. The re-check found no blocker.
- Checked outside the test suite, on Node 20.20.2, 22.24.0 and 24.22.3: an HTTPS target through a CONNECT proxy, and Node's own `fetch` after `undici` was imported first.
- The special-purpose blocks in `url-policy.ts` were compared with the IANA IPv4 and IPv6 registries on 2026-12-28. Every block that is not globally reachable is covered.

**Deferred**
- A private site with a public-looking name whose declared file is on its `www.` twin: the default guard refuses it, because the exception is for the exact host name. A caller's own guard can allow it.
- The CLI counts 198.18.0.0/15 and 192.0.0.0/24 as public, as before. Now stated in `docs/CLI-AGENT-MODE.md`.

## Task 3 — documents

**Decisions**
- Both changes belong to rubric 3.3, which is not released: the connection fix can change pass rates of slow sites, so it is a detection fix (minor).
- `docs/RUBRIC-CHANGELOG.md` says that the measured delta of 3.3 was taken without the fix.

**Touches**
- `docs/RUBRIC-CHANGELOG.md`, `docs/spec/agent-readiness-spec-v1.0.md` (hosts of declared files), `docs/CLI-AGENT-MODE.md` (private networks).

## Whole-run gate

Full suite on commit a923801: 16 of 16 packages, core 4159, CLI 524. Codex (`gpt-6.2-sol`, high) and a fresh reviewer read the whole diff. Neither found a way to a refused address.

**Fixed**
- `runAudit` said "Check your network connection" when the guard refused the site. It now says that the address is not allowed and names `isAllowedAddress`. The core README explains guards.
- `--no-use-env-proxy` turns the proxy off, as in Node. The last flag wins, and the command line comes after `NODE_OPTIONS`.
- `TargetNotAllowedError.url` is the requested URL also for a refused address.
- A `FormData` body is refused. Before, it was sent as the text "[object FormData]" without an error.
- The rule gets port 0 for a URL with `:0` (before: the default port of the scheme).
- Documents: no address check behind a proxy; machines whose DNS answers with 198.18.0.0/15; the ranges that the CLI counts as public.

**Rejected**
- Remove `withoutHeaders`: measured on Node 20 and 24, the global fetch keeps the case of names in its own `Headers`, and undici's fetch does not keep it for that object. Without the function a redirected request has other bytes than before.
- Remove the answer for `options.all === false` in `checkedLookup`: one line that keeps the function correct for each caller of a `lookup`.

- Keep the query string of the requested URL out of the refusal message: a refusal by the URL check has always given the whole URL, and the caller has it.

**Deferred**
- One connector for each port of a rule, never removed: at most 65,535, measured 6 MB for 5,000.
- A rule that returns a rejecting promise is refused, and the rejection is unhandled. The type does not allow such a rule.
- `IsAllowedTarget` and `TargetGuard` are two exported names of one type.
- `isEnvProxyOn` equals Node's own option in 48 combinations of flags and variables (Node 22 and 24), but not for `--no-use-env-proxy=true` and for a quoted `--title` in `NODE_OPTIONS` that contains the flag.
- The FormData check reads `Symbol.toStringTag` of the body. A body whose getter throws is refused.

**Out of date in the entries above**
- Task 1: "The refusal names `host:port`" (the requested URL since this gate; still not the address), "`isPublicAddress` ... not compared with the registries" (done), the four red tests (green since task 2), "nothing for the environment proxy" (task 2).
- Task 2: "all calls share the agents" (only for private sites since the review), "No test of an HTTPS target through the proxy" (in the TLS test since the review), "Node 20 opens and closes a refused HTTPS connection" (guide corrected in task 3).
- Assumption about Node 20.19: the Node documentation gives `order` of `dns.lookup` since v20.13.0. The real function on 20.20.2 follows it.

**How the checks outside the suite were done** (loopback, Node 20.20.2, 22.24.0, 24.22.3)
- Import `undici`, then use the global `fetch`: GET, redirect, 100 kB POST, FormData, abort, gzip. All answers right.
- HTTPS through a CONNECT proxy: certificate for `good.test`; request to it 200 with SNI `good.test`; request to `other.test` `ERR_TLS_CERT_ALTNAME_INVALID`; strict guard no tunnel.

**Fix rechecks** (Codex): the first one found that the proxy flags were read in the wrong order and that the FormData check needed a global `FormData`. Both are fixed. The second one left only the two deferred items above.

**After the gate**: the message of a refused audit ended with advice for programmers. An application can show this message to its visitors, so the advice moved to the README of the core package, next to `evidence.cause`.

**Together with the time limits of a run** (branch `implement-loop/2026-12-28-audit-deadlines`): one conflict in `fetcher.ts`, two places. Keep both imports, and `if (!isAllowedTarget && currentDeadline() === undefined) return connectionFetch(url, init);`. No call of the global `fetch` may stay in that file: "waits for a slow address too" in `connection.test.ts` fails if one does. The tests of both branches passed on such a merge (162 in 5 files).

implement-loop: slice 1 shipped fce2556; remaining: []

## Audit

- Later than the status line: 5ee7d45, the message of a refused audit.
- Full suite on 5ee7d45: 16 of 16 tasks, core 4163, CLI 524. One earlier run on fce2556 failed on a busy machine: a timing test (`agents-md-cost`) and a port in use (`mcp-server-forms`). Both files passed alone and in the later full runs.
- Merged with the time limits of a run: 16 of 16 tasks, core 4236, CLI 524.
- The website whose audit failed was not traced to the socket. The cause was reproduced on loopback, with the same error code and time.
