// CI side of releases (.github/workflows/auto-release.yml), run on every push to main except Markdown-only ones. A merge that
// changed the version is tagged as it is; any other merge gets a "release: X.Y.Z" patch bump PR that this script opens and
// squash-merges, and the bump commit is tagged. The tag then dispatches release.yml, because tags and merges made
// with the workflow token never trigger other workflows. Requires GH_TOKEN with contents, pull-requests and actions
// write. See docs/releasing.md.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, planRelease, run, tagExists, versionAt } from "./release-automation.mjs";

const repository = process.env.GITHUB_REPOSITORY, branch = "main";
if (!repository || !process.env.GH_TOKEN) throw new Error("auto-release runs in GitHub Actions with GITHUB_REPOSITORY and GH_TOKEN set.");
const gh = (args) => run("gh", args);
git(["config", "user.name", "github-actions[bot]"]);
git(["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
git(["fetch", "--quiet", "--tags", "origin", branch]);
const tip = git(["rev-parse", `origin/${branch}`]);
const version = versionAt(tip), previousVersion = versionAt(`${tip}^`);
const plan = planRelease({ version, previousVersion, tagged: tagExists(`v${version}`) });
console.log(`main ${tip.slice(0, 12)}: package version ${version}, previous ${previousVersion}. Plan: ${plan.action} ${plan.version}.`);
if (plan.action === "none") process.exit(0);

let target = tip;
if (plan.action === "bump") {
  const bumpBranch = `release/v${plan.version}`, title = `release: ${plan.version}`;
  if (tagExists(`v${plan.version}`)) throw new Error(`v${plan.version} already exists but main is still at ${version}. Inspect the tags; nothing was released.`);
  const open = gh(["pr", "list", "--repo", repository, "--head", bumpBranch, "--state", "open", "--json", "number", "--jq", ".[0].number // empty"]);
  if (open) throw new Error(`Bump PR #${open} for ${plan.version} is already open. Merge or close it; no second bump was made.`);
  const directory = await mkdtemp(join(tmpdir(), "moguri-auto-release-"));
  try {
    git(["worktree", "add", "--quiet", "-B", bumpBranch, directory, tip]);
    run("npm", ["version", plan.version, "--no-git-tag-version", "--ignore-scripts"], { cwd: directory });
    git(["-C", directory, "commit", "--quiet", "--no-verify", "-am", title]);
    const bump = git(["-C", directory, "rev-parse", "HEAD"]);
    git(["-C", directory, "push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${bumpBranch}`]);
    const url = gh(["pr", "create", "--repo", repository, "--base", branch, "--head", bumpBranch, "--title", title,
      "--body", `Automatic patch release after ${tip.slice(0, 12)}. Merged by the Auto release workflow, which then tags it.`]);
    gh(["pr", "merge", url, "--squash", "--delete-branch", "--match-head-commit", bump, "--subject", title, "--body", ""]);
    git(["fetch", "--quiet", "origin", branch]);
    target = git(["rev-parse", `origin/${branch}`]);
    if (versionAt(target) !== plan.version || git(["log", "-1", "--format=%s", target]) !== title) {
      throw new Error(`main moved after the bump merged; ${target.slice(0, 12)} is not "${title}". Tag it by hand after inspecting.`);
    }
  } finally {
    try { git(["worktree", "remove", "--force", directory]); } catch (error) { console.error(`Bump worktree cleanup failed: ${error.message}`); }
    await rm(directory, { recursive: true, force: true });
  }
}
const tag = `v${plan.version}`;
git(["tag", "-a", tag, target, "-m", `Release ${plan.version}`]);
git(["push", "--quiet", "origin", `refs/tags/${tag}`]);
gh(["workflow", "run", "release.yml", "--repo", repository, "--ref", tag, "-f", `tag=${tag}`]);
console.log(`Tagged ${tag} at ${target.slice(0, 12)} and dispatched the Release workflow.`);
