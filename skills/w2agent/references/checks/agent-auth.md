---
id: agent-auth
checks:
  - public-api
  - openapi-spec
  - developer-portal
  - agent-auth-docs
  - oauth-discovery
  - scoped-permissions
  - pkce-s256
  - mcp-auth
  - cimd-support
  - agent-operator-signing
  - api-catalog-rfc9727
fixBy: owner
---

# Fix guide: public API and agent authorization

## Passes when

These checks only describe a site that has a public API or an MCP server, and how agents get access to it.

- `public-api`: probes `<origin>/api/` and `https://api.<registered domain>/` (the last two host labels). It passes (100) when either answers 2xx or 4xx with a JSON or YAML content type. Otherwise it counts links on the home page: `href` values that contain `/api/` (or end in `/api`) or `api.<host>`. Three or more pass. A declared OpenAPI file (see `openapi-spec`) also passes. Otherwise one or two links are `partial` (50) and none is `fail` (0).
- `openapi-spec`: probes a fixed list of paths (`/openapi.json`, `/swagger.json`, `/.well-known/openapi`, `/api-docs`, `/api/docs`, `/v3/api-docs`, `/v2/api-docs`, and similar). A spec with at least one endpoint passes (100). So does a declared file: a JSON OpenAPI file with at least one operation, named by a `service-desc` link of the home page (`Link` header or `<link>` in the head) or by an API catalog (`/.well-known/api-catalog`, or one the home page links with `api-catalog`). A declared file can be on another host. Otherwise a spec with no endpoints is `partial` (50) and no spec is `fail`. YAML files are not read.
- `developer-portal`: probes `/developers`, `/developer`, `/api`, `/docs/api`, `/api-docs`, then the `docs.`, `developers.` and `developer.` subdomains, for an HTML 2xx page. Text of 1000 characters or more passes, less is `partial` (50), none is `fail`.
- `agent-auth-docs`: counts places where "api key", "oauth" or "rate limit" appears within 200 characters of "agent", "bot", "ai", "scope", "permission" or "token", in the portal text, the `/keys`, `/api-keys` or `/docs/keys` pages, and the home page. Three or more pass, one or two are `partial`, none is `fail`.
- `oauth-discovery`: follows RFC 9728 protected-resource metadata to RFC 8414 authorization-server metadata. The full chain passes. Valid resource metadata with no usable server, or valid server metadata at the root without resource metadata, is `partial` (50). Otherwise `fail`.
- `scoped-permissions`: scans the portal and key-doc text for scope patterns such as `read:x`, the word "scope" near "permission", "token" or "access", bullet items like `- x:y`, and wording such as "restricted keys" or "read-only". Three or more signals pass, one or two are `partial`, none is `fail`.
- `pkce-s256`: passes when the authorization server metadata lists `S256` in `code_challenge_methods_supported`. `partial` (50) when the developer docs mention PKCE and S256 but the metadata does not. Otherwise `fail`.
- `mcp-auth`: judged only when an MCP endpoint was found and it answers 401. A Bearer challenge that links valid protected-resource metadata passes, unless `oauth-discovery` already measured that same metadata URL: then it is `skip` ("Not applicable"). A challenge without valid metadata is `partial`; a 401 with no Bearer challenge is `fail`. Every other case is `skip`.
- `cimd-support` (bonus): passes when the resolved authorization server advertises `client_id_metadata_document_supported`. Otherwise `skip`. It is never `fail`.
- `agent-operator-signing` (weight 0): reads `/.well-known/http-message-signatures-directory` (served as `application/http-message-signatures-directory+json`). Missing is `skip`. It passes when the file holds an Ed25519 key (`kty` `OKP`, `crv` `Ed25519`, string `x`) and a `signature_agent` on the site's own origin. A file that lacks either is `fail`.
- `api-catalog-rfc9727`: reads `/.well-known/api-catalog` (served as `application/linkset+json`). It passes when the `linkset` array has an entry with an `anchor` and `item`, `service-desc` or `service-doc` links that each have an `href`. Missing or empty is `fail`.

Several results are set to `skip` by the audit itself, in this order (engine, cascade): `openapi-spec`, `developer-portal` and `api-catalog-rfc9727` when `public-api` is `fail` or `skip`; `agent-auth-docs` and `scoped-permissions` when `developer-portal` is `fail` or `skip` (so also after it was just set to `skip`); `oauth-discovery` when `public-api` is `fail` or `skip` and no MCP endpoint exists; `pkce-s256` when both `oauth-discovery` and `developer-portal` are `fail` or `skip`; `mcp-auth` when no MCP endpoint exists (this one is set even when it would have passed, and its score becomes 0). The message reads "Not applicable — dependency unmet". A passing or partial result is kept, except for `mcp-auth`.

The login rule adds three cases, with the message "Not applicable — nothing found asks for a login". `oauth-discovery`: `public-api` is `fail` or `skip` and the MCP server completed a handshake without a login. `pkce-s256`: `oauth-discovery` is `skip`. `scoped-permissions`: `oauth-discovery` is `skip` and `agent-auth-docs` is `fail`. None of the three applies when an MCP candidate could not be checked or could be behind a login, even if another candidate answered without one. None applies either when the audit saw a login of the site itself: `/api/` or `api.<domain>/` answered 401, or the site publishes `/.well-known/oauth-protected-resource` or `/.well-known/oauth-authorization-server`, valid or not. An API whose OpenAPI file lists no login is not treated as open. Hiding an API or credential documentation can make these checks not applicable; that is no reason to hide either.

## Who fixes it

The owner does (`fixBy: owner`). Whether a public API exists, how agents authenticate and what scopes it offers are product and security decisions. You cannot add an API, an OAuth server or a signing key by writing their descriptions, and a wrong one is a security fault. `integrate` writes none of these files.

Read each non-pass result by its kind:

- Cascade `skip` ("dependency unmet" or "nothing found asks for a login"): not applicable. The site has no public API, no MCP server or nothing that asks for a login, so these checks have nothing to measure. No edit. Report "not applicable: no public API detected".
- `skip` with "Could not verify portal (network unreachable)": not measured. Re-run the audit once. If it repeats, report it as unmeasured.
- Own `skip` (`cimd-support`, `agent-operator-signing`): the site does not offer it. No edit.
- `fail` or `partial` on a check that did run: a finding. It is still the owner's, and only meaningful if the site really has the API or server that the check describes.

## Fix (any framework)

Do not edit anything. For the final report:

1. If `public-api` is `fail` and the checks below it are cascade `skip`, write one line: "No public API or MCP server detected; the agent-auth checks do not apply." When the audit did find an MCP server that answers without a login, write instead: "No public API detected and nothing asks for a login; the agent-auth checks do not apply." Stop there.
2. If the owner says the site does have an API: name what the audit did not find (an OpenAPI file at a probed path or declared, a developer portal at a probed path, protected-resource metadata, a catalog), and ask the owner to publish or point to it.
3. If an OpenAPI file exists but the audit did not find it, for example on an API host, the owner can declare it, with real addresses:
   - On the home page, a response header such as `Link: <https://api.example.com/openapi.json>; rel="service-desc", </.well-known/api-catalog>; rel="api-catalog"`, or the same `rel` values on `<link>` elements in `<head>`. Leave out `api-catalog` without a catalog.
   - In `/.well-known/api-catalog` (RFC 9727, served as `application/linkset+json`), a `linkset` entry with an `anchor` and `service-desc` links.

   A declaration counts only when the audit can read its target: a JSON OpenAPI file with at least one operation (YAML is not read). `openapi-spec` accepts only a file it reads. `public-api` also counts home page `href`s that look like API links, `<link>` elements included, and `api-endpoints` some page links (see `agent-protocols`); neither opens them, so never link to something that does not work. `api-catalog-rfc9727` reads only the shape of the catalog, so check each address yourself. Never declare an API that does not exist. For an MCP server, see the `agent-protocols` guide.
4. For `partial` or `fail` on OAuth checks, report the audit's message: it names which step of the discovery chain broke.

## Pitfalls

- Do not create `/api`, `/developers`, an OpenAPI file, OAuth metadata, a signing directory or a catalog for a site that has no API. The checks would pass and the site would advertise something that does not exist.
- Do not read a cascade `skip` as a failure or as "fix `public-api` first". The right fix is often nothing.
- Do not add `S256` or a scope list to a document you do not control. The authorization server states them, not the site.
- A `skip` never authorizes an edit.

## Verify

When the owner adds real API surface, run `audit <local url> --json`. Expected: `public-api` `pass`, and the checks that were cascade `skip` now run and report their own status. For a site without an API the final state is `fail` for `public-api` and `skip` for the rest: report that as not applicable.
