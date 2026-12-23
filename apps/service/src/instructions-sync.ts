import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_INSTRUCTIONS_PATH, GLOBAL_PROFILE_ID, MAX_INSTRUCTIONS_BYTES, MoguriError, type InstructionsSource, type InstructionsStatus, type InstructionsSyncRecord,
} from "../../../packages/protocol/src/index.ts";
import { globalFile, readGlobalFile, textDigest, writeGlobalFile } from "./global-folder.ts";
import { runProgram } from "./program.ts";
import { repositoryUrl } from "./project-clone.ts";
import type { EventStore } from "./store.ts";
import { makePrivateTemporary } from "../../../packages/client/src/private-files.ts";
import { NO_HOOKS, NO_PROMPT } from "./git-isolation.ts";

const CHECK_INTERVAL_MS = 30 * 60_000;
const sameSource = (a: InstructionsSource | null | undefined, b: InstructionsSource | null | undefined) =>
  a?.repository === b?.repository && a?.ref === b?.ref && a?.path === b?.path;

/** D102. Keeps `~/.moguri/AGENTS.md` equal to one file of a Git repository; the copy stays in use while the repository is unreachable. */
export class InstructionsSync {
  readonly path: string | null;
  private source: InstructionsSource | null = null;
  private last: InstructionsSyncRecord | null;
  private checkedAt: string | null = null;
  private failure: string | null = null;
  private active?: { abort: AbortController; done: Promise<void> };
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(private readonly global: EventStore, home: string | undefined, private readonly changed: () => void) {
    this.path = home ? globalFile(home, DEFAULT_INSTRUCTIONS_PATH) : null;
    const event = global.eventsOfTypes(["application.instructions_synced"]).at(-1);
    this.last = event?.event_type === "application.instructions_synced" ? event.payload : null;
  }
  validate(source: InstructionsSource): InstructionsSource {
    if (!this.path) throw new MoguriError("instructions_isolated", "This Moguri uses its own state folder, so it doesn't manage ~/.moguri. Set the instructions repository in the installed app.", 409);
    return { ...source, repository: repositoryUrl(source.repository) };
  }
  /** Follows this source from now on. The first check runs in the background. */
  follow(source: InstructionsSource | null): void {
    if (this.closed || sameSource(this.source, source)) return;
    this.source = source; this.checkedAt = null; this.failure = null;
    this.active?.abort.abort(); this.active = undefined;
    clearInterval(this.timer);
    if (!source || !this.path) return;
    const check = () => void this.sync().catch((error: unknown) => console.error("Instructions sync failed; the local copy is still in use:", error instanceof Error ? error.message : "unknown error"));
    this.timer = setInterval(check, CHECK_INTERVAL_MS); this.timer.unref();
    check();
  }
  async status(): Promise<InstructionsStatus> {
    const local = this.path ? await readGlobalFile(this.path, MAX_INSTRUCTIONS_BYTES).catch(() => null) : null;
    const last = sameSource(this.last?.source, this.source) ? this.last : null;
    return { source: this.source, path: this.path, lastSync: last, checkedAt: this.checkedAt, diagnostic: this.failure,
      state: !this.source ? "off" : this.active ? "syncing" : this.failure ? local === null ? "missing" : "offline" : "current",
      edited: Boolean(last && local !== null && textDigest(local) !== last.digest) };
  }
  /** Checks the repository now. A check that is already running is shared. Rejects when the repository or file can't be read. */
  sync(): Promise<void> {
    const source = this.source, path = this.path;
    if (this.closed) return Promise.reject(new MoguriError("shutting_down", "Moguri is closing. The local instructions copy was not changed.", 503));
    if (!source || !path) return Promise.reject(new MoguriError("instructions_source", "Choose an instructions repository first.", 409));
    if (this.active) return this.active.done;
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, AbortSignal.timeout(90_000)]);
    const done = (async () => {
      try { await this.check(source, path, signal); if (!abort.signal.aborted) this.failure = null; }
      catch (error) {
        if (abort.signal.aborted) throw new MoguriError("instructions_cancelled", "The instructions check was cancelled. The local copy was kept.", 409);
        this.failure = error instanceof Error ? error.message.slice(0, 2000) : "The instructions repository could not be read.";
        throw error instanceof MoguriError ? error : new MoguriError("instructions_sync", this.failure, 502);
      } finally {
        if (this.active?.abort === abort) { this.active = undefined; this.checkedAt = new Date().toISOString(); this.changed(); }
      }
    })();
    this.active = { abort, done };
    return done;
  }
  private async check(source: InstructionsSource, path: string, signal: AbortSignal): Promise<void> {
    const directory = await makePrivateTemporary(join(tmpdir(), "moguri-instructions-"));
    // The user's own Git configuration supplies credentials; nothing may prompt, and only network transports are allowed.
    const git = (...args: string[]) => runProgram("git", ["--no-pager", "--literal-pathspecs", "-c", NO_HOOKS, "-c", "protocol.ext.allow=never", "-c", "protocol.file.allow=never", ...args], {
      cwd: directory, signal, label: "Instructions repository", timeoutMs: 60_000, maxBytes: 512 * 1024,
      env: { ...NO_PROMPT, GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oConnectTimeout=20",
        ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}) },
    });
    try {
      const local = await readGlobalFile(path, MAX_INSTRUCTIONS_BYTES * 16), digest = local === null ? null : textDigest(local);
      const previous = sameSource(this.last?.source, source) ? this.last : null, name = source.path ?? DEFAULT_INSTRUCTIONS_PATH;
      const refs = new Map((await git("ls-remote", "--", source.repository, ...(source.ref ? [source.ref, `${source.ref}^{}`] : ["HEAD"]))).split("\n").filter(Boolean)
        .map((line) => { const [commit, ref] = line.split("\t"); return [ref!, commit!] as const; }));
      const ref = source.ref ? [`refs/heads/${source.ref}`, `refs/tags/${source.ref}`, source.ref].find((candidate) => refs.has(candidate)) : "HEAD";
      const commit = ref ? refs.get(`${ref}^{}`) ?? refs.get(ref) : undefined;
      if (!ref || !commit) throw new MoguriError("instructions_ref", `${source.repository} has no ${source.ref ? `branch or tag ${source.ref}` : "default branch"}. The local copy was kept.`, 404);
      if (previous?.commit === commit && previous.digest === digest) return;
      await git("init", "-q", "--bare", "--template=");
      await git("remote", "add", "origin", source.repository);
      await git("fetch", "-q", "--depth=1", "--no-tags", "--filter=blob:none", "origin", ref);
      const head = (await git("rev-parse", "--verify", "FETCH_HEAD^{commit}")).trim();
      const entry = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(await git("ls-tree", "-z", head, "--", name));
      if (!entry) throw new MoguriError("instructions_file", `${name} is not a regular file in ${source.repository}. The local copy was kept.`, 404);
      if (Number(await git("cat-file", "-s", entry[2]!)) > MAX_INSTRUCTIONS_BYTES) throw new MoguriError("instructions_size", `${name} is larger than ${MAX_INSTRUCTIONS_BYTES / 1024} KiB, the most Moguri adds to a model's context. The local copy was kept.`, 413);
      const text = await git("cat-file", "blob", entry[2]!);
      if (!text.trim() || /[\0\ufffd]/.test(text)) throw new MoguriError("instructions_text", `${name} is empty or not UTF-8 text. The local copy was kept.`, 422);
      signal.throwIfAborted();
      const next: InstructionsSyncRecord = { source, commit: head, digest: textDigest(text), syncedAt: new Date().toISOString() };
      if (digest !== next.digest) {
        // Text the repository never supplied is the user's own, so it is kept beside the new version.
        if (local?.trim() && digest !== this.last?.digest) await writeGlobalFile(path.replace(/\.md$/, `.backup-${next.syncedAt.replace(/\D/g, "")}.md`), local);
        signal.throwIfAborted();
        await writeGlobalFile(path, text);
      }
      if (previous?.commit !== next.commit || previous.digest !== next.digest) this.global.commit([{ event_type: "application.instructions_synced", profile_id: GLOBAL_PROFILE_ID, payload: next }]);
      this.last = next;
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
  async close(): Promise<void> {
    this.closed = true; clearInterval(this.timer);
    this.active?.abort.abort();
    await this.active?.done.catch(() => undefined);
  }
}
