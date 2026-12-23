import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultProjectSettings, gitPushMethod } from "../packages/protocol/src/index.ts";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { agentPushEnvironment, pushProblem, pushUrl, remoteAddress } from "../apps/service/src/push-method.ts";
import { runProgram } from "../apps/service/src/program.ts";
import { startService } from "../apps/service/src/server.ts";
import { executeTool } from "../apps/service/src/tools.ts";
import { removeSettingsFileFixtureMarker } from "./fixtures/legacy-state.ts";
import { connectGithubSdk, githubServiceFixture } from "./github-workflows-fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { removeGenerated } from "./fixtures/access.ts";

const HTTPS = "https://github.com/generated-owner/fixture.git", SSH = "git@github.com:generated-owner/fixture.git";
async function repository(config = "") {
  const directory = await mkdtemp(join(tmpdir(), "moguri-push-")), root = join(directory, "checkout"), home = join(directory, "home");
  await mkdir(root); await mkdir(home); await writeFile(join(home, ".gitconfig"), config);
  const git = (args: string[], env: Record<string, string> = {}) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...env } }).trim();
  git(["init", "--initial-branch=main"]);
  const previous = process.env.HOME; process.env.HOME = home;
  return { directory, root, home, git, close: async () => { process.env.HOME = previous; await removeGenerated(directory); } };
}

test("a push method changes only network remotes and is layered global then project", () => {
  assert.equal(pushUrl(HTTPS, "ssh"), SSH);
  for (const method of ["https", "gh"] as const) assert.equal(pushUrl(SSH, method), HTTPS);
  assert.equal(pushUrl("ssh://git@ssh.github.com:443/generated-owner/fixture.git", "https"), HTTPS);
  assert.equal(pushUrl("ssh://deploy@git.example.invalid:2222/team/fixture.git", "ssh"), "ssh://deploy@git.example.invalid:2222/team/fixture.git");
  for (const url of ["/generated/remote.git", "../remote.git", "file:///generated/remote.git", "http://127.0.0.1:4000/fixture.git", "ext::generated-helper"]) {
    assert.equal(remoteAddress(url), null, url);
    for (const method of ["ssh", "https", "gh"] as const) assert.equal(pushUrl(url, method), url);
  }
  const project = defaultProjectSettings();
  assert.equal(gitPushMethod({}, project), "ssh");
  assert.equal(gitPushMethod({ git: { pushMethod: "gh" } }, project), "gh");
  project.repo.pushMethod = "https";
  assert.equal(gitPushMethod({ git: { pushMethod: "gh" } }, project), "https");
});

test("an agent's plain push follows the method over the user's own rewrite rules and leaves the repository config alone", async () => {
  const f = await repository("[url \"https://github.com/\"]\n\tpushInsteadOf = git@github.com:\n[url \"https://github.com/\"]\n\tinsteadOf = gh:\n");
  try {
    f.git(["remote", "add", "origin", HTTPS]); f.git(["remote", "add", "short", "gh:generated-owner/fixture.git"]);
    f.git(["remote", "add", "split", HTTPS]); f.git(["remote", "set-url", "--push", "split", HTTPS.replace("fixture", "mirror")]);
    f.git(["remote", "add", "local", join(f.directory, "remote.git")]);
    const before = await readFile(join(f.root, ".git", "config"), "utf8");
    const push = (remote: string, env: Record<string, string>) => f.git(["remote", "get-url", "--push", remote], env);
    const ssh = agentPushEnvironment("ssh", [{ root: f.root, method: "ssh" }], { SSH_AUTH_SOCK: "/generated/agent.sock" });
    for (const remote of ["origin", "short"]) assert.equal(push(remote, ssh), SSH, remote);
    assert.equal(push("split", ssh), SSH.replace("fixture", "mirror"));
    assert.equal(push("local", ssh), join(f.directory, "remote.git"));
    assert.equal(f.git(["remote", "get-url", "origin"], ssh), HTTPS, "fetches keep the configured URL");
    assert.equal(ssh.SSH_AUTH_SOCK, "/generated/agent.sock");
    f.git(["remote", "set-url", "origin", SSH]);
    const https = agentPushEnvironment("https", [{ root: f.root, method: "https" }], { SSH_AUTH_SOCK: "/generated/agent.sock" });
    assert.equal(push("origin", https), HTTPS); assert.equal(https.SSH_AUTH_SOCK, undefined);
    assert.equal(Object.values(https).some((value) => value.includes("credential")), false);
    const gh = agentPushEnvironment("gh", [{ root: f.root, method: "gh" }]);
    assert.equal(push("origin", gh), HTTPS);
    assert.equal(f.git(["config", "--get-all", "credential.https://github.com.helper"], gh), "!gh auth git-credential");
    f.git(["remote", "set-url", "origin", HTTPS]);
    assert.equal(await readFile(join(f.root, ".git", "config"), "utf8"), before);
    // A remote added after the command started is covered for public hosts.
    f.git(["remote", "add", "later", "https://gitlab.com/generated-owner/fixture.git"]);
    assert.equal(push("later", ssh), "git@gitlab.com:generated-owner/fixture.git");
  } finally { await f.close(); }
});

test("a command says what SSH is missing and never tries HTTPS", { timeout: ciTime(30_000) }, async () => {
  const f = await repository(), bin = join(f.directory, "bin"), log = join(f.directory, "ssh.log"), path = process.env.PATH;
  try {
    await mkdir(bin);
    const ssh = generatedProgram(join(bin, "ssh"), { shell: `echo "$@" >> '${log.replaceAll("\\", "/")}'\necho "git@github.com: Permission denied (publickey)." >&2\nexit 255` });
    process.env.PATH = `${bin}${delimiter}${path}`;
    // Git for Windows prefers its own ssh over the one on PATH.
    if (process.platform === "win32") f.git(["config", "core.sshCommand", `'${ssh.replaceAll("\\", "/")}'`]);
    f.git(["-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "commit", "--allow-empty", "--no-gpg-sign", "-m", "Generated"]); f.git(["remote", "add", "origin", HTTPS]);
    const run = (pushMethod?: "ssh") => executeTool(f.root, { id: "generated", name: "run_command", arguments: { command: "git push origin main", timeoutMs: 10_000 } }, AbortSignal.timeout(ciTime(20_000)), () => {}, () => {}, undefined,
      { mode: "agent", folders: { denied: [], readOnly: [] }, env: "Local", ...(pushMethod ? { pushMethod } : {}) });
    const result = JSON.parse((await run("ssh")).text) as { pushProblem?: string };
    assert.match(result.pushProblem ?? "", /github\.com accepted none of your SSH keys.*did not try another way/s);
    assert.match(await readFile(log, "utf8"), /git@github\.com git-receive-pack/);
  } finally { process.env.PATH = path; await f.close(); }
});

test("push problems name the missing part for each method and ignore unrelated failures", () => {
  assert.match(pushProblem("Host key verification failed.", "ssh", SSH)!, /known hosts/);
  assert.match(pushProblem("fatal: could not read Username for 'https://github.com': terminal prompts disabled", "gh", HTTPS)!, /gh is not signed in to github\.com/);
  assert.match(pushProblem("remote: Invalid username or token.", "https", HTTPS)!, /no working HTTPS login for github\.com/);
  for (const method of ["ssh", "https", "gh"] as const) assert.equal(pushProblem("! [rejected] main -> main (non-fast-forward)", method, HTTPS), null);
});

test("a reviewed push uses and shows the method's address, and a changed method needs a new review", { timeout: ciTime(120_000) }, async () => {
  const targets: string[] = [];
  let refused = false;
  const home = process.env.HOME; process.env.HOME = tmpdir();
  const f = await githubServiceFixture({ runProgram: async (executable, args, request) => {
    if (executable !== "git") throw new Error("Generated fixture forbids real GitHub requests.");
    const index = args.findIndex((value) => remoteAddress(value)), env = { ...request.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    if (index < 0 || !args.some((value) => value === "ls-remote" || value === "--porcelain")) return runProgram(executable, args, { ...request, env });
    targets.push(args[index]!);
    if (refused) return runProgram(process.execPath, ["-e", "console.error('git@github.com: Permission denied (publickey).'); process.exitCode = 128"], { ...request, env });
    return runProgram(executable, args.with(index, f.remote), { ...request, env });
  } });
  try {
    f.git(["remote", "set-url", "origin", HTTPS]);
    await writeFile(join(f.root, "fixture.txt"), "generated change\n"); f.git(["commit", "--no-gpg-sign", "-am", "Generated change"]);
    const action = { kind: "git.push" as const, remote: "origin", branch: "main", forceWithLease: false };
    const stale = (await f.sdk.github.preview(f.scope, action)).preview;
    assert.deepEqual(stale.document.remote!.transport, { method: "ssh", url: SSH }); assert.equal(stale.document.remote!.url, HTTPS);
    const settings = f.sdk.settings.get()!;
    await f.sdk.settings.update({ ...settings.values, git: { pushMethod: "https" } }, settings.revision);
    const { configuration } = await f.sdk.projects.configuration(f.projectId);
    await f.sdk.projects.configure(f.projectId, { ...configuration.values, repo: { ...configuration.values.repo, pushMethod: "gh" } }, configuration.revision);
    assert.deepEqual((await f.sdk.github.preview(f.scope, action)).preview.document.remote!.transport, { method: "gh", url: HTTPS });
    assert.deepEqual([...new Set(targets)], [SSH, HTTPS]);
    const before = f.bare(["rev-parse", "main"]);
    refused = true;
    const latest = (await f.sdk.projects.configuration(f.projectId)).configuration;
    await f.sdk.projects.configure(f.projectId, { ...latest.values, repo: { ...latest.values.repo, pushMethod: "ssh" } }, latest.revision);
    targets.length = 0;
    await assert.rejects(f.sdk.github.preview(f.scope, action), /accepted none of your SSH keys/);
    assert.deepEqual(targets, [SSH]); assert.equal(f.bare(["rev-parse", "main"]), before);
  } finally { process.env.HOME = home; await f.close(); }
});

test("updating keeps HTTPS for projects that pushed over HTTPS and gives new ones SSH", { timeout: ciTime(120_000) }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-push-upgrade-")), stateDir = join(directory, "state"), retentionKey = randomBytes(32);
  const roots = Object.fromEntries(["https", "ssh", "plain", "missing"].map((name) => [name, join(directory, name)])) as Record<string, string>;
  const git = (root: string, args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore", env: { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1" } });
  const open = async () => { const service = await startService({ stateDir, retentionKey }); const sdk = new MoguriSdk(service.connection); await connectGithubSdk(sdk); return { service, sdk, close: async () => { sdk.disconnect(); await service.close(); } }; };
  const home = process.env.HOME; process.env.HOME = directory;
  const method = async (sdk: MoguriSdk, id: string) => (await sdk.projects.configuration(id)).configuration.values.repo.pushMethod;
  try {
    const ids: Record<string, string> = {};
    let app = await open();
    for (const [name, root] of Object.entries(roots)) {
      await mkdir(root); if (name !== "plain") { git(root, ["init"]); git(root, ["remote", "add", "origin", name === "ssh" ? SSH : HTTPS]); }
      ids[name] = (await app.sdk.command({ type: "project.add", path: root })).id!;
    }
    const revision = async () => (await app.sdk.projects.configuration(ids.https!)).configuration.revision, reviewed = await revision();
    await app.close();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    removeSettingsFileFixtureMarker(db); db.exec("PRAGMA user_version=133"); db.close();
    const hidden = join(directory, "elsewhere"); await rename(roots.missing!, hidden);
    app = await open();
    assert.deepEqual(await Promise.all(["https", "ssh", "plain", "missing"].map((name) => method(app.sdk, ids[name]!))), ["https", undefined, undefined, undefined]);
    assert.equal(await revision(), reviewed, "reviews and repositories bound to the project's settings stay valid");
    const later = join(directory, "later"); await mkdir(later); git(later, ["init"]); git(later, ["remote", "add", "origin", HTTPS]);
    const added = (await app.sdk.command({ type: "project.add", path: later })).id!;
    const { configuration } = await app.sdk.projects.configuration(ids.https!), { pushMethod: _method, ...repo } = configuration.values.repo;
    await app.sdk.projects.configure(ids.https!, { ...configuration.values, repo }, configuration.revision);
    await app.close(); await rename(hidden, roots.missing!);
    app = await open();
    // The choice the user made after the update stays; a folder that was away is checked once it is back; new projects use the default.
    assert.deepEqual([await method(app.sdk, ids.https!), await method(app.sdk, ids.missing!), await method(app.sdk, added)], [undefined, "https", undefined]);
    await app.close();
  } finally { process.env.HOME = home; await removeGenerated(directory); }
});
