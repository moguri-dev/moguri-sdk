import { randomUUID } from "node:crypto";
import {
  describeClock, MoguriError, resolveWallTime, scheduledInstant, scheduleLocalTime, sessionPullRequestUrl, watchActive, WATCH_LIMITS, watchState, watchTitle, watchToolRequest, watchUrl,
  type ClockHours, type CommandResult, type EventInput, type LifecycleFacts, type SessionWatch, type SessionWatchToolInput, type Session, type Snapshot, type WatchCommand, type WatchObservation,
  type WatchRequest, type WatchResult, type WatchTarget,
} from "../../../packages/protocol/src/index.ts";
import { pullRequestLink } from "./project-integrations.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";
import { digest } from "./store.ts";
import { readWatch, type WatchAccess, type WatchReading } from "./watch-reads.ts";
import { hostNoun } from "./host-platform.ts";

export interface WatchScope { repository: string; head: string; root: string; access: WatchAccess }
interface Host {
  snapshot(): Snapshot;
  commit(events: EventInput[]): void;
  now(): number;
  timeZone(): string;
  hours(): ClockHours;
  reader: Parameters<typeof readWatch>[0];
  /** The session's own checkouts on GitHub, with the read access Moguri may use for each. Empty for a chat without one. */
  scopes(session: Session, signal: AbortSignal): Promise<WatchScope[]>;
  /** Queues the follow-up and returns its item, or null while the session cannot take a turn. */
  followUp(session: Session, watch: NonNullable<LifecycleFacts["watch"]>): { itemId: string; event: EventInput } | null;
  /** Runs the timer's script in its session under the normal approval rules; returns the retained job. */
  startScript(session: Session, watch: SessionWatch): Promise<string>;
  wake(): void;
  closed(): boolean;
}
const MINUTE = 60_000;
/** The same finished list must be read twice this far apart, because a workflow can add checks when a job ends. */
const CONFIRM_MS = 15_000;
const RETRY_DELIVERY_MS = MINUTE;
const busyCodes = new Set(["session_busy", "workspace_busy", "rewind_busy", "checkpoint_reader_wait"]);
const message = (error: unknown) => (error instanceof MoguriError ? error.message : "GitHub could not be read.").slice(0, 900);

/** Splits a GitHub link into the wait it names. */
export function watchLink(value: string): { repository: string } & ({ number: number } | { sha: string } | { runId: number } | { tag: string | null }) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100})\/(pull|commit|actions\/runs|releases)(?:\/([^?#]+))?/.exec(value), rest = match?.[3]?.split("/") ?? [];
  if (match?.[2] === "pull" && /^[1-9]\d{0,9}$/.test(rest[0] ?? "")) return { repository: match[1]!, number: Number(rest[0]) };
  if (match?.[2] === "commit" && /^[a-f0-9]{40}$/.test(rest[0] ?? "")) return { repository: match[1]!, sha: rest[0]! };
  if (match?.[2] === "actions/runs" && /^[1-9]\d{0,15}$/.test(rest[0] ?? "")) return { repository: match[1]!, runId: Number(rest[0]) };
  if (match?.[2] === "releases" && !rest.length) return { repository: match[1]!, tag: null };
  if (match?.[2] === "releases" && rest[0] === "tag" && rest.length > 1) return { repository: match[1]!, tag: decodeURIComponent(rest.slice(1).join("/")) };
  throw new MoguriError("watch_link", "Use a github.com link to a pull request, a commit (full SHA), a workflow run or a release. Nothing was registered.");
}

export class SessionWatchRuntime {
  private readonly next = new Map<string, number>();
  private readonly reading = new Map<string, AbortController>();
  private readonly failures = new Map<string, number>();
  private readonly settled = new Map<string, string>();
  private readonly emptySince = new Map<string, { sha: string | null; at: number }>();
  private readonly scopes = new Map<string, WatchScope | null>();
  private readonly starting = new Set<string>();
  constructor(private readonly host: Host) {}
  private watches(): SessionWatch[] { return this.host.snapshot().watches ?? []; }
  private active(): SessionWatch[] { return this.watches().filter(watchActive); }
  private session(id: string): Session | undefined { return this.host.snapshot().sessions.find((value) => value.id === id); }
  private iso(at = this.host.now()): string { return new Date(at).toISOString(); }
  private event(watch: SessionWatch): EventInput {
    return { event_type: "watch.recorded", profile_id: watch.profileId, project_id: watch.projectId, session_id: watch.sessionId, payload: { watch } };
  }
  private update(watch: SessionWatch, change: Partial<SessionWatch>): SessionWatch { return { ...watch, ...change, revision: watch.revision + 1, updatedAt: this.iso() }; }
  private current(id: string): SessionWatch | undefined { return this.watches().find((value) => value.id === id && watchActive(value)); }

  /** The instants the shared intake timer wakes for. A wait being read or started has none, so it can never spin. */
  due(): number[] {
    if (this.host.closed()) return [];
    const full = this.reading.size >= 3;
    return this.active().flatMap((watch) => {
      if (this.reading.has(watch.id) || this.starting.has(watch.id)) return [];
      const next = this.next.get(watch.id);
      if (watch.status === "finished") return [next ?? this.host.now()];
      if (watch.target.kind === "timer") return [Math.max(Date.parse(watch.target.at), next ?? 0)];
      return full ? [] : [next ?? this.host.now()];
    });
  }
  fire(): void {
    if (this.host.closed()) return;
    const now = this.host.now();
    for (const watch of this.active()) {
      if (this.reading.has(watch.id) || this.starting.has(watch.id) || (this.next.get(watch.id) ?? 0) > now) continue;
      try {
        if (watch.status === "finished") this.deliver(watch);
        else if (watch.target.kind !== "timer") { if (this.reading.size < 3) this.read(watch, watch.target); }
        else if (Date.parse(watch.target.at) <= now) { if (watch.target.script) this.startScript(watch); else this.finish(watch, this.reached(watch.target)); }
      } catch (error) {
        this.next.set(watch.id, now + RETRY_DELIVERY_MS);
        console.error(`Wait ${watch.id} could not continue; it will be tried again:`, error instanceof MoguriError ? `${error.code}: ${error.message}` : error);
      }
    }
  }
  private reached(target: Extract<WatchTarget, { kind: "timer" }>): WatchResult {
    const now = this.host.now(), late = now - Date.parse(target.at) > 2 * MINUTE;
    return { verdict: "due", at: this.iso(now), sha: null, url: null, items: [], total: 0,
      title: late ? `Due ${describeClock({ at: target.at, timeZone: target.timeZone, hours: this.host.hours() })}. This Mac was asleep or Moguri was closed, so it is late.` : null };
  }
  private finish(watch: SessionWatch, result: WatchResult): void {
    const finished = this.update(watch, { status: "finished", result });
    this.forget(watch.id);
    this.host.commit([this.event(finished)]);
    this.deliver(finished);
  }
  private deliver(watch: SessionWatch): void {
    const session = this.session(watch.sessionId);
    let queued: ReturnType<Host["followUp"]> = null;
    try {
      queued = session ? this.host.followUp(session, { id: watch.id, target: watch.target, note: watch.note, createdBy: watch.createdBy, observation: watch.observation, result: watch.result }) : null;
    } catch (error) {
      if (!(error instanceof MoguriError)) throw error;
      console.error(`The result of wait ${watch.id} is kept until its session can take it:`, error.code);
    }
    if (!queued) { this.next.set(watch.id, this.host.now() + RETRY_DELIVERY_MS); return; }
    this.next.delete(watch.id);
    this.host.commit([this.event(this.update(watch, { deliveredId: queued.itemId })), queued.event]);
    this.host.wake();
  }
  private startScript(watch: SessionWatch): void {
    const session = this.session(watch.sessionId);
    if (!session) return;
    if (session.turnId || session.pendingApproval || session.pendingQuestionId) { this.next.set(watch.id, this.host.now() + RETRY_DELIVERY_MS); return; }
    this.starting.add(watch.id);
    void this.host.startScript(session, watch).then((jobId) => {
      const current = this.current(watch.id);
      if (current?.status === "active" && current.target.kind === "timer") this.host.commit([this.event(this.update(current, { status: "finished", result: this.reached(current.target), deliveredId: jobId }))]);
    }).catch((error: unknown) => {
      const current = this.current(watch.id);
      if (!current || this.host.closed()) return;
      if (error instanceof MoguriError && busyCodes.has(error.code)) { this.next.set(watch.id, this.host.now() + RETRY_DELIVERY_MS); return; }
      if (!(error instanceof MoguriError)) console.error("Timer script admission failed:", error);
      this.host.commit([this.event(this.update(current, { status: "blocked", diagnostic: error instanceof MoguriError ? error.message.slice(0, 2000) : "The timer's script could not start. Nothing was run again." }))]);
    }).catch((error: unknown) => { console.error("Timer script outcome could not be retained:", error instanceof Error ? error.message : error); })
      .finally(() => { this.starting.delete(watch.id); this.host.wake(); });
  }

  private read(watch: SessionWatch, target: Exclude<WatchTarget, { kind: "timer" }>): void {
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)]);
    this.reading.set(watch.id, abort);
    let access: WatchAccess = "public";
    void (async () => {
      const session = this.session(watch.sessionId);
      if (!session) return;
      const scope = await this.scope(session, watch, target.repository, signal);
      access = scope?.access ?? "public";
      const reading = await readWatch(this.host.reader, target, access, access === "gh-cli" ? scope!.root : null, signal);
      this.failures.delete(watch.id);
      const current = this.current(watch.id);
      if (!abort.signal.aborted && current?.status === "active") this.observe(current, reading, access);
    })().catch((error: unknown) => {
      const current = this.current(watch.id);
      if (abort.signal.aborted || this.host.closed() || current?.status !== "active") return;
      this.unreadable(current, error, signal.aborted ? "GitHub did not answer in time." : message(error), access);
    }).catch((error: unknown) => {
      this.next.set(watch.id, this.host.now() + 5 * MINUTE);
      console.error(`Wait ${watch.id} could not be updated; it will be read again:`, error instanceof Error ? error.message : error);
    }).finally(() => { if (this.reading.get(watch.id) === abort) this.reading.delete(watch.id); this.host.wake(); });
  }
  private async scope(session: Session, watch: SessionWatch, repository: string, signal: AbortSignal): Promise<WatchScope | null> {
    const known = this.scopes.get(watch.id);
    if (known === null) return null;
    const found = (await this.host.scopes(session, signal)).find((value) => value.repository.toLowerCase() === repository.toLowerCase()) ?? null;
    if (!found) this.scopes.set(watch.id, null);
    return found;
  }
  private overdue(watch: SessionWatch): boolean { return watch.deadline !== null && this.host.now() >= Date.parse(watch.deadline); }
  private expire(watch: SessionWatch): void {
    this.finish(watch, { verdict: "expired", at: this.iso(), title: null, sha: null, url: watchUrl(watch), items: [], total: 0 });
  }
  private observe(watch: SessionWatch, reading: WatchReading, access: WatchAccess): void {
    const now = this.host.now(), overdue = this.overdue(watch);
    let result = reading.result;
    if (reading.empty) {
      const since = this.emptySince.get(watch.id), first = since?.sha === reading.empty.sha ? since : { sha: reading.empty.sha, at: now };
      this.emptySince.set(watch.id, first);
      if (overdue || now - first.at >= WATCH_LIMITS.noChecksMs) result = reading.empty;
    } else this.emptySince.delete(watch.id);
    if (result && !reading.empty && watch.target.kind === "checks" && result.verdict !== "closed" && !overdue) {
      const seen = digest(JSON.stringify(result));
      if (this.settled.get(watch.id) !== seen) {
        this.settled.set(watch.id, seen); this.next.set(watch.id, now + CONFIRM_MS);
        this.note(watch, reading); return;
      }
    }
    if (result) { this.finish(watch, { ...result, at: this.iso(now) }); return; }
    this.settled.delete(watch.id);
    if (overdue) { this.expire(watch); return; }
    const age = now - Date.parse(watch.createdAt);
    const wait = access === "public" ? 5 * MINUTE : watch.target.kind === "release" ? (age < 60 * MINUTE ? 2 : 5) * MINUTE : age < 10 * MINUTE ? MINUTE / 2 : age < 60 * MINUTE ? MINUTE : 2 * MINUTE;
    this.next.set(watch.id, Math.min(now + wait, Math.max(now + 1000, Date.parse(watch.deadline!))));
    this.note(watch, reading);
  }
  private unreadable(watch: SessionWatch, error: unknown, diagnostic: string, access: WatchAccess): void {
    const failures = (this.failures.get(watch.id) ?? 0) + 1, previous = watch.observation;
    this.failures.set(watch.id, failures); this.settled.delete(watch.id);
    console.error(`${watchTitle(watch.target)} could not be read (${access}, attempt ${failures}):`, error instanceof MoguriError ? error.code : "watch_read");
    // The network is often still down right after a Mac wakes, so a wait that ended meanwhile gets a few more reads before it gives up.
    if (this.overdue(watch) && failures >= 4) { this.expire(watch); return; }
    this.next.set(watch.id, this.host.now() + Math.min(MINUTE * 2 ** (failures - 1), 30 * MINUTE));
    this.record(watch, { at: this.iso(), state: "unreadable", finished: previous?.finished ?? 0, total: previous?.total ?? 0, failing: previous?.failing ?? [], url: previous?.url ?? null, diagnostic });
  }
  private note(watch: SessionWatch, reading: WatchReading): void {
    this.record(watch, { at: this.iso(), state: reading.total ? "running" : "waiting", finished: reading.finished, total: reading.total, failing: reading.failing, url: reading.url, diagnostic: null });
  }
  /** Only a changed state becomes history; polling itself stays in memory. */
  private record(watch: SessionWatch, observation: WatchObservation): void {
    if (watch.observation && JSON.stringify({ ...watch.observation, at: "" }) === JSON.stringify({ ...observation, at: "" })) return;
    this.host.commit([this.event(this.update(watch, { observation }))]);
  }
  private forget(id: string): void {
    for (const map of [this.next, this.failures, this.settled, this.emptySince, this.scopes]) map.delete(id);
  }

  execute(command: WatchCommand, finish: WorkspaceFinish): Promise<CommandResult> | CommandResult {
    if (command.type === "watch.create") return this.create(command.sessionId, command.request, "user", null, AbortSignal.timeout(20_000), finish).then((watch) => ({ id: watch.id }));
    const watch = this.watches().find((value) => value.id === command.watchId && value.sessionId === command.sessionId);
    if (!watch) throw new MoguriError("watch_missing", "This wait is not in the session.", 404);
    if (watch.revision !== command.expectedRevision) throw new MoguriError("revision_conflict", "This wait changed meanwhile. Check it and cancel again; nothing changed.", 409);
    return finish([this.cancelled(watch, "Cancelled by the user.")], { id: watch.id, revision: watch.revision + 1 });
  }
  private cancelled(watch: SessionWatch, diagnostic: string): EventInput {
    if (!watchActive(watch)) throw new MoguriError("watch_ended", "This wait already ended.", 409);
    this.reading.get(watch.id)?.abort(); this.forget(watch.id);
    return this.event(this.update(watch, { status: "cancelled", diagnostic }));
  }
  /** Stop, archive and deletion end a session's waits: none of them may start work in it later. */
  stopSession(sessionId: string, diagnostic: string): void {
    const events = this.active().filter((watch) => watch.sessionId === sessionId).map((watch) => this.cancelled(watch, diagnostic));
    if (events.length) this.host.commit(events);
  }
  close(): void { for (const abort of this.reading.values()) abort.abort(); }

  async create(sessionId: string, request: WatchRequest, createdBy: SessionWatch["createdBy"], turnId: string | null, signal: AbortSignal,
    finish: (events: EventInput[]) => unknown = (events) => this.host.commit(events)): Promise<SessionWatch> {
    const session = this.eligible(sessionId, request);
    const target = request.kind === "timer" ? this.timer(request) : await this.resolve(session, request, signal);
    const current = this.eligible(sessionId, request), now = this.host.now();
    const same = this.active().find((watch) => watch.sessionId === sessionId && watch.status === "active" && target.kind !== "timer" &&
      JSON.stringify({ ...watch.target, after: null }) === JSON.stringify({ ...target, after: null }));
    if (same) { finish([]); return same; }
    const minutes = request.kind === "timer" ? null : request.timeoutMinutes ?? (request.kind === "release" ? WATCH_LIMITS.releaseMinutes : WATCH_LIMITS.checksMinutes);
    const watch: SessionWatch = { version: 1, id: randomUUID(), revision: 0, profileId: this.host.snapshot().profileId, projectId: current.projectId, sessionId, turnId, createdBy, target,
      note: request.note?.trim() ?? "", createdAt: this.iso(now), updatedAt: this.iso(now), deadline: minutes === null ? null : this.iso(now + minutes * MINUTE),
      status: "active", observation: null, result: null, deliveredId: null, diagnostic: null };
    finish([this.event(watch)]);
    return watch;
  }
  private eligible(sessionId: string, request: WatchRequest): Session {
    const session = this.session(sessionId);
    if (!session) throw new MoguriError("not_found", "Session not found in the active profile.", 404);
    if (session.kind !== "agent" || session.status === "archived" || this.host.closed()) throw new MoguriError("watch_session", "Only an open chat can wait for something. Nothing was registered.", 409);
    if (this.active().filter((watch) => watch.sessionId === sessionId).length >= WATCH_LIMITS.perSession) throw new MoguriError("watch_limit", `A chat can wait for at most ${WATCH_LIMITS.perSession} things at once. Cancel one first.`, 409);
    if (request.kind !== "timer" && session.controls.env !== "Local") throw new MoguriError("watch_env", `Waiting for GitHub works in Local chats only: Sandbox and Remote chats never use ${hostNoun()}'s GitHub access. Timers work everywhere.`, 409);
    if (request.kind === "timer" && request.script) {
      if (session.controls.env !== "Local") throw new MoguriError("watch_script_env", "Timer scripts run in Local chats only. Nothing was registered.", 409);
      if (session.mode === "read-only" || session.readOnly || !session.projectId) throw new MoguriError("watch_script", "A timer script needs a chat that may run commands in a project. Nothing was registered.", 403);
    }
    return session;
  }
  private timer(request: Extract<WatchRequest, { kind: "timer" }>): WatchTarget {
    if ((request.delayMinutes === undefined) === (request.at === undefined)) throw new MoguriError("timer_time", "Give either delayMinutes or a local time in at. Nothing was scheduled.");
    const timeZone = request.timeZone ?? this.host.timeZone(), now = this.host.now();
    let timing: Parameters<typeof scheduledInstant>[0];
    if (request.delayMinutes !== undefined) timing = { kind: "delay", minutes: request.delayMinutes, timeZone };
    else {
      // A time a clock change skips runs once, shifted by the gap; a repeated one uses its first occurrence. The reply names the actual time.
      const at = resolveWallTime(request.at!, timeZone);
      timing = { kind: "at", at: this.iso(at), timeZone, ...scheduleLocalTime(at, timeZone) };
    }
    const { dueAt, localTime, offsetMinutes } = scheduledInstant(timing, now);
    return { kind: "timer", at: dueAt, timeZone, localTime, offsetMinutes, script: request.script ?? null };
  }
  private async resolve(session: Session, request: Exclude<WatchRequest, { kind: "timer" }>, signal: AbortSignal): Promise<WatchTarget> {
    const link = request.url ? watchLink(request.url) : null, after = this.iso();
    const missing = (what: string): never => { throw new MoguriError("watch_target", `${what} Nothing was registered.`, 409); };
    const own = async () => (await this.host.scopes(session, signal))[0] ?? missing("This chat has no checkout on GitHub, so name the repository (owner/name) or give a link.");
    const repository = async () => link?.repository ?? request.repository ?? (await own()).repository;
    if (request.kind === "run") {
      const runId = link && "runId" in link ? link.runId : request.runId;
      return runId ? { kind: "run", repository: await repository(), runId } : missing("Give the workflow run's ID or link.");
    }
    if (request.kind === "release") {
      if (link && !("tag" in link)) missing("That link is not a release.");
      return { kind: "release", repository: await repository(), tag: (link && "tag" in link ? link.tag : null) ?? request.tag ?? null, after };
    }
    if (link && !("number" in link || "sha" in link)) missing("That link is not a pull request or commit.");
    const number = link && "number" in link ? link.number : request.number, sha = link && "sha" in link ? link.sha : request.sha;
    if (number || sha) return { kind: "checks", repository: await repository(), number: number ?? null, sha: number ? null : sha! };
    const url = request.repository ? null : sessionPullRequestUrl(session, this.host.snapshot());
    if (url) { const pull = pullRequestLink(url); return { kind: "checks", repository: pull.repo, number: pull.number, sha: null }; }
    const checkout = await own();
    return { kind: "checks", repository: checkout.repository, number: null, sha: checkout.head };
  }

  /** The agent's `session_watch` tool. It registers, lists and cancels its own session's waits; it never blocks or reads GitHub for the model. */
  async tool(session: Session, input: SessionWatchToolInput, turnId: string | null, signal: AbortSignal): Promise<unknown> {
    const clock = () => ({ now: describeClock({ at: this.iso(), timeZone: this.host.timeZone(), hours: this.host.hours() }), utc: this.iso(), timeZone: this.host.timeZone() });
    const view = (watch: SessionWatch) => ({ watchId: watch.id, waitingFor: watchTitle(watch.target), state: watchState(watch), url: watchUrl(watch), note: watch.note,
      ...(watch.target.kind === "timer" ? { due: describeClock({ at: watch.target.at, timeZone: watch.target.timeZone, hours: this.host.hours() }) } : { givesUpAt: watch.deadline }) });
    if (input.action === "now") return clock();
    const own = () => this.active().filter((watch) => watch.sessionId === session.id);
    if (input.action === "list") return { ...clock(), waits: own().map(view) };
    if (input.action === "cancel") {
      const watch = own().find((value) => value.id === input.watchId);
      if (!watch) throw new MoguriError("watch_missing", "No active wait in this session has that watchId. Use list.", 404);
      this.host.commit([this.cancelled(watch, "Cancelled by the agent.")]);
      return { cancelled: watch.id };
    }
    const watch = await this.create(session.id, watchToolRequest(input)!, "agent", turnId, signal);
    return { ...view(watch), next: watch.target.kind === "timer" && watch.target.script ? "Registered. The script runs then, under the approval rules of that moment." :
      "Registered. Moguri resumes this session with the result. Finish what does not depend on it, then end your turn. Do not poll, and say it is pending, not done." };
  }
}
