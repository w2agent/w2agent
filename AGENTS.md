# AGENTS.md

## Asked to use w2agent on a site? Start here

- Do not edit this repository. Work in the site's own project.
- Follow [docs/AGENT-PLAYBOOK.md](docs/AGENT-PLAYBOOK.md), or load [skills/w2agent/SKILL.md](skills/w2agent/SKILL.md).
- Run the CLI. Do not read `packages/core` to learn it. `w2agent schema` prints every command, flag and value as JSON.
- Flags, JSON documents and exit codes: [docs/CLI-AGENT-MODE.md](docs/CLI-AGENT-MODE.md).

Everything below is for people changing w2agent itself.

## Architecture

pnpm workspace with Turborepo. Node 20.19.0+ and pnpm 9.

- `packages/core/`: audit engine, generators, platform adapters. Published as `@w2agent/core`.
- `packages/cli/`: the CLI. Published as `w2agent`. Depends on core through `workspace:*`.
- `packages/astro`, `packages/docusaurus`, `packages/nuxt`: installable framework integrations.
- `packages/wordpress`: PHP plugin (no build step).
- `packages/shopify-app`: Shopify app (Remix).
- `packages/github-action`: GitHub Action.
- `docs/`: user and design docs. `skills/w2agent/`: the agent skill. `.claude-plugin/` and `plugin.json`: plugin manifests.

## Commands

Run from the repo root.

| Command | What it does |
|---|---|
| `pnpm install` | Install dependencies. |
| `pnpm build` | Build core and cli (and every other package that has a build). |
| `pnpm test` | All unit tests. Builds first. |
| `pnpm --filter @w2agent/core test -- -t "pattern"` | One core test or a group of tests by name. |
| `pnpm --filter @w2agent/core test:integration` | Integration tests. They build real platform projects and audit them. |
| `pnpm release:hostile` | Release rule 1, see [Release checklist](#release-checklist). A few minutes, by hand. |
| `pnpm release:scores` | Compares the scores of about 40 public sites between two versions. |
| `pnpm test:release` | Tests of the release scripts. |
| `pnpm test:agent-surfaces` | Validates `SKILL.md`, the plugin manifests and the version pins. Needs a built CLI (`pnpm build` first). |
| `pnpm dev` | Watch mode. |
| `pnpm --filter @w2agent/core gen:guides` | Regenerate `guides.generated.ts` after editing `skills/w2agent/references/checks/*.md`. The build fails when it is stale. |
| `pnpm lint` | Biome check (what CI runs). |

`pnpm lint:fix` and `pnpm format` run Biome with `--write` over everything Biome sees, including untracked directories. Prefer `pnpm exec biome check --write <paths>` on the files you changed.

CI runs `pnpm lint`, `pnpm test`, `pnpm test:agent-surfaces` and `pnpm test:release` on Node 22.

## Tests

- Unit tests use Vitest and live next to each package. Add a test for every bug fix and new behavior.
- Change a core check or generator: run the single-test command above first, then `pnpm test`.
- Integration tests are slower. Run them when you touch platform adapters or `integrate`.
- CI runners are several times slower than a laptop. Do not assert a tight wall-clock limit; compare how time grows with input size. Run repeated slow subprocesses with async calls, not back-to-back `execFileSync`.

## CLI contract

- Changing a CLI flag, command or JSON output? Keep `w2agent schema` and [docs/CLI-AGENT-MODE.md](docs/CLI-AGENT-MODE.md) in sync. Agents depend on both.
- Keep the playbook and the skill consistent with the CLI. They are public and read by agents with no other context.

## Docs conventions

- This file is the single source of contributor instructions. `CLAUDE.md` only imports it (`@AGENTS.md`). Do not copy content into other agent files.
- Everything in this repository is public. No machine paths, internal hostnames, private repo names or business strategy.
- Repo URL: `https://github.com/w2agent/w2agent`.
- Use `npx w2agent@<version>` with an explicit version in user-facing docs.
- Other contributor details (adding platforms, test architecture): [CONTRIBUTING.md](CONTRIBUTING.md).

## Release

Packages: `@w2agent/core` and `w2agent`. A GitHub release triggers `.github/workflows/publish.yml`. It runs build and test, packs both packages with `pnpm pack`, then publishes each tarball whose version is not on npm yet, through npm trusted publishing (OIDC). No npm token is stored. Each package's trusted publisher on npmjs.com names repo `w2agent/w2agent` and workflow `publish.yml`.

Never run `npm publish` from a package directory: npm does not rewrite the `workspace:*` dependency on `@w2agent/core`. `pnpm pack` does.

First release of a new package: npm needs the package to exist before a trusted publisher can be configured for it, so publish a prerelease by hand from a `pnpm pack` tarball. The trusted publisher must allow `npm publish`, and a new configuration expires without a successful publish within 2 days. Final versions always come from `publish.yml`; cut the release from a commit whose CI passed.

A prerelease version such as `0.1.2-rc.0` goes to the npm tag `next`, a final version to `latest` (`scripts/release/publish.mjs`). Nothing is published when the version and the kind of the GitHub release disagree, or when the release tag is not `v` and the version of `w2agent`.

### Release checklist

Four rules. Each must hold for the code that is released. When the code changes after a rule passed, that rule runs again; a change of only version numbers does not count. Fixes for the findings of rule 2 need a check of each fix and its callers, not a second whole review.

1. **Hostile test.** `pnpm release:hostile` passes. It runs the packed CLI, both `audit` and `generate`, against bad pages, slow and never-ending servers and 100-page sites, with limits on time and memory, and compares it with the last published version. It fails when a limit is broken or a result is clearly worse. Do not raise a limit or remove a case to make it pass. Add a case for each new problem of this kind. It takes a few minutes, runs on your machine and not in GitHub Actions.
2. **Whole-code security review.** Needed when the release touches code that reads websites or writes files. Two different models each review all of that code, not the diff: `crawl`, `shared`, `audit`, `generate`, `adapters`, `site-types` and `install` in `packages/core/src`, `packages/cli/src`, and the `wordpress`, `shopify-app` and `github-action` packages. No release with a serious finding open.
3. **Trial version first.** Publish a prerelease to `next`. Then test the real install (`npm install w2agent@next` in an empty folder) on Node 20, 22 and 24, and run `pnpm release:scores --new next`: about 40 public sites, scores compared with the last version. Explain each difference in the release notes, or fix it.
4. **One day between the trial version and the final one.** An urgent security fix may skip the wait, not rules 1 to 3.

### Steps

Work on a branch `release/X.Y.Z` with a pull request, so that CI runs on it and `main` never shows a trial version in its docs.

1. Do steps A to D with the version `X.Y.Z-rc.0`. Then `gh release create vX.Y.Z-rc.0 --prerelease --target release/X.Y.Z`. The `published` event of a prerelease starts `publish.yml` too. Do rules 3 and 4. After a fix, continue with `-rc.1`.
2. Do steps A to D with the version `X.Y.Z`, with no other change. Merge, then `gh release create vX.Y.Z`.

- **A.** Bump `version` in `packages/cli/package.json` (and in `packages/core/package.json` when core changed).
- **B.** Update the pinned `w2agent@<version>` in `README.md`, `README_CN.md`, `docs/AGENT-PLAYBOOK.md`, `skills/w2agent/SKILL.md` and the READMEs of `packages/cli`, `packages/astro`, `packages/nuxt` and `packages/docusaurus`. Also update the install pin in `packages/github-action/action.yml` and the `@vX.Y.Z` action ref in `packages/github-action/README.md`. `pnpm test` (the github-action package tests) fails until they match.
- **C.** Update `version` in `.claude-plugin/plugin.json` and the root `plugin.json`.
- **D.** Run `pnpm test:agent-surfaces`. It fails until every pin matches the CLI version.
