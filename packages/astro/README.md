# @w2agent/astro

Astro integration for [w2agent](https://w2agent.dev) — generates an `llms.txt` page index from your build for AI agent discoverability, and serves `/.well-known/agent-card.json` if you provide one.

## Install

`@w2agent/astro` is not on npm. Use it from this repo.

Most sites do not need it: `npx w2agent@0.1.2-rc.0 integrate <url> --install` writes working files into your project.

To use the package, build a tarball from a checkout (Node 20.19.0+ and pnpm 9), then install the tarball in your project. `<your-project>` is an absolute path:

```bash
git clone https://github.com/w2agent/w2agent.git
cd w2agent
pnpm install
pnpm --filter @w2agent/astro build
cd packages/astro
pnpm pack --pack-destination <your-project>/vendor

cd <your-project>
npm install ./vendor/w2agent-astro-0.1.0.tgz
```

Commit `vendor/` with your project, so that CI finds the tarball. Then add the integration to your config:

```ts
// astro.config.mjs
import { defineConfig } from "astro/config";
import w2agent from "@w2agent/astro";

export default defineConfig({
  integrations: [w2agent()],
});
```

## What it does

**Static output** (`astro:build:done`):
- Lists the pages Astro built (title and meta description read from each built HTML file) in `llms.txt` in the build output. URLs use `site`, `base`, `trailingSlash` and the real page path, so content `slug`s and `draft` filtering follow your site. Pages with a robots `noindex` meta, endpoints and the 404/500 pages are left out.
- An existing `public/llms.txt` (for example one made by `w2agent generate`) is kept as is. Set `overwrite: true` to replace it with the generated index.
- Copies `public/.well-known/agent-card.json` → `dist/.well-known/agent-card.json` when that file exists (it is generated only with `--a2a-endpoint`)
- Fires an optional webhook on build complete

**Server output** (`output: 'server'`; Astro 5 has no `hybrid` mode):
- Astro passes only prerendered pages (`export const prerender = true`) to the build hook, so only those are listed in `llms.txt`. With none, nothing is written. The other build steps above still run.
- Injects `/llms.txt`, `/llms-full.txt`, `/.well-known/agent-card.json`, and `/api/w2agent-webhook` as server routes. Each file route reads from `public/` in the working directory and answers 404 when the file does not exist.

**`llms-full.txt`** is not produced by this integration in any mode. Generate it with `w2agent generate` into `public/` (see below).

## Options

```ts
w2agent({
  overwrite: false,            // replace an existing public/llms.txt with the generated index (default: false)
  webhookEnabled: true,        // inject /api/w2agent-webhook route in SSR mode (default: true)
  verbose: false,              // log extra info during build (default: false)
})
```

## Environment variables

| Variable | Description |
|----------|-------------|
| `W2AGENT_WEBHOOK_URL` | Upstream webhook URL to notify on build (optional) |
| `W2AGENT_WEBHOOK_TOKEN` | Bearer token attached to the outbound upstream call (optional) |
| `W2AGENT_INBOUND_TOKEN` | Required for the `/api/w2agent-webhook` relay route. Callers must send `Authorization: Bearer <token>`. When unset, the route returns 401. |

## Generate agent files

Generate `llms.txt` and `llms-full.txt` from a live site:

```bash
npx w2agent@0.1.2-rc.0 generate https://your-site.com --format llms-txt,full --no-platform --output ./public/
```

Only if your site runs an A2A agent, generate `agent-card.json` pointing at that agent's endpoint:

```bash
npx w2agent@0.1.2-rc.0 generate https://your-site.com --format agent-card --a2a-endpoint https://your-site.com/a2a --no-platform --output ./public/.well-known/
```
