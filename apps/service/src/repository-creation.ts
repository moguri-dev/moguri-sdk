import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, MoguriError, type CreatedRepository, type RepositoryCreation } from "../../../packages/protocol/src/index.ts";
import { repositoryIdentity } from "./project-identity.ts";
import { runProgram } from "./program.ts";

export interface RepositoryCreationOptions { runProgram?: typeof runProgram; timeoutMs?: number }
type Request = Pick<RepositoryCreation, "owner" | "name" | "visibility" | "description">;
/** `created` is false when GitHub answered that nothing was created; null when no answer says either way. */
export class RepositoryCreateFailure extends MoguriError {
  constructor(readonly created: false | null, message: string) { super("repository_creation_failed", message, 409); }
}
const text = (value: unknown) => typeof value === "string" ? value : "";

/**
 * D114. The only code that creates a GitHub repository for a chat. It runs after the user approved the exact owner, name and visibility,
 * sends one create request and never repeats it, and never deletes or changes a repository.
 */
export class RepositoryCreator {
  constructor(private readonly options: RepositoryCreationOptions = {}) {}
  private run(executable: "gh" | "git", args: string[], cwd: string, signal: AbortSignal, label: string): Promise<string> {
    return (this.options.runProgram ?? runProgram)(executable, args, { cwd, signal, label, timeoutMs: this.options.timeoutMs ?? 120_000, maxBytes: 512 * 1024,
      env: executable === "gh" ? { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" } : { GIT_TERMINAL_PROMPT: "0" } });
  }
  private async api(cwd: string, method: "GET" | "POST", path: string, signal: AbortSignal, fields: Record<string, string | boolean> = {}): Promise<{ status: number; data: Record<string, unknown> }> {
    const args = ["api", "--hostname", "github.com", "--include", "--method", method, path, "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2022-11-28"];
    for (const [key, value] of Object.entries(fields)) args.push(typeof value === "string" ? "--raw-field" : "--field", `${key}=${value}`);
    let output: string;
    try { output = await this.run("gh", args, cwd, signal, "GitHub repository request"); }
    catch (error) {
      // gh prints the response and exits non-zero for an HTTP error status; anything else is no answer at all.
      const status = error instanceof MoguriError && error.code === "program_failed" ? Number(error.message.match(/\bHTTP[\s:]+(\d{3})\b/i)?.[1]) : 0;
      if (status >= 400 && status <= 599) return { status, data: {} };
      throw error;
    }
    const normalized = output.replaceAll("\r\n", "\n"), split = normalized.indexOf("\n\n"), status = Number(normalized.match(/^HTTP\/\S+\s+(\d{3})/)?.[1]);
    if (!status || split < 0) throw new MoguriError("github_response", "GitHub CLI did not return an HTTP status. Nothing was inferred.", 502);
    let data: unknown = {};
    try { if (normalized.slice(split + 2).trim()) data = JSON.parse(normalized.slice(split + 2)); }
    catch { throw new MoguriError("github_response", "GitHub returned content that is not JSON. Nothing was inferred.", 502); }
    return { status, data: isRecord(data) ? data : {} };
  }
  private async repository(cwd: string, data: Record<string, unknown>, request: Request, signal: AbortSignal): Promise<CreatedRepository> {
    const fullName = text(data.full_name), url = text(data.html_url), https = text(data.clone_url), ssh = text(data.ssh_url);
    if (fullName.toLowerCase() !== `${request.owner}/${request.name}`.toLowerCase() || typeof data.private !== "boolean" || !url || !https) {
      throw new MoguriError("github_response", "GitHub answered with a different repository than the one requested.", 502);
    }
    let protocol = "https";
    try { protocol = (await this.run("gh", ["config", "get", "git_protocol", "--host", "github.com"], cwd, signal, "GitHub CLI protocol setting")).trim(); }
    catch (error) { console.error("GitHub CLI protocol setting is unavailable; the new repository's origin uses HTTPS:", error instanceof MoguriError ? error.code : "gh_config"); }
    return { fullName, url, remoteUrl: protocol === "ssh" && ssh ? ssh : https, private: data.private };
  }
  /** Sends the one create request. A failure says whether GitHub refused it (nothing exists) or never answered (it may exist). */
  async create(cwd: string, request: Request, signal: AbortSignal): Promise<CreatedRepository> {
    let account: { status: number; data: Record<string, unknown> };
    try { account = await this.api(cwd, "GET", "user", signal); }
    catch (error) { throw new RepositoryCreateFailure(false, `GitHub CLI could not read the signed-in account, so nothing was created: ${error instanceof Error ? error.message : "unknown error"}`); }
    const login = text(account.data.login);
    if (account.status !== 200 || !login) throw new RepositoryCreateFailure(false, `GitHub CLI is not signed in to github.com (HTTP ${account.status}), so nothing was created. Run gh auth login and ask again.`);
    const personal = login.toLowerCase() === request.owner.toLowerCase();
    let response: { status: number; data: Record<string, unknown> };
    try {
      response = await this.api(cwd, "POST", personal ? "user/repos" : `orgs/${request.owner}/repos`, signal,
        { name: request.name, private: request.visibility === "private", ...(request.description ? { description: request.description } : {}) });
    } catch (error) {
      throw new RepositoryCreateFailure(null, `GitHub did not answer the request to create ${request.owner}/${request.name}: ${error instanceof Error ? error.message : "unknown error"}`);
    }
    if (response.status >= 500) throw new RepositoryCreateFailure(null, `GitHub answered HTTP ${response.status} to the request to create ${request.owner}/${request.name}.`);
    if (response.status !== 201) {
      throw new RepositoryCreateFailure(false, `GitHub refused to create ${request.owner}/${request.name} (HTTP ${response.status}). ${response.status === 422 ? "A repository with this name probably exists already, or the name is not allowed." :
        response.status === 404 && !personal ? `${request.owner} is not an organization ${login} can see. A personal repository can only be created for ${login}.` :
        response.status === 403 ? `${login} may not create repositories for ${request.owner}, or the GitHub CLI token lacks the repo scope.` : "Nothing was created."}`);
    }
    let created: CreatedRepository;
    try { created = await this.repository(cwd, response.data, request, signal); }
    catch (error) { throw new RepositoryCreateFailure(null, `GitHub created a repository but its answer could not be read: ${error instanceof Error ? error.message : "unknown error"}`); }
    return created;
  }
  /** Reads `owner/name` after a request with no confirmed result. Only a repository created at or after the request counts as ours. */
  async find(cwd: string, request: Request, requestedAt: string, signal: AbortSignal): Promise<CreatedRepository | "absent" | "older"> {
    const response = await this.api(cwd, "GET", `repos/${request.owner}/${request.name}`, signal);
    if (response.status === 404) return "absent";
    if (response.status !== 200) throw new MoguriError(`github_http_${response.status}`, `GitHub answered HTTP ${response.status} when reading ${request.owner}/${request.name}.`, 502);
    const createdAt = Date.parse(text(response.data.created_at));
    // GitHub's clock and this machine's may differ slightly.
    if (!Number.isFinite(createdAt) || createdAt < Date.parse(requestedAt) - 120_000) return "older";
    return this.repository(cwd, response.data, request, signal);
  }
  /** Makes `path` a Git repository whose origin is the new repository. It never commits, pushes or replaces an existing origin. */
  async prepare(path: string, remoteUrl: string, signal: AbortSignal): Promise<void> {
    await mkdir(path, { recursive: true });
    if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw new MoguriError("repository_folder", `${path} is not a plain directory. Nothing was changed in it.`, 409);
    if (!await lstat(join(path, ".git")).catch(() => null)) await this.run("git", ["init", "--quiet"], path, signal, "Git repository setup");
    const origin = repositoryIdentity(path).origin;
    if (origin) {
      if (origin !== remoteUrl.replace(/\.git$/, "").toLowerCase()) throw new MoguriError("repository_folder", `${path} already has a different origin remote. It was not changed.`, 409);
      return;
    }
    await this.run("git", ["remote", "add", "origin", remoteUrl], path, signal, "Git origin setup");
  }
}
