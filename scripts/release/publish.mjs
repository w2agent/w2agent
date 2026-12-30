#!/usr/bin/env node
// Publishes the packed tarballs whose version is not on npm yet. Used by publish.yml only.
//
//   node scripts/release/publish.mjs <true|false: the GitHub release is a prerelease> <release tag> <tarball>...
//
// A version such as 0.1.2-rc.0 goes to the npm tag "next", 0.1.2 to "latest". The kind of the
// GitHub release must agree with the versions: a trial must not reach "latest", and a final release
// must not depend on a trial version. The tag of the release must be v<version of w2agent>.
// Nothing is published when they disagree.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** `packages`: name, version, tarball and `published`. Returns what to publish and its tag. */
export function planPublish(packages, isPrerelease, tag) {
  const expected = `v${packages.find((p) => p.name === "w2agent")?.version}`;
  if (tag !== expected)
    throw new Error(`The release tag is ${tag}, but the commit has ${expected}`);
  const isTrial = ({ version }) => version.includes("-");
  const pending = packages.filter((p) => !p.published);
  const wrong = isPrerelease ? pending.filter((p) => !isTrial(p)) : packages.filter(isTrial);
  if (wrong.length > 0) {
    const names = wrong.map((p) => `${p.name}@${p.version}`).join(", ");
    throw new Error(
      `The GitHub release is ${isPrerelease ? "a prerelease" : "not a prerelease"}, but it has ${names}`,
    );
  }
  return pending.map((p) => ({ ...p, tag: isTrial(p) ? "next" : "latest" }));
}

function readPackage(tarball) {
  const json = execFileSync("tar", ["-xzOf", tarball, "package/package.json"], {
    encoding: "utf8",
  });
  const { name, version } = JSON.parse(json);
  return { name, version, tarball };
}

function isPublished({ name, version }) {
  try {
    const args = ["view", `${name}@${version}`, "version"];
    const stdio = ["ignore", "pipe", "ignore"];
    return execFileSync("npm", args, { encoding: "utf8", stdio }).trim() !== "";
  } catch {
    return false;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [flag, releaseTag, ...tarballs] = process.argv.slice(2);
  if (!["true", "false"].includes(flag) || tarballs.length === 0) {
    throw new Error("usage: publish.mjs <true|false> <release tag> <tarball>...");
  }
  const packages = tarballs
    .map(readPackage)
    .map((entry) => ({ ...entry, published: isPublished(entry) }));
  for (const { name, version } of packages.filter((p) => p.published)) {
    console.log(`${name}@${version} is already on npm, skipping`);
  }
  for (const { tarball, tag } of planPublish(packages, flag === "true", releaseTag)) {
    const args = ["publish", tarball, "--provenance", "--access", "public", "--tag", tag];
    execFileSync("npm", args, { stdio: "inherit" });
  }
}
