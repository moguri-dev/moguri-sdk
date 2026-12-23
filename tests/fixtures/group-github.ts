import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProgram } from "../../apps/service/src/program.ts";
import type { ProviderAdapter } from "../../apps/service/src/provider.ts";
import { githubServiceFixture } from "../github-workflows-fixture.ts";
import { generatedProgram } from "./generated-program.ts";

const environment = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Generated", "-c", "user.email=generated@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { cwd, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
interface Pull { number: number; title: string; body: string; state: string; draft: boolean; merged: boolean; merged_at?: string; head: string; base: string }

/** A Local group chat over generated repositories, each with its own bare remote and its own in-memory GitHub repository. */
export async function groupGithubFixture(names = ["generated-api", "generated-web", "generated-docs"], provider?: ProviderAdapter, retentionKey?: Buffer) {
  const pulls = new Map<string, Pull[]>(names.map((name) => [name, []])), writes: { method: string; path: string }[] = [], failing = new Set<string>();
  let remotes = "";
  const bare = (name: string) => join(remotes, `${name}.git`), headSha = (name: string, branch: string) => git(bare(name), "rev-parse", "--verify", `refs/heads/${branch}`);
  const repository = (name: string) => ({ id: 41 + names.indexOf(name), name, full_name: `generated-owner/${name}`, owner: { login: "generated-owner", type: "User" }, description: "Generated repository",
    html_url: `https://github.com/generated-owner/${name}`, visibility: "private", private: true, default_branch: "main", ssh_url: `git@github.com:generated-owner/${name}.git`,
    clone_url: `https://github.com/generated-owner/${name}.git`, license: null });
  const view = (name: string, pull: Pull) => ({ id: 100 + pull.number, ...pull, html_url: `https://github.com/generated-owner/${name}/pull/${pull.number}`, node_id: `PR_${name}_${pull.number}`,
    updated_at: "2026-01-01T00:00:00Z", created_at: "2026-01-01T00:00:00Z", user: { login: "generated-owner" }, labels: [], assignees: [], requested_reviewers: [], commits: 1, changed_files: 1,
    head: { ref: pull.head, sha: headSha(name, pull.head), repo: repository(name) }, base: { ref: pull.base, sha: headSha(name, pull.base), repo: repository(name) } });
  const answer = (method: string, path: string, fields: Record<string, string>): unknown => {
    if (path === "user") return { login: "generated-owner", id: 42 };
    const match = /^repos\/generated-owner\/([^/?]+)(?:\/(.*))?$/.exec(path), name = match?.[1], rest = match?.[2] ?? "";
    if (!name || !pulls.has(name)) throw new Error(`Unexpected generated GitHub request: ${method} ${path}`);
    const list = pulls.get(name)!;
    if (method !== "GET") { writes.push({ method, path }); if (failing.has(name)) return null; }
    if (!rest) return repository(name);
    if (rest.startsWith("branches/")) {
      const branch = decodeURIComponent(rest.slice("branches/".length));
      try { return { name: branch, commit: { sha: headSha(name, branch) } }; } catch { return null; }
    }
    if (method === "POST" && rest === "pulls") {
      const pull: Pull = { number: 10 * (names.indexOf(name) + 1) + list.length + 1, title: fields.title!, body: fields.body ?? "", state: "open", draft: fields.draft === "true", merged: false, head: fields.head!, base: fields.base! };
      list.push(pull); return view(name, pull);
    }
    if (rest.startsWith("pulls?")) {
      const state = /[?&]state=(\w+)/.exec(rest)?.[1], head = decodeURIComponent(/[?&]head=([^&]+)/.exec(rest)?.[1] ?? "").split(":").at(-1);
      return list.filter((pull) => (state === "all" || pull.state === (state ?? "open")) && (!head || pull.head === head)).map((pull) => view(name, pull));
    }
    const selected = list.find((pull) => pull.number === Number(/^(?:pulls|issues)\/(\d+)$/.exec(rest)?.[1]));
    if (selected) {
      if (method === "PATCH") Object.assign(selected, { ...(fields.title !== undefined ? { title: fields.title } : {}), ...(fields.body !== undefined ? { body: fields.body } : {}) });
      return view(name, selected);
    }
    throw new Error(`Unexpected generated GitHub request: ${method} ${path}`);
  };
  const fixture = await githubServiceFixture({ runProgram: async (executable, args, request) => {
    if (executable !== "gh") return runProgram(executable, args, { ...request, env: { ...request.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    const index = args.indexOf("--method"), fields: Record<string, string> = {};
    for (let field = 0; field < args.length - 1; field++) if (args[field] === "--raw-field" || args[field] === "--field") { const value = args[field + 1]!, split = value.indexOf("="); fields[value.slice(0, split)] = value.slice(split + 1); }
    const data = answer(args[index + 1]!, args[index + 2]!, fields);
    return data === null ? "HTTP/2.0 404 Not Found\r\n\r\n{}" : `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(data)}`;
  } }, provider, retentionKey, { githubCliRead: async (endpoint) => {
    if (/\/commits\/[a-f0-9]+\//.test(endpoint)) return { total_count: 0, check_runs: [], statuses: [] };
    return answer("GET", endpoint, {});
  } });
  remotes = join(fixture.directory, "remotes"); await mkdir(remotes);
  const ssh = join(fixture.directory, "generated-git-ssh.mjs");
  await writeFile(ssh, `import { spawnSync } from "node:child_process";
const match = /^(git-upload-pack|git-receive-pack) 'generated-owner\\/([a-z-]+)\\.git'$/.exec(process.argv.at(-1));
if (!match || !${JSON.stringify(names)}.includes(match[2])) process.exit(65);
const result = spawnSync(match[1], [${JSON.stringify(remotes)} + "/" + match[2] + ".git"], { stdio: "inherit", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
process.exit(result.status ?? 67);
`);
  const sshCommand = JSON.stringify(generatedProgram(join(fixture.directory, "generated-git-ssh"), { node: ssh }).replaceAll("\\", "/"));
  const projects: { id: string; name: string; path: string }[] = [];
  for (const name of names) {
    const path = join(fixture.directory, name); await mkdir(path);
    git(remotes, "init", "-q", "--bare", "--initial-branch=main", `${name}.git`); git(path, "init", "-q", "-b", "main");
    await writeFile(join(path, "AGENTS.md"), `Generated rules of ${name}.\n`);
    for (const [key, value] of [["user.name", "Generated"], ["user.email", "generated@example.invalid"], ["commit.gpgSign", "false"], ["core.hooksPath", fixture.hooks], ["core.sshCommand", sshCommand]] as const) git(path, "config", key, value);
    git(path, "add", "."); git(path, "commit", "-q", "-m", "Generated base"); git(path, "remote", "add", "origin", repository(name).ssh_url); git(path, "push", "-q", "origin", "main");
    projects.push({ id: (await fixture.sdk.projects.add(path)).id!, name, path });
  }
  const revision = (id: string) => fixture.service.controller.snapshot().projectConfigurations.find((value) => value.projectId === id)?.revision ?? 0;
  const folderId = (await fixture.sdk.projects.group("Generated product", projects.map(({ id }) => ({ projectId: id, revision: revision(id) })))).id!;
  const session = (id: string) => fixture.service.controller.snapshot().sessions.find((value) => value.id === id)!;
  const chat = async (title: string, overrides?: Parameters<typeof fixture.sdk.sessions.createFolder>[2]) => (await fixture.sdk.sessions.createFolder(folderId, title, overrides)).id!;
  const root = (sessionId: string, name: string) => session(sessionId).repositories!.find((binding) => binding.name === name)!.root.root;
  /** Pushes a member's branch and opens its pull request outside Moguri, as an agent's own `gh pr create` does. */
  const openOutside = (sessionId: string, name: string, number: number) => {
    const path = root(sessionId, name), branch = git(path, "branch", "--show-current"); git(path, "push", "-q", "origin", branch);
    pulls.get(name)!.push({ number, title: "Generated outside", body: "", state: "open", draft: true, merged: false, head: branch, base: "main" });
  };
  return { ...fixture, openOutside, projects, folderId, session, chat, root, pulls, writes, bare, headSha, fail: (name: string, on = true) => { if (on) failing.add(name); else failing.delete(name); },
    commit: async (sessionId: string, name: string, file: string) => {
      const path = root(sessionId, name); await writeFile(join(path, file), `Generated ${file}\n`);
      git(path, "add", "--", file); git(path, "commit", "-q", "-m", `Generated ${file}`);
      return git(path, "rev-parse", "HEAD");
    } };
}
