import { execFileSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { MoguriError, type GitPushMethod } from "../../../packages/protocol/src/index.ts";
import { runProgram } from "./program.ts";
import { gitUpstreamRemote } from "./project-git.ts";
import { hostVariables } from "../../../packages/client/src/host-environment.ts";

interface RemoteAddress { scheme: "ssh" | "https"; host: string; path: string }
/** One configured push destination: the text in the repository's configuration, what Git resolves it to, and whether it is an explicit `pushurl`. */
export interface PushRemote { raw: string; resolved: string; explicit: boolean }
const PUBLIC_HOSTS = ["github.com", "gitlab.com", "bitbucket.org"];
/** Hosts that offer SSH on another name; their HTTPS address is the plain one. */
const SSH_HOSTS: Record<string, string> = { "ssh.github.com": "github.com", "altssh.gitlab.com": "gitlab.com", "altssh.bitbucket.org": "bitbucket.org" };
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const GH_HELPER = "!gh auth git-credential";

/** The network address of a remote, or null for local paths, loopback servers and custom helpers, which no push method changes. */
export function remoteAddress(url: string): RemoteAddress | null {
  const scheme = url.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if (scheme) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    const host = parsed.hostname, path = parsed.pathname.replace(/^\/+/, "");
    if (!host || !path || LOOPBACK.has(host)) return null;
    return ["ssh", "git+ssh", "ssh+git"].includes(scheme) ? { scheme: "ssh", host, path } : scheme === "https" || scheme === "http" ? { scheme: "https", host, path } : null;
  }
  if (/^[./~]/.test(url)) return null;
  const match = url.match(/^(?:[^@\s/:]+@)?(\[[^\]]+\]|[^:/\s]+):(?!:)(.+)$/);
  return match && !LOOPBACK.has(match[1]!) ? { scheme: "ssh", host: match[1]!, path: match[2]!.replace(/^\/+/, "") } : null;
}
/** Where a push to `url` goes with this method. A remote already in the method's form, or with no network address, keeps its exact URL. */
export function pushUrl(url: string, method: GitPushMethod): string {
  const address = remoteAddress(url);
  if (!address || address.scheme === (method === "ssh" ? "ssh" : "https")) return url;
  return method === "ssh" ? `git@${address.host}:${address.path}` : `https://${SSH_HOSTS[address.host] ?? address.host}/${address.path}`;
}
const credentials = (hosts: Iterable<string>): Array<[string, string]> => [...new Set(hosts)].flatMap((host): Array<[string, string]> =>
  // The empty entry drops every other credential helper for this host, so a missing gh login fails instead of using another account.
  [[`credential.https://${host}.helper`, ""], [`credential.https://${host}.helper`, GH_HELPER]]);
function environment(entries: Array<[string, string]>): Record<string, string> {
  return Object.fromEntries([["GIT_CONFIG_COUNT", String(entries.length)],
    ...entries.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])]);
}
/** Git settings for one command that names the exact push URL: no other rewrite rule may move it to another method. */
export function exactPushEnvironment(url: string, method: GitPushMethod): Record<string, string> {
  const address = remoteAddress(url);
  if (!address) return {};
  return environment([[`url.${url}.insteadOf`, url], [`url.${url}.pushInsteadOf`, url], ...(method === "gh" ? credentials([address.host]) : [])]);
}
/**
 * Git settings that make an agent's plain push use the method, without editing the repository's configuration. Each configured remote gets
 * an entry for its whole URL, which Git prefers over any shorter rule of the user; public hosts are covered too, for remotes added later.
 */
export function pushConfiguration(method: GitPushMethod, remotes: ReadonlyArray<PushRemote & { method: GitPushMethod }>): Array<[string, string]> {
  const entries: Array<[string, string]> = [], hosts = method === "gh" ? ["github.com"] : [];
  for (const { raw, resolved, explicit, method } of remotes) {
    // Git ignores pushInsteadOf for a remote with its own pushurl, so only there the general rule is used for that exact address.
    if (!remoteAddress(resolved)) continue;
    const target = pushUrl(resolved, method);
    if (method === "gh") hosts.push(remoteAddress(target)!.host);
    entries.push([`url.${target}.${explicit ? "insteadOf" : "pushInsteadOf"}`, raw]);
  }
  for (const host of PUBLIC_HOSTS) {
    const base = method === "ssh" ? `git@${host}:` : `https://${host}/`;
    for (const form of [`https://${host}/`, `git@${host}:`, `ssh://git@${host}/`]) entries.push([`url.${base}.pushInsteadOf`, form]);
  }
  return [...entries, ...credentials(hosts)];
}
function readRemotes(root: string): PushRemote[] {
  const git = (args: string[], okCodes: number[] = []) => {
    try {
      return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: root, encoding: "utf8", timeout: 5000, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
        env: { ...hostVariables(), PATH: process.env.PATH, HOME: process.env.HOME, GIT_OPTIONAL_LOCKS: "0" } });
    } catch (error) {
      if (error instanceof Error && "status" in error && typeof error.status === "number" && okCodes.includes(error.status)) return "";
      throw error;
    }
  };
  const configured = new Map<string, { url: string[]; pushurl: string[] }>();
  // Exit 1 is "no such key" and 128 "not a repository": neither has a remote to cover.
  for (const entry of git(["config", "--null", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"], [1, 128]).split("\0")) {
    const separator = entry.indexOf("\n"), key = entry.slice(0, separator).match(/^remote\.(.+)\.(url|pushurl)$/);
    if (separator < 0 || !key) continue;
    const remote = configured.get(key[1]!) ?? { url: [], pushurl: [] };
    remote[key[2] as "url" | "pushurl"].push(entry.slice(separator + 1)); configured.set(key[1]!, remote);
  }
  if (!configured.size) return [];
  const resolved = new Map<string, string[]>();
  for (const line of git(["remote", "-v"], [128]).split("\n")) {
    const match = line.match(/^([^\t]+)\t(.+) \(push\)$/);
    if (match) resolved.set(match[1]!, [...resolved.get(match[1]!) ?? [], match[2]!]);
  }
  return [...configured].flatMap(([name, { url, pushurl }]) => {
    const raw = pushurl.length ? pushurl : url, actual = resolved.get(name) ?? [];
    return raw.map((value, index) => ({ raw: value, resolved: actual.length === raw.length ? actual[index]! : value, explicit: pushurl.length > 0 }));
  });
}
/**
 * What an agent's shell gets so its pushes follow the user's method: the repositories it works in, each with its own method, and one method for
 * everything else. SSH needs the user's agent socket; nothing else is added.
 */
export function agentPushEnvironment(method: GitPushMethod, repositories: ReadonlyArray<{ root: string; method: GitPushMethod }>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const remotes = repositories.flatMap((repository) => {
    try { return readRemotes(repository.root).map((remote) => ({ ...remote, method: repository.method })); }
    catch (error) {
      console.error("Git remotes could not be read for the push method; public hosts still use it:", error instanceof Error && "code" in error ? String(error.code) : "git_remotes");
      return [];
    }
  });
  return { ...environment(pushConfiguration(method, remotes)), ...([method, ...repositories.map((repository) => repository.method)].includes("ssh") && source.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: source.SSH_AUTH_SOCK } : {}) };
}

/** Whether the remote Moguri pushes to uses HTTPS today. Throws when the folder or its Git configuration can't be read. */
export async function pushesOverHttps(root: string): Promise<boolean> {
  const signal = AbortSignal.timeout(10_000);
  if (!(await stat(root)).isDirectory()) throw new MoguriError("project_path", "The project folder is missing.", 404);
  const read = (args: string[], okCodes?: number[]) => runProgram("git", args, { cwd: root, signal, label: "Read the push remote", timeoutMs: 5000, ...(okCodes ? { okCodes } : {}) });
  if ((await read(["rev-parse", "--is-inside-work-tree"], [128])).trim() !== "true") return false;
  const remote = await gitUpstreamRemote(root, signal);
  if (!remote) return false;
  const urls = await read(["remote", "get-url", "--push", "--all", remote]);
  return urls.trim().split("\n").some((url) => remoteAddress(url)?.scheme === "https");
}

/** The one thing agents are told about pushing: Moguri already applies the user's method, and no agent may work around it. */
export const PUSH_RULE = "Push with plain git push; Moguri applies the user's push method. If it fails, report what is missing and never change the remote, its URL or the method.";

const METHOD_NAMES: Record<GitPushMethod, string> = { ssh: "Git over SSH", https: "Git over HTTPS", gh: "the gh CLI" };
/** What is missing for this push method, from Git's own error text; null when the failure has another cause. No other method is ever tried. */
export function pushProblem(text: string, method: GitPushMethod, url?: string): string | null {
  const host = (url ? remoteAddress(url)?.host : undefined) ?? text.match(/(?:git@|https:\/\/)([A-Za-z0-9.-]+)/)?.[1] ?? "the Git host";
  const missing = method === "ssh" ?
    /Permission denied \([^)]*publickey/i.test(text) ? `${host} accepted none of your SSH keys. Add your public key to your account there, or load the key with ssh-add.` :
    /Host key verification failed|No .* host key is known/i.test(text) ? `${host} is not in your known hosts yet. Run "ssh -T git@${host}" once in a terminal and check its fingerprint.` :
    /cannot run ssh|ssh: (?:command )?not found/i.test(text) ? "The ssh program is not installed." :
    /Could not resolve hostname/i.test(text) ? `The SSH address of ${host} could not be found.` :
    /ERROR: Repository not found/i.test(text) ? `The account behind your SSH key has no access to this repository on ${host}.` :
    /ssh: connect to host|Connection (?:refused|timed out|closed by)/i.test(text) ? `${host} did not answer over SSH.` : null :
    method === "gh" && /gh: (?:command )?not found/i.test(text) ? "The gh CLI is not installed." :
    /could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Invalid username or/i.test(text) ?
      method === "gh" ? `gh is not signed in to ${host}. Run "gh auth login" in a terminal.` : `Git has no working HTTPS login for ${host}. Sign in with your Git credential helper, then try again.` :
    /Could not resolve host/i.test(text) ? `The HTTPS address of ${host} could not be found.` : null;
  return missing && `${missing} Moguri pushes with ${METHOD_NAMES[method]} here and did not try another way. You can change this under Git pushes in Settings or in the project's settings.`;
}
