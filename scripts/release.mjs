#!/usr/bin/env node
// Cut a release by hand, for a minor, major or exact version bump (merges ship patch releases automatically; see
// docs/releasing.md). It bumps the version in a fresh worktree of origin/main, runs the full release checks, opens
// and merges the "release: X.Y.Z" PR with your GitHub login, then waits for the Auto release workflow to tag it and
// for the Release workflow to publish. Your own checkout is never modified.
//
//   node scripts/release.mjs minor            # or major, patch, or an exact 0.33.0
//   node scripts/release.mjs --dry-run minor  # print the plan only
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compareVersions, git, nextVersion, run, tagExists, versionAt } from "./release-automation.mjs";

const CHECKS = [["npm", ["ci", "--no-fund", "--no-audit"]], ["npm", ["audit", "--audit-level=moderate"]], ["npm", ["run", "check:prices"]],
  ["npm", ["run", "typecheck"]], ["npm", ["run", "build"]], ["npm", ["test"]], ["npm", ["run", "verify:sdk"]]];
const { values, positionals } = parseArgs({ allowPositionals: true, options: { "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" } } });
if (values.help || positionals.length !== 1) {
  console.log("Usage: node scripts/release.mjs [--dry-run] major|minor|patch|X.Y.Z[-pre]");
  process.exit(values.help ? 0 : 2);
}
const fail = (message) => { console.error(`release: ${message}`); process.exit(1); };
const repository = run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
git(["fetch", "--quiet", "--tags", "origin", "main"]);
const base = git(["rev-parse", "origin/main"]), current = versionAt(base);
let version;
try { version = nextVersion(current, positionals[0]); } catch (error) { fail(error.message); }
if (compareVersions(version, current) <= 0) fail(`${version} is not greater than main's ${current}.`);
if (tagExists(`v${version}`)) fail(`v${version} already exists.`);
const branch = `release/v${version}`, title = `release: ${version}`;
console.log(`${repository}: main ${base.slice(0, 12)} is ${current}. Plan: bump to ${version} on ${branch}, check, open and merge "${title}", then wait for v${version} to publish.`);
if (values["dry-run"]) process.exit(0);

const directory = await mkdtemp(join(tmpdir(), "moguri-release-"));
const cleanup = async () => {
  try { git(["worktree", "remove", "--force", directory]); } catch {}
  await rm(directory, { recursive: true, force: true });
};
process.once("SIGINT", () => { void cleanup().finally(() => process.exit(130)); });
try {
  git(["worktree", "add", "--quiet", "-B", branch, directory, base]);
  run("npm", ["version", version, "--no-git-tag-version", "--ignore-scripts"], { cwd: directory });
  git(["-C", directory, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-am", title]);
  for (const [command, args] of CHECKS) {
    console.log(`$ ${command} ${args.join(" ")}`);
    run(command, args, { cwd: directory, stdio: "inherit" });
  }
  if (git(["-C", directory, "status", "--porcelain"])) fail("The checks changed tracked files. Inspect the worktree; nothing was pushed.");
  const bump = git(["-C", directory, "rev-parse", "HEAD"]);
  git(["-C", directory, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
  const url = run("gh", ["pr", "create", "--repo", repository, "--base", "main", "--head", branch, "--title", title, "--body", `Release ${version}, cut with scripts/release.mjs.`]);
  run("gh", ["pr", "merge", url, "--squash", "--delete-branch", "--match-head-commit", bump, "--subject", title, "--body", ""]);
  console.log(`Merged ${url}. Waiting for the Auto release workflow to tag v${version}...`);
  const deadline = Date.now() + 30 * 60_000;
  while (!tagExists(`v${version}`)) {
    if (Date.now() > deadline) fail(`v${version} was not tagged within 30 minutes. Inspect the Auto release workflow on main.`);
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    git(["fetch", "--quiet", "--tags", "origin"]);
  }
  const runId = run("gh", ["run", "list", "--repo", repository, "--workflow", "release.yml", "--branch", `v${version}`, "--limit", "1", "--json", "databaseId", "--jq", ".[0].databaseId // empty"]);
  if (runId) run("gh", ["run", "watch", runId, "--repo", repository, "--exit-status"], { stdio: "inherit" });
  console.log(`Released ${version}: https://github.com/${repository}/releases/tag/v${version}`);
} finally { await cleanup(); }
