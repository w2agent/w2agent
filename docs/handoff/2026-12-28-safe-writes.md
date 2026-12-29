# Safe writes and text from other sources (2026-12-28)

A review before the release found places where a cloned repository, an audited website or an API answer could do more than it should. This branch fixes them.

## Places that write files

| Place | Result |
|---|---|
| `generate` | fixed |
| `integrate` without `--install` (generated files and platform files) | fixed |
| `agent deploy` | fixed |
| `audit --output` | fixed |
| build script of the Next.js adapter (`.w2agent/index.md`) | fixed: removes the name, then creates the file |
| Astro integration (`llms.txt`, `.well-known/agent-card.json` in the build output) | fixed: a server build copies links of `public/` as links |
| `integrate --install` (core install executor) | safe: checks each destination and creates files with `wx` |
| saved login (`auth.ts`) | safe: own folder in the home directory, new file and rename |
| Docusaurus plugin and template | safe: Docusaurus empties the build folder and copies contents (read in 3.9.2) |
| Nuxt module, Shopify app, WordPress plugin, generated `setup.sh` | safe: they write no local file |
| build scripts of the Nuxt and Astro adapters | safe: they call the CLI |
| `scripts/`, `packages/core/scripts/` | developer tools, only fixed paths of this repository |

## Decisions

- One helper, `packages/cli/src/output-files.ts`, uses `checkDestination` of core. It checks all files before the first write, and each file again before its own write. Then it writes a new file with a random name and renames it. A rename replaces a link and never follows it, also on Windows.
- The user chooses the output folder, so the folder may be a link or lie outside the project. The default folder is different: a repository can contain `w2agent-output` as a link. It is recognised by its path, so typing the name or a folder below it does not change the rule.
- A refused write is `unknown_failure` with exit 1 in JSON mode. There is no new reason.
- `audit --output` still writes to devices and pipes, such as `/dev/stdout`.
- `plainText` removes control and bidirectional characters. JSON keeps the value and writes them as `\uXXXX`.
- The GitHub Action updates a comment only when its text starts with the marker and a bot or the owner of the token wrote it.
- A config file sets only the five documented keys of `audit`. Other keys are named on stderr. A warning is not part of the JSON report.
- `runAudit`, `crawlSite`, `probeSiteMetadata` and `runGenerate` use `defaultGuard` for the start address when the caller gives no guard. A guard that allows everything switches it off. A local start site keeps its access to the network, except to metadata addresses. In the CLI, `--allow-host` opens only the host that it names; the other metadata addresses stay closed (corrected in cd10678, the first version opened all).

- An existing file in a folder that takes no new file is written in place with `O_NOFOLLOW`. Windows has no such flag and reports the error. Only the checked file is changed, and only if it has no second name (725389b).
- For the default folder, the check covers the whole path to the output folder, so a link `w2agent-output/site` that leads outside is refused too (725389b).

## Review

A second reviewer found, and this branch fixes: `integrate` looked for the reason of an empty crawl without the default guard; a hidden character in a password defeated the redaction of human output; the YAML parser printed lines of the config file raw; a file in a read-only folder could not be overwritten; a folder below a linked default folder was not checked; a site or shop description could start a heading or list.

## Tests

The new tests failed on the old code, except those for allowed use. `scripts/release/hostile-cases.mjs` has no link case: its cases are answers of a website, and each run starts in an empty folder. `packages/cli/tests/output-links-cli.test.ts` covers links with the built CLI.

## Open points

- The WordPress plugin still lets the site description start a heading or list in its quote line. There was no PHP to run a change.
- `.w2agent/` is passed with `--output` by the action and by the Next.js build script, so it counts as a folder that the user chose. A repository can contain it as a link.
- A process that swaps a parent folder between the second check and the write can still redirect the write. Node has no `openat`.
- The action reads only the first page of the comments.
- The CLI needs new exports of core. Release both packages together.
