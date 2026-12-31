import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AUTOMATION_WEBHOOK_BODY_BYTES, AUTOMATION_WEBHOOK_PATH, MoguriError, isRecord, type Automation, type AutomationEvent, type AutomationEventSource, type PrActivity, type Snapshot } from "../../../packages/protocol/src/index.ts";
import { loopbackPeer } from "./external-sessions.ts";
import type { LinearAccess } from "./project-integrations.ts";

export const TRIGGER_POLL_MS = 5 * 60_000;
const POLL_MAX_MS = 60 * 60_000, PAGE = 50, CHECKED_PULLS = 20;
export interface TriggerReader {
  github(endpoint: string, signal: AbortSignal): Promise<unknown>;
  checks(repository: string, sha: string, signal: AbortSignal): Promise<PrActivity["checks"]>;
  linear(signal: AbortSignal): Promise<LinearAccess>;
}
interface Host {
  snapshot(): Snapshot; now(): number; reader: TriggerReader; closed(): boolean; wake(): void;
  /** Keeps the new events and starts what may start. `baseline`: only remember them. Returns how many were new, or null when they can't wait. */
  admit(automationId: string, events: AutomationEvent[], baseline: boolean): number | null;
  problem(automationId: string, diagnostic: string | null): void;
}
type GithubSource = Extract<AutomationEventSource, { type: "github" }>;
const list = (value: unknown, label: string): Record<string, unknown>[] => {
  if (!Array.isArray(value)) throw new MoguriError("automation_events", `GitHub returned no valid ${label} list. Nothing was started.`, 502);
  return value.filter(isRecord);
};
const text = (value: unknown, limit: number) => typeof value === "string" ? value.slice(0, limit) : "";
const time = (value: unknown, now: number) => new Date(typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : now).toISOString();
const login = (value: unknown) => isRecord(value) && typeof value.login === "string" ? value.login.slice(0, 100) : null;
const labels = (value: Record<string, unknown>) => (Array.isArray(value.labels) ? value.labels : []).flatMap((label: unknown) => isRecord(label) && typeof label.name === "string" ? [label.name] : []);
const same = (a: string | null | undefined, b: string | undefined) => b === undefined || a?.toLowerCase() === b.toLowerCase();
const failedConclusions = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
/** Commits whose checks all ended, so a poll reads them once. */
export type SettledChecks = Map<string, string[]>;

/** Everything in a repository that currently counts as one of the chosen events. The caller drops what it already handled. */
export async function readGithubEvents(source: GithubSource, reader: TriggerReader, now: number, signal: AbortSignal, settled: SettledChecks = new Map()): Promise<AutomationEvent[]> {
  const wants = (kind: GithubSource["events"][number]) => source.events.includes(kind), base = `repos/${source.repository}`, events: AutomationEvent[] = [];
  const add = (kind: string, key: string, value: Record<string, unknown>, extra: Partial<AutomationEvent> = {}) => events.push({ id: `${kind}:${source.repository.toLowerCase()}:${key}`, source: "github", kind,
    title: text(value.title, 512), url: typeof value.html_url === "string" ? value.html_url.slice(0, 2048) : null, at: time(value.updated_at ?? value.created_at, now), repository: source.repository,
    number: Number.isSafeInteger(value.number) && Number(value.number) > 0 ? Number(value.number) : null, branch: null, sha: null, author: login(value.user), detail: "", ...extra });
  const failures = async (sha: string, value: Record<string, unknown>, extra: Partial<AutomationEvent>) => {
    let failed = settled.get(sha);
    if (!failed) {
      const checks = await reader.checks(source.repository, sha, signal);
      // One run per commit, once every check ended, so its chat sees all failures together.
      if (!checks.length || checks.some((check) => check.status !== "completed")) return;
      failed = checks.filter((check) => check.conclusion !== null && failedConclusions.has(check.conclusion)).map((check) => `${check.name}: ${check.conclusion}${check.url ? ` ${check.url}` : ""}`);
      settled.set(sha, failed);
      if (settled.size > 500) settled.delete(settled.keys().next().value!);
    }
    if (failed.length) add("check_failed", sha, value, { ...extra, sha, detail: failed.join("\n").slice(0, 4000) });
  };
  if (["pr_opened", "pr_updated", "check_failed", "review_requested"].some((kind) => source.events.includes(kind as never))) {
    const pulls = list(await reader.github(`${base}/pulls?state=open&sort=updated&direction=desc&per_page=${PAGE}`, signal), "pull request");
    let checked = 0;
    for (const pull of pulls) {
      const head = isRecord(pull.head) ? pull.head : {}, target = isRecord(pull.base) ? pull.base : {}, sha = typeof head.sha === "string" && /^[a-f0-9]{40}$/.test(head.sha) ? head.sha : null;
      if (!sha || !same(login(pull.user), source.author) || source.label !== undefined && !labels(pull).some((label) => same(label, source.label)) ||
        source.branch !== undefined && head.ref !== source.branch && target.ref !== source.branch) continue;
      const extra = { sha, branch: text(head.ref, 255) || null, detail: text(pull.body, 4000) };
      if (wants("pr_opened")) add("pr_opened", String(pull.number), pull, extra);
      if (wants("pr_updated")) add("pr_updated", `${pull.number}@${sha}`, pull, extra);
      if (wants("review_requested")) for (const reviewer of Array.isArray(pull.requested_reviewers) ? pull.requested_reviewers : []) {
        const name = login(reviewer);
        if (name && same(name, source.login)) add("review_requested", `${pull.number}:${name.toLowerCase()}`, pull, { ...extra, detail: `Requested from ${name}` });
      }
      if (wants("check_failed") && checked++ < CHECKED_PULLS) await failures(sha, pull, { branch: extra.branch });
    }
    if (wants("check_failed") && source.branch && source.label === undefined && source.author === undefined) {
      const commit = await reader.github(`${base}/commits/${encodeURIComponent(source.branch)}`, signal);
      if (!isRecord(commit) || typeof commit.sha !== "string" || !/^[a-f0-9]{40}$/.test(commit.sha)) throw new MoguriError("automation_events", `GitHub returned no valid commit for ${source.branch}. Nothing was started.`, 502);
      if (!events.some((event) => event.kind === "check_failed" && event.sha === commit.sha)) await failures(commit.sha,
        { title: text(isRecord(commit.commit) ? commit.commit.message : "", 512).split("\n")[0], html_url: commit.html_url, user: commit.author }, { branch: source.branch });
    }
  }
  if (wants("issue_assigned") || wants("issue_labeled")) {
    for (const issue of list(await reader.github(`${base}/issues?state=open&sort=updated&direction=desc&per_page=${PAGE}`, signal), "issue")) {
      if (issue.pull_request || !same(login(issue.user), source.author)) continue;
      const detail = text(issue.body, 4000), names = labels(issue);
      if (wants("issue_assigned") && (source.label === undefined || names.some((label) => same(label, source.label)))) for (const assignee of Array.isArray(issue.assignees) ? issue.assignees : []) {
        const name = login(assignee);
        if (name && same(name, source.login)) add("issue_assigned", `${issue.number}:${name.toLowerCase()}`, issue, { detail });
      }
      if (wants("issue_labeled")) for (const label of names.filter((value) => same(value, source.label))) add("issue_labeled", `${issue.number}:${label.toLowerCase()}`, issue, { detail });
    }
  }
  if (wants("review_comment")) for (const comment of list(await reader.github(`${base}/pulls/comments?sort=created&direction=desc&per_page=${PAGE}`, signal), "review comment")) {
    if (!same(login(comment.user), source.author)) continue;
    const number = Number(text(comment.pull_request_url, 2048).match(/\/pulls\/([1-9]\d*)$/)?.[1] ?? 0);
    add("review_comment", String(comment.id), { ...comment, title: text(comment.path, 512), ...(number ? { number } : {}) }, { detail: text(comment.body, 4000) });
  }
  // Oldest first, so several new events run in the order they happened.
  return events.sort((a, b) => a.at.localeCompare(b.at));
}
export async function readLinearEvents(source: Extract<AutomationEventSource, { type: "linear" }>, reader: TriggerReader, now: number, signal: AbortSignal): Promise<AutomationEvent[]> {
  const result = await (await reader.linear(signal)).request("query MoguriAssignedIssues { viewer { id assignedIssues(first: 50, orderBy: updatedAt, filter: { state: { type: { nin: [\"completed\", \"canceled\"] } } }) { nodes { id identifier title url description updatedAt team { key } creator { name } } } } }", {}, signal);
  const viewer = result.viewer;
  if (!isRecord(viewer) || typeof viewer.id !== "string" || !isRecord(viewer.assignedIssues) || !Array.isArray(viewer.assignedIssues.nodes)) throw new MoguriError("automation_events", "Linear returned no valid issue list. Nothing was started.", 502);
  return viewer.assignedIssues.nodes.filter(isRecord).filter((issue) => typeof issue.id === "string" && same(isRecord(issue.team) ? text(issue.team.key, 20) : null, source.team)).map((issue): AutomationEvent => ({
    id: `issue_assigned:${text(issue.id, 128)}:${text(viewer.id, 128)}`, source: "linear", kind: "issue_assigned", title: `${text(issue.identifier, 80)} ${text(issue.title, 400)}`.trim(),
    url: typeof issue.url === "string" && issue.url.startsWith("https://linear.app/") ? issue.url.slice(0, 2048) : null, at: time(issue.updatedAt, now), repository: null, number: null, branch: null, sha: null,
    author: isRecord(issue.creator) ? text(issue.creator.name, 100) || null : null, detail: text(issue.description, 4000),
  })).sort((a, b) => a.at.localeCompare(b.at));
}

/** Watches the sources of active event automations: polls GitHub and Linear, and listens on loopback for webhooks (D147). */
export class AutomationTriggers {
  private readonly polls = new Map<string, { key: string; at: number; failures: number }>();
  private readonly settled = new Map<string, SettledChecks>();
  private readonly polling = new Map<string, AbortController>();
  private readonly servers = new Map<number, Server>();
  private syncing: Promise<void> = Promise.resolve();
  private wanted = "";
  constructor(private readonly host: Host) {}
  private active() { return this.host.snapshot().automations.filter((automation) => automation.status === "active" && automation.schedule.kind === "event"); }
  private source(automation: Automation): AutomationEventSource | null { return automation.schedule.kind === "event" ? automation.schedule.source : null; }
  due(): number[] {
    return this.active().flatMap((automation) => {
      const source = this.source(automation)!;
      if (source.type === "webhook" || this.polling.has(automation.id)) return [];
      const key = `${automation.anchorAt}`, known = this.polls.get(automation.id);
      return [known?.key === key ? known.at : 0];
    });
  }
  fire(): void {
    const now = this.host.now();
    for (const automation of this.active()) {
      const source = this.source(automation)!, key = `${automation.anchorAt}`, known = this.polls.get(automation.id);
      if (source.type === "webhook" || this.polling.has(automation.id) || known?.key === key && known.at > now) continue;
      void this.poll(automation, source, key, known?.key === key ? known.failures : 0);
    }
  }
  private async poll(automation: Automation, source: Exclude<AutomationEventSource, { type: "webhook" }>, key: string, failures: number): Promise<void> {
    const abort = new AbortController(), { id } = automation;
    this.polling.set(id, abort);
    let next = { key, at: this.host.now() + TRIGGER_POLL_MS, failures: 0 };
    try {
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]), settled = this.settled.get(id) ?? new Map<string, string[]>();
      this.settled.set(id, settled);
      const events = source.type === "github" ? await readGithubEvents(source, this.host.reader, this.host.now(), signal, settled) : await readLinearEvents(source, this.host.reader, this.host.now(), signal);
      const current = this.active().find((value) => value.id === id);
      if (this.host.closed() || current?.anchorAt !== automation.anchorAt || JSON.stringify(current.schedule) !== JSON.stringify(automation.schedule)) return;
      this.host.admit(id, events, !current.events);
      this.host.problem(id, null);
    } catch (error) {
      if (this.host.closed() || abort.signal.aborted) return;
      next = { key, at: this.host.now() + Math.min(POLL_MAX_MS, TRIGGER_POLL_MS * 2 ** Math.min(failures, 4)), failures: failures + 1 };
      const message = error instanceof MoguriError ? error.message : "The events could not be read.";
      console.error(`Automation "${automation.name}" could not check for events:`, error instanceof Error ? error.message : error);
      this.host.problem(id, `The last check for events failed: ${message}`.slice(0, 4000));
    } finally {
      this.polls.set(id, next); this.polling.delete(id);
      if (!this.host.closed()) this.host.wake();
    }
  }
  /** Opens and closes webhook ports to match the active automations. */
  changed(): void {
    const automations = this.active(), ids = new Set(automations.map((automation) => automation.id));
    for (const map of [this.polls, this.settled]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
    for (const [id, abort] of this.polling) if (!ids.has(id)) abort.abort();
    const ports = [...new Set(automations.flatMap((automation) => { const source = this.source(automation)!; return source.type === "webhook" ? [source.port] : []; }))].sort((a, b) => a - b), wanted = ports.join();
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    this.syncing = this.syncing.then(() => this.listen(new Set(ports))).catch((error: unknown) => console.error("Webhook listeners could not be updated:", error instanceof Error ? error.message : error));
  }
  private async listen(ports: Set<number>): Promise<void> {
    for (const [port, server] of this.servers) if (!ports.has(port)) { this.servers.delete(port); await this.stop(server); }
    for (const port of ports) {
      if (this.servers.has(port) || this.host.closed()) continue;
      const server = createServer((request, response) => { void this.receive(request, response, port); });
      server.requestTimeout = 10_000; server.headersTimeout = 5_000; server.maxHeadersCount = 64;
      let diagnostic: string | null = null;
      try {
        await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
        server.on("error", (error) => console.error(`The webhook listener on port ${port} failed:`, error.message));
        this.servers.set(port, server);
      } catch (error) {
        diagnostic = error instanceof Error && "code" in error && error.code === "EADDRINUSE" ? `Port ${port} on this computer is already in use, so this webhook can't be called. Choose another port; none was tried.` :
          `The webhook port ${port} could not be opened: ${error instanceof Error ? error.message : "unknown error"}`;
        console.error(diagnostic);
      }
      for (const automation of this.active()) { const source = this.source(automation)!; if (source.type === "webhook" && source.port === port) this.host.problem(automation.id, diagnostic); }
    }
  }
  private stop(server: Server): Promise<void> { return new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); }
  /** One call. Only a loopback peer with the exact Host, no browser origin, JSON and the automation's own secret gets past the checks. */
  private async receive(request: IncomingMessage, response: ServerResponse, port: number): Promise<void> {
    const end = (status: number, body: Record<string, unknown>) => {
      if (response.writableEnded || response.destroyed) return;
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(status >= 400 ? { Connection: "close" } : {}) });
      response.end(JSON.stringify(body));
    };
    try {
      if (!loopbackPeer(request.socket.remoteAddress) || request.headers.host !== `127.0.0.1:${port}` && request.headers.host !== `localhost:${port}` ||
        request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined) return end(403, { error: "Only programs on this computer may call this address." });
      const id = request.method === "POST" && request.url?.startsWith(AUTOMATION_WEBHOOK_PATH) ? request.url.slice(AUTOMATION_WEBHOOK_PATH.length) : "";
      const automation = this.active().find((value) => value.id === id), source = automation ? this.source(automation) : null;
      const given = createHash("sha256").update(/^Bearer (.{1,512})$/.exec(request.headers.authorization ?? "")?.[1] ?? "").digest();
      // An unknown automation and a wrong secret look the same from outside.
      if (source?.type !== "webhook" || source.port !== port || !timingSafeEqual(given, Buffer.from(source.secretDigest, "hex"))) return end(401, { error: "Unknown webhook or wrong secret." });
      if (!request.headers["content-type"]?.startsWith("application/json")) return end(415, { error: "Send JSON." });
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of request) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        bytes += data.length;
        if (bytes > AUTOMATION_WEBHOOK_BODY_BYTES) return end(413, { error: "The body is larger than 64 KB." });
        chunks.push(data);
      }
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return end(400, { error: "The body is not valid JSON." }); }
      const field = (name: string) => isRecord(body) && typeof body[name] === "string" ? body[name] as string : "";
      const header = request.headers["x-moguri-event-id"] ?? request.headers["x-github-delivery"], detail = JSON.stringify(body);
      const event: AutomationEvent = { id: `webhook:${id}:${(typeof header === "string" && header || field("id") || randomUUID()).slice(0, 256)}`, source: "webhook", kind: "webhook", title: field("title").slice(0, 512), url: field("url").slice(0, 2048) || null,
        at: new Date(this.host.now()).toISOString(), repository: null, number: null, branch: null, sha: null, author: null, detail: detail.length > 4000 ? `${detail.slice(0, 3980)} (cut)` : detail };
      const added = this.host.admit(id, [event], false);
      return added === null ? end(429, { error: "Too many events are waiting. Try again later." }) : end(added ? 202 : 200, { accepted: added > 0, duplicate: added === 0 });
    } catch (error) {
      console.error("A webhook call failed:", error instanceof Error ? error.message : "unknown error");
      end(500, { error: "The event was not kept. Moguri's log has the reason." });
    }
  }
  async close(): Promise<void> {
    for (const abort of this.polling.values()) abort.abort();
    await this.syncing;
    const servers = [...this.servers.values()]; this.servers.clear();
    await Promise.all(servers.map((server) => this.stop(server)));
  }
}
