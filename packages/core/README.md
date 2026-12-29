# @w2agent/core

The audit engine, generators and platform adapters behind the [`w2agent`](https://www.npmjs.com/package/w2agent) CLI. Use it to audit a site for AI-agent readiness or generate agent-readiness files from your own code.

Most users want the CLI instead.

## Install

```bash
npm install @w2agent/core
```

## Use

```typescript
import { runAudit, runGenerate } from "@w2agent/core";

const report = await runAudit("https://example.com");
console.log(report.overallScore, report.grade);

const result = await runGenerate("https://example.com", { maxPages: 20 });
for (const file of result.files) {
  console.log(file.filename, file.size);
}
```

Generation reference: [docs/GENERATE.md](https://github.com/w2agent/w2agent/blob/main/docs/GENERATE.md). Scoring rubric: [docs/CHECKS.md](https://github.com/w2agent/w2agent/blob/main/docs/CHECKS.md).

## Limit what an audit may reach

A website chooses its redirects and links. When you audit addresses that other people give you, pass a guard:

```typescript
const report = await runAudit(url, { isAllowedTarget: (target) => isAllowed(target) });
```

The guard judges each URL and redirect. With a guard, each connection also goes to a public address only. The address is checked when the connection opens, so a name that changes its DNS answer does not get around it. A refused audit throws an `AuditError` with `evidence.cause` `"TargetNotAllowedError"`. To allow other addresses, for example of your intranet, add a rule to the guard:

```typescript
import { isPublicAddress } from "@w2agent/core";

const guard = Object.assign((target: string) => isAllowed(target), {
  isAllowedAddress: (address: string) => isPublicAddress(address) || address.startsWith("10.1."),
});
```

Without a guard nothing is checked, except addresses that the website declares for its API and MCP server. A proxy from the environment (`NODE_USE_ENV_PROXY=1`) looks up names itself: a guard without a rule never uses it, and a guard with a rule uses it without the address check.

Source: https://github.com/w2agent/w2agent

MIT License.
