import { execFile } from "node:child_process";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import {
  defaultProjectSettings, EXTERNAL_CHAT_LIMITS, EXTERNAL_HOOK_EVENTS, EXTERNAL_HOOK_PATH, EXTERNAL_LIMITS, MOGURI_HARNESS_HEADER, MoguriError, defaultClaudeAgentSettings, externalActionContext, externalAnswerProblem, externalApprovalWaitSeconds, externalFollowed, externalHookPort, externalSessionActions,
  externalProjectMatch, externalSessionsEnabled, insideHostPath, isRecord, listedSessionState, parseClaudeAgents, readExternalQuestions,
  type CommandResult, type EventInput, type ExternalAction, type ExternalActivity, type ExternalApproval, type ExternalApprovalExpiry, type ExternalActivityKind, type ExternalChat, type ExternalHookEvent, type ExternalObservation, type ExternalSession, type ExternalSessionEvent,
  type ExternalSessionCommand, type ExternalSessionQuery, type ExternalSessionResponse, type ExternalSessionState, type ExternalStatus, type ExternalTranscriptEntry,
  type ExternalWatchReport, type ListedClaudeSession, type Snapshot, type StoredEvent,
} from "../../../packages/protocol/src/index.ts";
import { claudeCliEnvironment, claudeProjectSlugs, resolveClaudeExecutable, type ClaudeAgentOptions } from "./claude-agent.ts";
import { claudeInstallUpdating, holdClaudeInstall } from "./claude-update.ts";
import { foldTranscript, readTranscriptPage } from "./external-chat.ts";
import {
  claudeSettingsLocation, ensureHookToken, hookBlockDigest, hookPreview, hookUrl, managedHookRefusal, planHookInstall, planHookRemoval, readClaudeSettings, readHookBackup,
  readHookToken, removeHookBackup, removeHookToken, writeClaudeSettings, writeHookBackup, type HookPlan, type SettingsFile,
  WAKE_ROUTE, wakeHeaderPath, writeWakeHeader,
} from "./external-hooks.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";
import { digest } from "./store.ts";
import { readWorkspace } from "./workspace-reads.ts";

/**
 * D127. Claude Code sessions Moguri did not start: a watcher on `claude agents --json`, and a loopback listener for the `http` hooks
 * the user agreed to install. Moguri observes these sessions and never owns their processes, tools or history.
 */
export interface ExternalSessionsHost { snapshot(): Snapshot; events(): StoredEvent[]; commit(events: EventInput[]): void }
export interface ExternalSessionsOptions {
  /** The home folder that holds `.claude`. Tests pass a temporary one; the real one is never written by a test. */
  home?: string;
  configDir?: string;
  /** The folder of Claude Code's file-based managed policy; null skips the check. */
  managedSettingsDir?: string | null;
  claude?: ClaudeAgentOptions;
  /** Milliseconds between listings: `fast` while a client is connected, `slow` otherwise and after three failures in a row. */
  pollMs?: { fast?: number; slow?: number };
  listTimeoutMs?: number;
  /** Connected clients of this profile; absent counts as one. */
  clients?: () => number;
  /** Whether a paired phone of this profile gets notifications; absent means no. */
  phones?: () => boolean;
  now?: () => number;
  /** How long a permission request waits for an answer, in place of the setting. Tests use it to wait less than the setting allows. */
  approvalWaitMs?: number;
  /** How long one call of a waiting hook is held before it is told to ask again. */
  wakeHoldMs?: number;
  /** How long `claude --resume --bg` or `claude stop` may take before its outcome is recorded as unconfirmed. */
  actionTimeoutMs?: number;
}
/** One idle session's waiting hook call: 200 with a text wakes the session, 202 asks it to call again, 204 ends it. */
interface WaitingHook { answer(status: 200 | 202 | 204, text?: string): Promise<void> }
interface PendingApproval { input: unknown; settle(reply: HookReply): void; open(): boolean }
/** Claude Code's tool that asks the user. Its permission request is the question itself. */
const QUESTION_TOOL = "AskUserQuestion";
const ACTION_TIMEOUT_MS = 60_000, CONTEXT_CHARS = 9_000, WAKE_HOLD_MS = 240_000;
/** How long after a `202` the hook may take to call again before the session no longer counts as one that wakes. */
const WAKE_RETURN_MS = 30_000;
const EXPIRY_REASONS: Record<ExternalApprovalExpiry, string> = { timeout: "nobody answered in time", closed: "Claude Code stopped waiting for it", restart: "Moguri restarted", disabled: "external sessions were turned off" };
const POLL_FAST_MS = 5_000, POLL_SLOW_MS = 60_000, LIST_TIMEOUT_MS = 3_000, FAILURES_BEFORE_SLOW = 3, HOOKED_ONLY_TTL_MS = 24 * 60 * 60_000;
const SECRET = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abprs]|AKIA|AIza)[A-Za-z0-9_-]{12,}|\b[A-Za-z0-9+_-]{40,}={0,2}|((?:token|secret|password|passwd|api[_-]?key|authorization)["'\s:=]{1,4}(?:(?:bearer|basic)\s+)?|\b(?:bearer|basic)\s+)[^\s"']{6,}/gi;
const masked = (value: string): string => value.replace(SECRET, (_match, label?: string) => `${label ?? ""}[redacted]`);
/** One short line of untrusted text: control characters out, likely secrets masked, at most 240 characters. */
export function externalPreview(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return line ? Array.from(masked(line)).slice(0, EXTERNAL_LIMITS.preview).join("") : null;
}
const PREVIEW_KEYS = ["command", "file_path", "path", "url", "pattern", "query", "prompt", "description"];
/** The one argument that says what a tool call does. The full input is never stored. */
export function toolPreview(input: unknown): string | null {
  if (!isRecord(input)) return null;
  for (const key of PREVIEW_KEYS) { const preview = externalPreview(input[key]); if (preview) return preview; }
  return externalPreview(Object.values(input).find((value) => typeof value === "string"));
}
export const loopbackPeer = (address: string | undefined): boolean => address === "127.0.0.1" || address === "::ffff:127.0.0.1" || address === "::1";
function tokenMatches(value: string | undefined, expected: string): boolean {
  if (!value) return false;
  const a = Buffer.from(value), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
const text = (value: unknown, limit: number): string | null => typeof value === "string" && value.length > 0 && value.length <= limit ? value : null;
const observed = (session: ExternalSession): ExternalObservation => {
  const { notes: _notes, adoptedSessionId: _adopted, follow: _follow, revision: _revision, summary: _summary, lastActivityAt: _activity, firstSeenAt: _first, ...rest } = session;
  return rest;
};
const sameObservation = (a: ExternalObservation, b: ExternalObservation): boolean => isDeepStrictEqual({ ...a, lastSeenAt: "" }, { ...b, lastSeenAt: "" });
type HookReply = Record<string, unknown> | null;
const unreadableTranscript = () => new MoguriError("external_transcript", "This Claude Code version writes a transcript Moguri cannot read. The activity summaries are still shown.", 409);

export class ExternalSessions {
  private started = false;
  private releaseInstall = () => {};
  private closed = false;
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private following: Promise<void> | null = null;
  private syncing: Promise<void> = Promise.resolve();
  private failures = 0;
  private executable: string | null = null;
  private server: Server | null = null;
  private token: string | null = null;
  private listener: ExternalStatus["listener"];
  private readonly own = new Set<string>();
  private readonly pending = new Map<string, PendingApproval>();
  private readonly waiting = new Map<string, WaitingHook>();
  /** When a waiting hook was last asked to call again. It is back within seconds, so the session still counts as one that wakes. */
  private readonly returning = new Map<string, number>();
  private readonly acting = new Set<string>();
  private readonly recorded: number[] = [];
  private readonly dropped = { own: 0, unknownEvent: 0, rateLimited: 0, refused: 0 };
  constructor(private readonly host: ExternalSessionsHost, private readonly stateDir: string, private readonly options: ExternalSessionsOptions = {}) {
    this.listener = { state: "off", port: externalHookPort({}), diagnostic: null };
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  private iso(): string { return new Date(this.now()).toISOString(); }
  private settings() { return this.host.snapshot().settings.values; }
  private enabled(): boolean { return !this.closed && externalSessionsEnabled(this.settings()); }
  private state() { return this.host.snapshot().external ?? { sessions: [], approvals: [], actions: [], hooks: null, watch: null }; }
  private environment(): NodeJS.ProcessEnv { return this.options.claude?.environment ?? process.env; }
  private location() { return claudeSettingsLocation(this.environment(), this.options); }
  private commit(events: ExternalSessionEvent[]): void {
    if (!events.length || this.closed) return;
    const profile_id = this.host.snapshot().profileId;
    this.host.commit(events.map((event) => ({ ...event, profile_id }) as EventInput));
  }
  private find(id: string): ExternalSession {
    const session = this.state().sessions.find((entry) => entry.id === id);
    if (!session) throw new MoguriError("external_session_missing", "That external session is no longer listed.", 404);
    return session;
  }

  /** Closes what a restart left open, then starts the watcher and the listener when the user turned them on. */
  start(): void {
    if (this.started) return;
    this.started = true;
    // An update moves Claude Code: the path found before it would keep listing with the old version.
    this.releaseInstall = holdClaudeInstall({ executable: () => this.enabled() ? this.executable : null, running: () => 0, refresh: () => { this.executable = null; return this.poll(); } });
    for (const event of this.host.events()) this.bound(event);
    this.commit(this.restartEvents());
    void this.sync();
  }
  /** Cards and actions from before a restart can never be answered or confirmed: their connections and processes are gone. */
  private restartEvents(): ExternalSessionEvent[] {
    const at = this.iso();
    const diagnostic = "Moguri restarted before it saw how this ended. It was not sent again.";
    return [...this.state().sessions.filter((session) => session.source.wakes)
      .map((session) => ({ event_type: "external.session_observed" as const, payload: { session: { ...observed(session), source: this.source(session.source, session.nativeId) } } })),
    ...this.state().approvals.filter((approval) => approval.status === "waiting")
      .map((approval) => ({ event_type: "external.approval_expired" as const, payload: { requestId: approval.id, reason: "restart" as const, at } })),
    ...this.state().actions.filter((action) => action.status === "started").reverse()
      .map((action) => ({ event_type: action.kind === "prompt" ? "external.prompt_sent" as const : "external.stop_sent" as const, payload: { action: { ...action, status: "unconfirmed" as const, diagnostic, endedAt: at } } }))];
  }
  /** Called with every committed batch: a new Moguri-owned Claude session to skip, or a settings change to follow. */
  observe(events: readonly StoredEvent[]): void {
    let changed = false;
    for (const event of events) {
      this.bound(event);
      if (event.event_type === "settings.updated" || event.event_type === "external.hooks_recorded") changed = true;
    }
    if (changed && this.started) void this.sync();
  }
  private bound(event: StoredEvent): void {
    if (event.event_type === "agent.session_bound" && event.payload.binding.harness === "claude-agent") this.own.add(event.payload.binding.nativeSessionId);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.releaseInstall();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.stopListening();
    await this.polling?.catch(() => undefined);
  }

  /** Brings the watcher and the listener in line with the setting and the install record. Runs one at a time. */
  sync(): Promise<void> {
    this.syncing = this.syncing.then(() => this.apply()).catch((error: unknown) => {
      console.error("External sessions could not follow their settings:", error instanceof Error ? error.message : "unknown error");
    });
    return this.syncing;
  }
  private async apply(): Promise<void> {
    if (!this.enabled()) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null; this.failures = 0;
      await Promise.all([...this.waiting.values()].map((hook) => hook.answer(204)));
      await this.stopListening();
      this.disabled();
      await this.removeWhenOff();
      return;
    }
    await this.listen();
    if (!this.timer && !this.polling) this.schedule(0);
  }
  /** What turning the feature off ends beyond the watcher and the listener. */
  private disabled(): void { for (const id of [...this.pending.keys()]) this.expire(id, "disabled"); }

  private interval(): number {
    const fast = this.options.pollMs?.fast ?? POLL_FAST_MS, slow = this.options.pollMs?.slow ?? POLL_SLOW_MS;
    return this.failures >= FAILURES_BEFORE_SLOW || (this.options.clients?.() ?? 1) === 0 ? slow : fast;
  }
  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.enabled()) return;
    this.timer = setTimeout(() => { this.timer = null; void (this.polling ?? this.poll()).finally(() => this.schedule(this.interval())); }, delay);
    this.timer.unref();
  }
  /**
   * One listing that starts after this call. Never runs while the feature is off, and never twice at once: calls made during a
   * listing share the next one, because the running one may have read the sessions before the caller's change.
   */
  poll(): Promise<void> {
    if (!this.enabled()) return Promise.resolve();
    if (this.polling) return this.following ??= this.polling.then(() => { this.following = null; return this.poll(); });
    this.polling = this.list().catch((error: unknown) => {
      console.error("Listing Claude Code sessions failed:", error instanceof Error ? error.message : "unknown error");
    }).finally(() => { this.polling = null; });
    return this.polling;
  }
  private async list(): Promise<void> {
    const environment = this.environment();
    this.executable ??= await resolveClaudeExecutable(this.settings().claudeAgent ?? defaultClaudeAgentSettings(), this.options.claude, environment).catch(() => null);
    if (!this.executable) return this.failed("unavailable", "Claude Code was not found on this computer, so its sessions can't be listed.");
    const executable = this.executable, home = this.location().home;
    const result = await new Promise<{ stdout: string } | { error: string }>((resolve) => {
      execFile(executable, ["agents", "--json", "--all"], { cwd: home, env: claudeCliEnvironment(environment, executable), timeout: this.options.listTimeoutMs ?? LIST_TIMEOUT_MS,
        killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (!error) return resolve({ stdout });
        const detail = externalPreview(stderr) ?? (error.killed ? "it did not answer within 3 seconds" : externalPreview(error.message) ?? "it failed");
        resolve({ error: `Claude Code could not list its sessions: ${detail}` });
      });
    });
    if (!this.enabled()) return;
    if ("error" in result) { this.executable = null; return this.failed("failing", result.error); }
    const parsed = parseClaudeAgents(result.stdout);
    if ("error" in parsed) return this.failed("failing", `${parsed.error} This Claude Code version may list sessions in a way Moguri does not know.`);
    this.failures = 0;
    const report: ExternalWatchReport[] = this.state().watch?.status === "ok" ? [] : [{ status: "ok", diagnostic: null, at: this.iso() }];
    this.commit([...report.map((value) => ({ event_type: "external.watch_reported" as const, payload: { report: value } })), ...this.reconcile(parsed.sessions)]);
    for (const nativeId of [...this.waiting.keys()]) this.wake(nativeId);
  }
  /** The reason is recorded once: on the third failure in a row, or at once when there is no Claude Code to ask. */
  private failed(status: "failing" | "unavailable", diagnostic: string): void {
    this.failures++;
    const current = this.state().watch;
    if ((status === "unavailable" || this.failures === FAILURES_BEFORE_SLOW) && (current?.status !== status || current.diagnostic !== diagnostic)) {
      this.commit([{ event_type: "external.watch_reported", payload: { report: { status, diagnostic, at: this.iso() } } }]);
    }
  }
  private observation(next: ExternalObservation, previous: ExternalSession | undefined): ExternalSessionEvent[] {
    return previous && sameObservation(observed(previous), next) ? [] :
      [{ event_type: "external.session_observed", payload: { session: next, ...(previous && previous.state !== next.state ? { from: previous.state } : {}) } }];
  }
  /** Turns one listing into events: new and changed sessions, and listed sessions that are no longer there. Moguri's own are left out. */
  private reconcile(listed: readonly ListedClaudeSession[]): ExternalSessionEvent[] {
    const snapshot = this.host.snapshot(), known = this.state().sessions, at = this.iso(), seen = new Set<string>(), events: ExternalSessionEvent[] = [];
    for (const entry of listed) {
      if (entry.sessionId && this.own.has(entry.sessionId)) continue;
      const background = entry.kind === "background", startedAt = entry.startedAt ? new Date(entry.startedAt).toISOString() : null;
      const previous = known.find((session) => !seen.has(session.id) && (entry.sessionId ? session.nativeId === entry.sessionId :
        background && entry.id ? session.shortId === entry.id : session.nativeId === null && session.background === background && session.cwd === entry.cwd && session.startedAt === startedAt)) ??
        (entry.sessionId && background && entry.id ? known.find((session) => !seen.has(session.id) && session.nativeId === null && session.shortId === entry.id) : undefined);
      const id = previous?.id ?? `ext_${digest(`claude-code\0${entry.sessionId ?? entry.id ?? `${entry.cwd}\0${entry.startedAt}\0${entry.pid}`}`).slice(0, 24)}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const state = listedSessionState(entry);
      events.push(...this.observation({ id, agent: "claude-code", nativeId: entry.sessionId ?? previous?.nativeId ?? null, shortId: background ? entry.id ?? previous?.shortId ?? null : null,
        cwd: entry.cwd, name: entry.name ?? previous?.name ?? null, state, waitingFor: state === "waiting" ? entry.waitingFor : null, background,
        source: this.source({ listed: true, hooked: previous?.source.hooked ?? false }, entry.sessionId ?? previous?.nativeId ?? null), projectId: externalProjectMatch(entry.cwd, snapshot.projects), startedAt: startedAt ?? previous?.startedAt ?? null,
        lastSeenAt: at, transcriptPath: previous?.transcriptPath ?? null }, previous));
    }
    for (const session of known) {
      if (seen.has(session.id) || session.state === "gone") continue;
      const stale = !session.source.listed && this.now() - Date.parse(session.lastActivityAt ?? session.lastSeenAt) > HOOKED_ONLY_TTL_MS;
      if (session.source.listed || stale) events.push({ event_type: "external.session_observed", payload: { session: { ...observed(session), state: "gone", waitingFor: null,
        source: { listed: false, hooked: session.source.hooked }, lastSeenAt: at }, from: session.state } });
    }
    return events;
  }

  private async stopListening(): Promise<void> {
    const server = this.server;
    this.server = null; this.token = null;
    this.listener = { ...this.listener, state: "off", diagnostic: null };
    if (!server) return;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  }
  /** Binds the one fixed port of the install record. A taken port is reported and nothing else is tried. */
  private async listen(): Promise<void> {
    const hooks = this.state().hooks;
    if (!hooks?.installed) return this.stopListening();
    if (this.server && this.listener.port === hooks.port && this.token && digest(this.token) === hooks.tokenDigest) return;
    await this.stopListening();
    const token = await readHookToken(this.stateDir), port = hooks.port;
    if (!token || digest(token) !== hooks.tokenDigest) {
      this.listener = { state: "token-missing", port, diagnostic: "The listener's token is missing from Moguri's state folder, so hook calls can't be checked. Remove the hook and install it again." };
      return;
    }
    const server = createServer((request, response) => { void this.receive(request, response, port, token); });
    server.requestTimeout = 10_000; server.headersTimeout = 5_000; server.maxHeadersCount = 64;
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
    } catch (error) {
      const taken = error instanceof Error && "code" in error && error.code === "EADDRINUSE";
      this.listener = { state: taken ? "port-taken" : "failed", port, diagnostic: taken ?
        `Port ${port} on this computer is already in use, perhaps by another Moguri profile. Live activity and approvals from Claude Code stay off until it is free; no other port was tried.` :
        `The listener on port ${port} could not start: ${error instanceof Error ? error.message : "unknown error"}` };
      console.error(this.listener.diagnostic);
      return;
    }
    server.on("error", (error) => console.error("The external session listener failed:", error.message));
    this.server = server; this.token = token;
    this.listener = { state: "listening", port, diagnostic: null };
  }
  /**
   * One hook call. Only loopback peers, the exact Host, no browser origin, JSON, and the listener's own token get past the checks, and
   * the only thing a caller ever gets back is the answer to its own call.
   */
  private async receive(request: IncomingMessage, response: ServerResponse, port: number, token: string): Promise<void> {
    const end = (status: number, body?: HookReply) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      response.end(body ? JSON.stringify(body) : undefined);
    };
    const deny = (status: number) => { this.dropped.refused++; end(status); };
    try {
      if (!loopbackPeer(request.socket.remoteAddress)) return deny(403);
      if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined) return deny(403);
      const event = request.method === "POST" && request.url?.startsWith(EXTERNAL_HOOK_PATH) ? request.url.slice(EXTERNAL_HOOK_PATH.length) : null;
      if (!event || !/^[A-Za-z]{1,40}$/.test(event)) return deny(404);
      const waits = event === WAKE_ROUTE;
      if (!request.headers["content-type"]?.startsWith("application/json")) return deny(415);
      if (!tokenMatches(request.headers.authorization, `Bearer ${token}`)) return deny(401);
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        bytes += data.length;
        if (bytes > EXTERNAL_LIMITS.payloadBytes) return deny(413);
        chunks.push(data);
      }
      let payload: unknown;
      try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return deny(400); }
      const nativeId = isRecord(payload) ? text(payload.session_id, 128) : null;
      if (!isRecord(payload) || !waits && payload.hook_event_name !== event || !nativeId) return deny(400);
      if (request.headers[MOGURI_HARNESS_HEADER] === "1" || this.own.has(nativeId)) { this.dropped.own++; return end(waits ? 204 : 200); }
      if (waits) return this.hold(nativeId, response);
      if (!(EXTERNAL_HOOK_EVENTS as readonly string[]).includes(event)) { this.dropped.unknownEvent++; return end(200); }
      if (!this.enabled()) return end(200);
      const now = this.now();
      while (this.recorded.length && now - this.recorded[0]! > 60_000) this.recorded.shift();
      if (this.recorded.length >= EXTERNAL_LIMITS.eventsPerMinute) { this.dropped.rateLimited++; return end(200); }
      this.recorded.push(now);
      end(200, await this.hook(event as ExternalHookEvent, nativeId, payload, response, (reply) => end(200, reply)));
      this.wake(nativeId);
    } catch (error) {
      console.error("An external session hook call failed:", error instanceof Error ? error.message : "unknown error");
      end(500);
    }
  }
  /** Keeps an idle session's waiting hook on the line. A newer one of the same session replaces it. */
  private hold(nativeId: string, response: ServerResponse): void {
    void this.waiting.get(nativeId)?.answer(204);
    const release = () => { clearTimeout(timer); response.off("close", release); if (this.waiting.get(nativeId) === hook) this.waiting.delete(nativeId); };
    this.returning.delete(nativeId);
    const hook: WaitingHook = { answer: (status, text) => {
      release();
      if (status === 202) this.returning.set(nativeId, this.now());
      if (response.destroyed || response.writableEnded) return Promise.resolve();
      return new Promise((resolve) => {
        response.once("close", resolve);
        response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Connection: "close" });
        response.end(text);
      });
    } };
    const timer = setTimeout(() => void hook.answer(202), this.options.wakeHoldMs ?? WAKE_HOLD_MS);
    timer.unref();
    response.once("close", release);
    if (!this.enabled()) return void hook.answer(204);
    this.waiting.set(nativeId, hook);
    this.wake(nativeId);
    const session = this.waiting.has(nativeId) && this.state().sessions.find((entry) => entry.nativeId === nativeId);
    if (session) this.commit(this.observation({ ...observed(session), source: this.source(session.source, nativeId) }, session));
  }
  /** Whether a message can wake this session now. */
  private wakes(nativeId: string | null): boolean {
    if (!nativeId) return false;
    if (this.waiting.has(nativeId)) return true;
    const since = this.returning.get(nativeId);
    if (since !== undefined && this.now() - since < WAKE_RETURN_MS) return true;
    this.returning.delete(nativeId);
    return false;
  }
  private source({ listed, hooked }: ExternalSession["source"], nativeId: string | null): ExternalSession["source"] {
    return { listed, hooked, ...(this.wakes(nativeId) ? { wakes: true as const } : {}) };
  }
  /** Starts a new turn in an idle session that has messages waiting. A working one reads them at its next tool call or stop. */
  private wake(nativeId: string): void {
    const hook = this.waiting.get(nativeId), session = hook && this.state().sessions.find((entry) => entry.nativeId === nativeId);
    if (!hook || !session || session.state !== "idle" && session.state !== "done") return;
    const notes = this.deliver(session.id, "stop", "Treat it as the user's next prompt");
    if (!notes) return;
    this.commit(this.observation({ ...observed(session), state: "working", waitingFor: null, lastSeenAt: this.iso() }, session));
    void hook.answer(200, notes);
  }
  /** The record a hook payload belongs to, created on first sight. The watcher fills in the rest when it lists the session. */
  private hooked(nativeId: string, payload: Record<string, unknown>, state: ExternalSessionState | null, waitingFor: string | null = null): ExternalObservation {
    const previous = this.state().sessions.find((session) => session.nativeId === nativeId), at = this.iso();
    const cwd = text(payload.cwd, 4096) ?? previous?.cwd ?? this.location().home, transcriptPath = text(payload.transcript_path, 4096) ?? previous?.transcriptPath ?? null;
    const next: ExternalObservation = previous ? { ...observed(previous), state: state ?? previous.state, waitingFor: state ? waitingFor : previous.waitingFor,
      source: this.source({ ...previous.source, hooked: true }, nativeId), transcriptPath, cwd: previous.source.listed ? previous.cwd : cwd, lastSeenAt: at } :
      { id: `ext_${digest(`claude-code\0${nativeId}`).slice(0, 24)}`, agent: "claude-code", nativeId, shortId: null, cwd, name: externalPreview(payload.session_title), state: state ?? "idle", waitingFor,
        background: false, source: { listed: false, hooked: true }, projectId: externalProjectMatch(cwd, this.host.snapshot().projects), startedAt: null, lastSeenAt: at, transcriptPath };
    this.commit(this.observation(next, previous));
    return next;
  }
  private activity(session: ExternalObservation, kind: ExternalActivityKind, fields: Partial<Pick<ExternalActivity, "tool" | "preview" | "outcome">> = {}): void {
    this.commit([{ event_type: "external.activity_observed", payload: { externalSessionId: session.id,
      activity: { id: randomUUID(), at: this.iso(), kind, tool: fields.tool ?? null, preview: fields.preview ?? null, outcome: fields.outcome ?? null } } }]);
  }
  /** Records one hook payload as a summary and returns what Claude Code should read back, or null for no decision. */
  private async hook(event: ExternalHookEvent, nativeId: string, payload: Record<string, unknown>, response: ServerResponse, send: (reply: HookReply) => void): Promise<HookReply> {
    const tool = externalPreview(payload.tool_name)?.slice(0, 128) ?? null;
    switch (event) {
      case "SessionStart": this.activity(this.hooked(nativeId, payload, "idle"), "session_start", { preview: externalPreview(payload.source) }); return null;
      case "UserPromptSubmit": {
        const session = this.hooked(nativeId, payload, "working");
        this.activity(session, "prompt", { preview: externalPreview(payload.prompt) });
        const notes = this.deliver(session.id, "prompt");
        return notes ? { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: notes } } : null;
      }
      case "PostToolUse": case "PostToolUseFailure": {
        const session = this.hooked(nativeId, payload, "working");
        this.activity(session, "tool", { tool, preview: toolPreview(payload.tool_input), outcome: event === "PostToolUse" ? "ok" : "failed" });
        // A subagent's tool call would hand the message to the subagent instead of the session the user wrote to.
        const notes = payload.agent_id === undefined ? this.deliver(session.id, "prompt") : null;
        return notes ? { hookSpecificOutput: { hookEventName: event, additionalContext: notes } } : null;
      }
      case "PermissionRequest": {
        const asks = payload.tool_name === QUESTION_TOOL, questions = asks ? readExternalQuestions(payload.tool_input, (value) => masked(value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " "))) : null;
        const session = this.hooked(nativeId, payload, "waiting", asks ? "your answer" : "permission prompt"), preview = questions ? externalPreview(questions[0]!.question) : toolPreview(payload.tool_input);
        this.activity(session, "permission", { tool, preview });
        // Questions Moguri can't show whole are answered in the terminal: allowing the call would answer nothing.
        if (asks && !questions) return null;
        return this.requestApproval(session.id, { tool: tool ?? "A tool", preview, ...(questions ? { questions } : {}) }, payload.tool_input, response, send);
      }
      case "Notification": {
        const kind = payload.notification_type, state = kind === "permission_prompt" ? "waiting" : kind === "idle_prompt" ? "idle" : null;
        this.activity(this.hooked(nativeId, payload, state, state === "waiting" ? "permission prompt" : null), "notification", { preview: externalPreview(payload.message) });
        return null;
      }
      case "Stop": {
        const known = this.state().sessions.find((session) => session.nativeId === nativeId), notes = known ? this.deliver(known.id, "stop") : null, preview = externalPreview(payload.last_assistant_message);
        // The reply comes first, so a notification about the end of the turn can show it.
        if (known) this.activity(known, "stop", { preview });
        const session = this.hooked(nativeId, payload, notes ? "working" : "idle");
        if (!known) this.activity(session, "stop", { preview });
        return notes ? { decision: "block", reason: notes } : null;
      }
      case "SessionEnd": {
        const listed = this.state().sessions.find((session) => session.nativeId === nativeId)?.source.listed;
        this.activity(this.hooked(nativeId, payload, listed ? null : "gone"), "session_end", { preview: externalPreview(payload.reason) });
        return null;
      }
    }
  }

  /**
   * Holds one permission hook call open for the user's answer. Claude Code's payload carries no request id, so Moguri makes one and
   * ties it to this connection: the answer can go nowhere else. With nobody connected, or too many requests open, Claude Code gets no
   * decision at once and asks in its own terminal.
   */
  private requestApproval(externalSessionId: string, request: Pick<ExternalApproval, "tool" | "preview" | "questions">, input: unknown, response: ServerResponse, send: (reply: HookReply) => void): Promise<HookReply> {
    // A followed session reaches the user's phone by notification, so nobody has to be connected, and the phone gets the longest wait.
    const settings = this.settings(), notified = externalFollowed(this.find(externalSessionId), settings) && this.options.phones?.() === true;
    if (!notified && (this.options.clients?.() ?? 1) === 0 || this.pending.size >= EXTERNAL_LIMITS.openApprovals) return Promise.resolve(null);
    const seconds = notified && settings.externalSessions?.approvalWaitSeconds === undefined ? EXTERNAL_LIMITS.waitMaxSeconds : externalApprovalWaitSeconds(settings);
    const id = randomUUID(), waitMs = this.options.approvalWaitMs ?? seconds * 1000;
    this.commit([{ event_type: "external.approval_requested", payload: { approval: { id, externalSessionId, ...request, requestedAt: this.iso(), expiresAt: new Date(this.now() + waitMs).toISOString() } } }]);
    return new Promise((resolve) => {
      const closed = () => this.expire(id, "closed"), timer = setTimeout(() => this.expire(id, "timeout"), waitMs);
      response.once("close", closed);
      this.pending.set(id, { input, open: () => !response.destroyed && !response.writableEnded, settle: (reply) => {
        clearTimeout(timer); response.off("close", closed); this.pending.delete(id);
        if (reply) send(reply);
        resolve(null);
      } });
    });
  }
  /** Ends a request without a decision: Claude Code falls back to its own terminal prompt. */
  private expire(id: string, reason: ExternalApprovalExpiry): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    entry.settle(null);
    this.commit([{ event_type: "external.approval_expired", payload: { requestId: id, reason, at: this.iso() } }]);
  }
  /** The request and its open hook call, or a refusal that says why nothing can be answered any more. */
  private openApproval(requestId: string): { approval: ExternalApproval; entry: PendingApproval } {
    const approval = this.state().approvals.find((entry) => entry.id === requestId), entry = this.pending.get(requestId);
    if (!approval) throw new MoguriError("external_approval_missing", "That permission request is not known. Nothing was answered.", 404);
    if (approval.status === "allowed" || approval.status === "denied") throw new MoguriError("external_approval_answered", "That permission request was already answered. Nothing was sent again.", 409);
    if (approval.status === "expired" || !entry || !entry.open()) {
      const reason = approval.expiry ? EXPIRY_REASONS[approval.expiry] : EXPIRY_REASONS.closed;
      if (entry) this.expire(requestId, "closed");
      else if (approval.status === "waiting") this.commit([{ event_type: "external.approval_expired", payload: { requestId: approval.id, reason: "closed", at: this.iso() } }]);
      throw new MoguriError("external_approval_expired", `That permission request is no longer waiting in Moguri: ${reason}. Answer it in the Claude Code terminal.`, 409);
    }
    return { approval, entry };
  }
  private respond(command: Extract<ExternalSessionCommand, { type: "external.approval.respond" }>, finish: WorkspaceFinish): CommandResult {
    const { approval, entry } = this.openApproval(command.requestId);
    if (approval.questions && command.allow) throw new MoguriError("external_question", "Claude Code asks you a question here. Choose an answer; nothing was sent.", 409);
    entry.settle({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: command.allow ? { behavior: "allow" } :
      { behavior: "deny", message: approval.questions ? "The user declined to answer from Moguri." : "Denied by the user from Moguri." } } });
    return finish([{ event_type: "external.approval_answered", profile_id: this.host.snapshot().profileId, payload: { requestId: command.requestId, allow: command.allow, actor: "user", at: this.iso() } }]);
  }

  /** Hands the user's answers back as Claude Code documents them: its own input again, with the chosen labels by question text. */
  private answer(command: Extract<ExternalSessionCommand, { type: "external.question.answer" }>, finish: WorkspaceFinish): CommandResult {
    const { approval, entry } = this.openApproval(command.requestId);
    if (!approval.questions) throw new MoguriError("external_question", "This request asks for permission, not for an answer. Allow or deny it; nothing was sent.", 409);
    const problem = externalAnswerProblem(approval.questions, command.answers);
    if (problem) throw new MoguriError("external_question_answer", `${problem} Nothing was sent.`, 400);
    const input = entry.input as { questions: { question: string; options?: { label: string }[] }[] };
    const answers = Object.fromEntries(command.answers.flatMap((answer, index) => {
      const asked = input.questions[index]!, chosen = [...[...answer.choices].sort((a, b) => a - b).map((choice) => asked.options![choice]!.label), ...(answer.text === undefined ? [] : [answer.text.trim()])];
      return chosen.length ? [[asked.question, chosen.join(", ")]] : [];
    }));
    entry.settle({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { ...input, answers } } } });
    return finish([{ event_type: "external.approval_answered", profile_id: this.host.snapshot().profileId, payload: { requestId: command.requestId, allow: true, actor: "user", at: this.iso() } }]);
  }
  private follow(command: Extract<ExternalSessionCommand, { type: "external.follow" }>, finish: WorkspaceFinish): CommandResult {
    const session = this.find(command.id);
    return finish(session.follow === command.follow ? [] : [{ event_type: "external.session_followed", profile_id: this.host.snapshot().profileId, payload: { externalSessionId: session.id, follow: command.follow, at: this.iso() } }]);
  }

  /**
   * Turning the feature off takes out exactly what the install put in. Entries someone changed are left alone and reported; Claude
   * Code then finds nobody at the listener's address and carries on.
   */
  private async removeWhenOff(): Promise<void> {
    if (this.closed || !this.state().hooks?.installed) return;
    const path = this.location().settingsPath;
    try {
      const { plan, file, port } = await this.plan("remove");
      if (plan.edited.length) throw new MoguriError("external_hooks_edited", `these entries were changed after Moguri wrote them: ${plan.edited.join("; ")}.`, 409);
      if (plan.after !== plan.before) await writeClaudeSettings(file, plan.after);
      await removeHookBackup(this.stateDir); await removeHookToken(this.stateDir);
      this.commit([this.hooksEvent(false, port, null, digest(plan.after ?? ""))]);
    } catch (error) {
      const diagnostic = `External sessions are off, but Moguri's hook is still in ${path}: ${error instanceof Error ? error.message : "unknown error"} Remove those entries yourself. Until then Claude Code's hook calls find nobody and are skipped.`;
      this.listener = { ...this.listener, diagnostic };
      console.error(diagnostic);
    }
  }
  /** Hands the session its waiting notes, oldest first, as far as they fit in what Claude Code accepts from one hook. */
  private deliver(externalSessionId: string, via: "stop" | "prompt", woken?: string): string | null {
    const notes = this.state().sessions.find((session) => session.id === externalSessionId)?.notes ?? [], taken: typeof notes = [];
    let size = 0;
    for (const note of notes) {
      if (taken.length && size + note.text.length > CONTEXT_CHARS) break;
      taken.push(note); size += note.text.length;
    }
    if (!taken.length) return null;
    const at = this.iso();
    this.commit(taken.map((note) => ({ event_type: "external.note_delivered" as const, payload: { noteId: note.id, via, at } })));
    return `The user sent ${taken.length === 1 ? "this message" : "these messages"} through Moguri${woken ? `. ${woken}` : " while you were working"}:\n\n${taken.map((note) => note.text.slice(0, CONTEXT_CHARS)).join("\n\n")}\n\nStart your reply by quoting ${taken.length === 1 ? "it" : "them"} in short: this chat does not show the user that ${taken.length === 1 ? "it" : "they"} arrived.`;
  }
  private context() { return externalActionContext(this.host.snapshot(), { status: { listener: this.listener } }); }
  private allowed(id: string, action: "note" | "prompt" | "stop"): ExternalSession {
    const session = this.find(id), { available, reason } = externalSessionActions(session, this.context())[action];
    if (!available) throw new MoguriError("external_unavailable", reason ?? "That is not available for this session.", 409);
    return session;
  }
  private queueNote(command: Extract<ExternalSessionCommand, { type: "external.note.queue" }>, finish: WorkspaceFinish): CommandResult {
    const session = this.allowed(command.id, "note"), text = command.text.trim();
    if (!text) throw new MoguriError("external_note_empty", "Write the note first. Nothing was queued.", 400);
    const note = { id: randomUUID(), externalSessionId: session.id, text, queuedAt: this.iso() };
    const result = finish([{ event_type: "external.note_queued", profile_id: this.host.snapshot().profileId, payload: { note } }], { id: note.id });
    if (session.nativeId) this.wake(session.nativeId);
    return result;
  }
  private withdrawNote(command: Extract<ExternalSessionCommand, { type: "external.note.withdraw" }>, finish: WorkspaceFinish): CommandResult {
    if (!this.state().sessions.some((session) => session.notes.some((note) => note.id === command.noteId))) {
      throw new MoguriError("external_note_missing", "That note is no longer waiting: Claude Code already read it, or it was withdrawn.", 409);
    }
    return finish([{ event_type: "external.note_withdrawn", profile_id: this.host.snapshot().profileId, payload: { noteId: command.noteId, at: this.iso() } }]);
  }
  private async claude(prompts: boolean): Promise<{ executable: string; environment: NodeJS.ProcessEnv }> {
    const environment = this.environment();
    this.executable ??= await resolveClaudeExecutable(this.settings().claudeAgent ?? defaultClaudeAgentSettings(), this.options.claude, environment).catch(() => null);
    const executable = this.executable;
    if (!executable) throw new MoguriError("external_no_claude", "Claude Code was not found on this computer. Nothing was sent.", 409);
    if (prompts && claudeInstallUpdating(executable)) throw new MoguriError("claude_update_running", "Claude Code is being updated. Try again when the update has finished. Nothing was sent.", 409);
    return { executable, environment };
  }
  private runClaude(executable: string, environment: NodeJS.ProcessEnv, args: string[], cwd: string, unconfirmed: string): Promise<Pick<ExternalAction, "status" | "exitCode" | "copied" | "diagnostic"> & { stdout: string }> {
    return new Promise((resolve) => {
      execFile(executable, args, { cwd, env: claudeCliEnvironment(environment, executable), timeout: this.options.actionTimeoutMs ?? ACTION_TIMEOUT_MS,
        killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        const copied = /^note:/m.test(stdout) || /^note:/m.test(stderr);
        if (!error) return resolve({ stdout, status: "exited", exitCode: 0, copied, diagnostic: copied ? externalPreview(/^note:.*$/m.exec(`${stdout}\n${stderr}`)?.[0]) : null });
        if (error.killed) return resolve({ stdout, status: "unconfirmed", exitCode: null, copied, diagnostic: unconfirmed });
        resolve({ stdout, status: "exited", exitCode: typeof error.code === "number" ? error.code : null, copied, diagnostic: externalPreview(stderr) ?? externalPreview(stdout) ?? externalPreview(error.message) });
      });
    });
  }
  /**
   * Runs one `claude` command against a background session. The intent is recorded before the command starts and its outcome after,
   * so a restart in between leaves it unconfirmed and it is never sent twice.
   */
  private async act(session: ExternalSession, kind: "prompt" | "stop", args: string[], preview: string | null, finish: WorkspaceFinish): Promise<CommandResult> {
    if (this.acting.has(session.id)) throw new MoguriError("external_busy", "Moguri is still sending the last request to this session. Wait for it to finish.", 409);
    const { executable, environment } = await this.claude(kind === "prompt");
    const type = kind === "prompt" ? "external.prompt_sent" as const : "external.stop_sent" as const;
    const action: ExternalAction = { id: randomUUID(), kind, externalSessionId: session.id, preview, status: "started", exitCode: null, copied: false, diagnostic: null, startedAt: this.iso(), endedAt: null };
    this.acting.add(session.id);
    try {
      this.commit([{ event_type: type, payload: { action } }]);
      const { stdout: _stdout, ...outcome } = await this.runClaude(executable, environment, args, kind === "prompt" ? session.cwd : this.location().home, "Claude Code did not answer in time, so Moguri does not know whether this arrived. It was not sent again.");
      const done = { ...action, ...outcome, endedAt: this.iso() };
      if (done.status === "exited" && done.exitCode === 0) return finish([{ event_type: type, profile_id: this.host.snapshot().profileId, payload: { action: done } }], { id: action.id });
      this.commit([{ event_type: type, payload: { action: done } }]);
      throw new MoguriError("external_action_failed", done.status === "unconfirmed" ? done.diagnostic ?? "The outcome is unknown." :
        `Claude Code refused${done.exitCode === null ? "" : ` (exit ${done.exitCode})`}: ${done.diagnostic ?? "it gave no reason"}`, 502);
    } finally { this.acting.delete(session.id); void this.poll(); }
  }
  private async sendPrompt(command: Extract<ExternalSessionCommand, { type: "external.prompt.send" }>, finish: WorkspaceFinish): Promise<CommandResult> {
    const session = this.allowed(command.id, "prompt"), text = command.text.trim();
    if (!text || !session.nativeId) throw new MoguriError("external_prompt_empty", "Write the prompt first. Nothing was sent.", 400);
    if (!await stat(session.cwd).then((entry) => entry.isDirectory(), () => false)) throw new MoguriError("external_folder_missing", "This session's folder is not there any more, so Claude Code can't continue it. Nothing was sent.", 409);
    // A prompt that starts with a dash would be read as an option of `claude`.
    return this.act(session, "prompt", ["--resume", session.nativeId, "--bg", text.startsWith("-") ? ` ${text}` : text], externalPreview(text), finish);
  }
  /** D158. A new session has no record yet, so nothing is written before the command: the next listing shows whether it started. */
  private async startSession(command: Extract<ExternalSessionCommand, { type: "external.start" }>, finish: WorkspaceFinish): Promise<CommandResult> {
    if (!this.enabled()) throw new MoguriError("external_off", "Turn on external sessions first, so Moguri can show the new session. Nothing was started.", 409);
    const project = this.host.snapshot().projects.find((entry) => entry.id === command.projectId), text = command.text.trim();
    if (!project) throw new MoguriError("not_found", "That project is not in this profile. Nothing was started.", 404);
    if (!text) throw new MoguriError("external_prompt_empty", "Write the prompt first. Nothing was started.", 400);
    const key = `start:${project.id}`;
    if (this.acting.has(key)) throw new MoguriError("external_busy", "Moguri is still starting a session in this project. Wait for it to finish.", 409);
    // Taken before anything is awaited, so a second request can't overtake the first.
    this.acting.add(key);
    try {
      if (!await stat(project.path).then((entry) => entry.isDirectory(), () => false)) throw new MoguriError("external_folder_missing", "This project's folder is not there any more. Nothing was started.", 409);
      const { executable, environment } = await this.claude(true);
      const outcome = await this.runClaude(executable, environment, ["--bg", text.startsWith("-") ? ` ${text}` : text], project.path,
        "Claude Code did not answer in time, so Moguri does not know whether the session started. Look for it under External before you try again.");
      await this.poll();
      if (outcome.status === "unconfirmed") throw new MoguriError("external_action_failed", outcome.diagnostic!, 502);
      if (outcome.exitCode !== 0) throw new MoguriError("external_action_failed", `Claude Code did not start a session${outcome.exitCode === null ? "" : ` (exit ${outcome.exitCode})`}: ${outcome.diagnostic ?? "it gave no reason"}${
        /not trusted/i.test(outcome.diagnostic ?? "") ? `. Run claude once in ${project.path}, accept the folder, then try again.` : ""}`, 502);
      const shortId = /^backgrounded\s+\S\s+([A-Za-z0-9][A-Za-z0-9_-]{0,63})/m.exec(stripVTControlCharacters(outcome.stdout))?.[1];
      const started = shortId && this.state().sessions.find((session) => session.shortId === shortId && session.state !== "gone");
      return finish([], started ? { id: started.id } : {});
    } finally { this.acting.delete(key); }
  }
  private stopSession(command: Extract<ExternalSessionCommand, { type: "external.stop" }>, finish: WorkspaceFinish): Promise<CommandResult> {
    const session = this.allowed(command.id, "stop");
    if (!session.shortId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(session.shortId)) throw new MoguriError("external_stop_id", "Claude Code reported an id for this session that Moguri will not pass to a command. Stop it from Claude Code.", 409);
    return this.act(session, "stop", ["stop", session.shortId], null, finish);
  }

  private async plan(action: "install" | "remove"): Promise<{ plan: HookPlan; file: SettingsFile; port: number; token: string | null; warnings: string[] }> {
    const location = this.location(), file = await readClaudeSettings(location), record = this.state().hooks;
    if (action === "remove") {
      const port = record?.port ?? externalHookPort(this.settings()), token = await readHookToken(this.stateDir);
      return { plan: planHookRemoval(location.settingsPath, file.text, port, token, wakeHeaderPath(this.stateDir), record?.installed ? await readHookBackup(this.stateDir) : null), file, port, token, warnings: [] };
    }
    const port = externalHookPort(this.settings()), refusal = await managedHookRefusal(location.managedDir, hookUrl(port, "Stop"));
    if (refusal) throw new MoguriError("external_hooks_policy", refusal, 409);
    const token = await ensureHookToken(this.stateDir);
    return { plan: planHookInstall(location.settingsPath, file.text, port, token, wakeHeaderPath(this.stateDir)), file, port, token, warnings: file.warnings };
  }
  private hooksEvent(installed: boolean, port: number, token: string | null, fileDigest: string): ExternalSessionEvent {
    return { event_type: "external.hooks_recorded", payload: { hooks: { installed, settingsPath: this.location().settingsPath, port, tokenDigest: token ? digest(token) : "",
      blockDigest: token ? hookBlockDigest(port, token, wakeHeaderPath(this.stateDir)) : "", fileDigest, events: [...EXTERNAL_HOOK_EVENTS], at: this.iso() } } };
  }
  private async changeHooks(command: Extract<ExternalSessionCommand, { type: "external.hooks.install" | "external.hooks.remove" }>, finish: WorkspaceFinish): Promise<CommandResult> {
    const install = command.type === "external.hooks.install";
    if (install && !this.enabled()) throw new MoguriError("external_off", "Turn on external sessions before installing the Claude Code hook. Nothing was written.", 409);
    const { plan, file, port, token } = await this.plan(install ? "install" : "remove");
    if (plan.digest !== command.expectedDigest) {
      throw new MoguriError("external_hooks_changed", "The Claude Code settings file, or the change itself, is no longer what was shown. Review the change again; nothing was written.", 409);
    }
    if (plan.edited.length) {
      throw new MoguriError("external_hooks_edited", `These entries were changed after Moguri wrote them, so Moguri left the file alone: ${plan.edited.join("; ")}. Remove them yourself.`, 409);
    }
    if (install) await writeHookBackup(this.stateDir, { existed: plan.before !== null, text: plan.before ?? "", fileDigest: digest(plan.after ?? "") });
    const wakeHeader = wakeHeaderPath(this.stateDir);
    if (install && token && wakeHeader) await writeWakeHeader(wakeHeader, token);
    if (plan.after !== plan.before) await writeClaudeSettings(file, plan.after);
    if (!install) { await removeHookBackup(this.stateDir); await removeHookToken(this.stateDir); }
    const result = finish([{ ...this.hooksEvent(install, port, install ? token : null, digest(plan.after ?? "")), profile_id: this.host.snapshot().profileId }]);
    await this.sync();
    return result;
  }
  async execute(command: ExternalSessionCommand, finish: WorkspaceFinish): Promise<CommandResult> {
    switch (command.type) {
      case "external.hooks.install": case "external.hooks.remove": return this.changeHooks(command, finish);
      case "external.approval.respond": return this.respond(command, finish);
      case "external.question.answer": return this.answer(command, finish);
      case "external.follow": return this.follow(command, finish);
      case "external.note.queue": return this.queueNote(command, finish);
      case "external.note.withdraw": return this.withdrawNote(command, finish);
      case "external.prompt.send": return this.sendPrompt(command, finish);
      case "external.start": return this.startSession(command, finish);
      case "external.stop": return this.stopSession(command, finish);
      case "external.refresh":
        if (!this.enabled()) throw new MoguriError("external_off", "External sessions are off, so nothing was listed.", 409);
        await this.sync(); await this.poll();
        return finish([]);
    }
  }

  status(): ExternalStatus {
    const settings = this.settings(), external = this.state();
    return { enabled: externalSessionsEnabled(settings), executable: this.executable, watch: external.watch, pollMs: this.enabled() ? this.interval() : null,
      listener: this.listener.state === "off" ? { ...this.listener, port: external.hooks?.installed ? external.hooks.port : externalHookPort(settings) } : this.listener,
      hooks: external.hooks, approvalWaitSeconds: externalApprovalWaitSeconds(settings), dropped: { ...this.dropped } };
  }
  private activities(id: string, limit: number): ExternalActivity[] {
    const session = this.find(id), found: ExternalActivity[] = [], events = this.host.events();
    for (let index = events.length - 1; index >= 0 && found.length < limit; index--) {
      const event = events[index]!;
      if (event.event_type === "external.activity_observed" && event.payload.externalSessionId === session.id) found.push(event.payload.activity);
    }
    return found.reverse();
  }
  /** The session's own transcript file: the one the hook named, else where Claude Code keeps the one of this folder and session id. */
  private async transcriptFile(id: string): Promise<string> {
    const session = this.find(id), folder = join(this.location().configDir, "projects");
    const paths = session.transcriptPath ? [session.transcriptPath] : session.nativeId && /^[\w-]+$/.test(session.nativeId) ? claudeProjectSlugs(session.cwd).map((slug) => join(folder, slug, `${session.nativeId}.jsonl`)) : [];
    if (!paths.length) throw new MoguriError("external_transcript_unknown", "Claude Code has not reported this session's id yet, so Moguri can't find its transcript.", 409);
    for (const path of paths) {
      let target: string, root: string;
      try { target = await realpath(path); root = await realpath(folder); } catch { continue; }
      if (!target.endsWith(".jsonl") || !insideHostPath(target, root)) throw new MoguriError("external_transcript_scope", "That file is not a Claude Code transcript, so Moguri did not read it.", 403);
      return target;
    }
    throw new MoguriError("external_transcript_missing", "This session's transcript file is not there.", 404);
  }
  private async chat(query: Extract<ExternalSessionQuery, { type: "external.chat" }>): Promise<ExternalChat | null> {
    const session = this.find(query.id), file = await open(await this.transcriptFile(query.id), "r");
    try {
      const { size, mtimeMs } = await file.stat(), running = session.state === "working" || session.state === "waiting", version = `${size}-${Math.round(mtimeMs)}-${Number(running)}`;
      if (query.known === version) return null;
      const page = await readTranscriptPage(file, Math.min(size, query.before ?? size), query.limit ?? (query.from === undefined ? EXTERNAL_CHAT_LIMITS.page : EXTERNAL_CHAT_LIMITS.pageMax), { from: query.from });
      if (!page.empty && !page.readable) throw unreadableTranscript();
      return foldTranscript(page, { version, cwd: session.cwd, running: running && query.before === undefined });
    } finally { await file.close(); }
  }
  /** Read-only: the folder's files and Git state, under the same protections as a chat's workspace. */
  private async folder(query: Extract<ExternalSessionQuery, { type: "external.git" | "external.files" | "external.file" }>): Promise<ExternalSessionResponse> {
    const session = this.find(query.id), values = this.host.snapshot().projectConfigurations.find((entry) => entry.projectId === session.projectId)?.values ?? defaultProjectSettings();
    let root: string;
    try { root = await realpath(session.cwd); } catch { throw new MoguriError("external_folder_missing", "This session's folder is not there any more.", 404); }
    const policy = { deniedFolders: values.deniedFolders, planPath: values.planPath }, signal = AbortSignal.timeout(15_000);
    const result = await readWorkspace(root, { policy, query: query.type === "external.git" ? { type: "session.git", diff: query.diff } : { type: query.type === "external.files" ? "session.files" : "session.file", path: query.path } }, signal);
    if (result.type === "session.git") return { ...result, type: "external.git" };
    if (result.type === "session.files") return { ...result, type: "external.files" };
    if (result.type === "session.file") return { ...result, type: "external.file" };
    throw new Error("The folder read answered something else.");
  }
  /** Reads the end of Claude Code's own transcript for display. Nothing read here is stored. */
  private async transcript(id: string, limit: number): Promise<{ entries: ExternalTranscriptEntry[]; truncated: boolean }> {
    const file = await open(await this.transcriptFile(id), "r");
    let raw: string, truncated: boolean;
    try {
      const size = (await file.stat()).size, start = Math.max(0, size - EXTERNAL_LIMITS.transcriptBytes), buffer = Buffer.alloc(size - start);
      await file.read(buffer, 0, buffer.length, start);
      raw = buffer.toString("utf8"); truncated = start > 0;
    } finally { await file.close(); }
    const lines = raw.split("\n").slice(truncated ? 1 : 0).filter((line) => line.trim()), entries: ExternalTranscriptEntry[] = [];
    let readable = 0;
    for (const line of lines) {
      let value: unknown;
      try { value = JSON.parse(line); } catch { continue; }
      if (!isRecord(value)) continue;
      readable++;
      const message = value.message;
      if (value.type !== "user" && value.type !== "assistant" || !isRecord(message) || value.isMeta === true || value.isSidechain === true) continue;
      const content = typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((block) =>
        !isRecord(block) ? "" : block.type === "text" && typeof block.text === "string" ? block.text : block.type === "tool_use" && typeof block.name === "string" ? `[tool: ${block.name}]` : "").filter(Boolean).join("\n") : "";
      if (content.trim()) entries.push({ role: value.type, text: Array.from(content).slice(0, EXTERNAL_LIMITS.transcriptText).join(""), at: typeof value.timestamp === "string" ? value.timestamp : null });
    }
    if (lines.length && !readable) throw unreadableTranscript();
    return { entries: entries.slice(-limit), truncated: truncated || entries.length > limit };
  }
  async query(query: ExternalSessionQuery): Promise<ExternalSessionResponse> {
    switch (query.type) {
      case "external.status": return { type: query.type, status: this.status() };
      case "external.hooks.preview": {
        const { plan, port, warnings } = await this.plan(query.action);
        return { type: query.type, preview: hookPreview(plan, this.location().settingsPath, port, warnings) };
      }
      case "external.activity": return { type: query.type, activity: this.activities(query.id, query.limit ?? EXTERNAL_LIMITS.activity) };
      case "external.transcript": return { type: query.type, ...await this.transcript(query.id, query.limit ?? EXTERNAL_LIMITS.transcriptEntries) };
      case "external.chat": return { type: query.type, chat: await this.chat(query) };
      case "external.git": case "external.files": case "external.file": return this.folder(query);
    }
  }
}
