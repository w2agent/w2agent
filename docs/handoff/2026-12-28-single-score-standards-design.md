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
