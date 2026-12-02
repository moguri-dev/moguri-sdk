// Shared release automation: version arithmetic and the Git/GitHub steps that CI (auto-release.mjs) and the
// maintainer's cut-a-release script (release.mjs) both use. See docs/releasing.md.
import { execFileSync } from "node:child_process";

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
export function parseVersion(value) {
  const match = VERSION.exec(String(value).replace(/^v/, ""));
  if (!match) throw new Error(`"${value}" is not a SemVer version (X.Y.Z or X.Y.Z-pre). Build metadata is not allowed.`);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ?? null };
}
export const formatVersion = ({ major, minor, patch, prerelease }) => `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ""}`;
/** major|minor|patch from the current version, or an exact version. A prerelease's patch step releases it as stable. */
export function nextVersion(current, bump) {
  const version = parseVersion(current);
  if (bump === "major") return formatVersion({ major: version.major + 1, minor: 0, patch: 0, prerelease: null });
  if (bump === "minor") return formatVersion({ major: version.major, minor: version.minor + 1, patch: 0, prerelease: null });
  if (bump === "patch") return formatVersion({ ...version, patch: version.prerelease ? version.patch : version.patch + 1, prerelease: null });
  return formatVersion(parseVersion(bump));
}
export function compareVersions(a, b) {
  const left = parseVersion(a), right = parseVersion(b);
  for (const key of ["major", "minor", "patch"]) if (left[key] !== right[key]) return left[key] - right[key];
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  const x = left.prerelease.split("."), y = right.prerelease.split(".");
  for (let index = 0; index < Math.max(x.length, y.length); index++) {
    if (x[index] === undefined) return -1;
    if (y[index] === undefined) return 1;
    const numeric = /^\d+$/.test(x[index]) && /^\d+$/.test(y[index]);
    const order = numeric ? Number(x[index]) - Number(y[index]) : x[index].localeCompare(y[index]);
    if (order) return order;
  }
  return 0;
}
/**
 * What a merge to main ships. A merge that changed the version (an explicit bump or a "release:" commit) is tagged
 * as it is; any other merge gets a patch bump first. Nothing ships twice.
 */
export function planRelease({ version, previousVersion, tagged }) {
  if (tagged) return previousVersion === version ? { action: "bump", version: nextVersion(version, "patch") } : { action: "none", version };
  return { action: "tag", version };
}

export const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options }).trim();
export const git = (args, options) => run("git", args, options);
export const tagExists = (tag) => {
  try { git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]); return true; } catch { return false; }
};
export const versionAt = (ref) => JSON.parse(git(["show", `${ref}:package.json`])).version;
