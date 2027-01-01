import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { constants, homedir, hostname, release, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_HARNESSES, DIAGNOSTICS_SECTIONS, HOSTED_PROVIDER_IDS, MOGURI_REPOSITORIES, MoguriDiagnosticsInputSchema, MoguriGithubInputSchema, MoguriReportInputSchema, PROTOCOL_VERSION, SDK_BUILD, agentHarnessOf, gitPushMethod, isRecord, parse,
  type AgentHarness, type AskMoguriQuery, type AskMoguriResponse, type AskMoguriTool, type DiagnosticsSection, type FailureCount, type FailureReason, type MoguriDiagnostics, type MoguriReportDraft, type MoguriReportInput,
  type ProjectSettings, type Snapshot, type StoredEvent } from "../../../packages/protocol/src/index.ts";
import { readMoguriGithub } from "./moguri-github.ts";
import type { EventStore } from "./store.ts";


const WINDOW_DAYS = 7, STALE_MINUTES = 10, LOG_TAIL = 256 * 1024;
interface Host {
  store: EventStore; stateDir: string; reference?: string;
  snapshot(): Snapshot; events(): StoredEvent[]; projectValues(projectId: string): ProjectSettings;
  harnessVersion(harness: AgentHarness): string | null; now?(): number; fetch?: typeof fetch;
}

/**
 * Identifiers that Moguri's own code defines, read once from the running code. Error codes, job kinds and log codes are reported only when they
 * are in this list, so text that came from a user, a repository or a provider can never pass as one.
 */
let vocabulary: { codes: Set<string>; kinds: Set<string> } | undefined;
function ownIdentifiers() {
  if (vocabulary) return vocabulary;
  const self = fileURLToPath(import.meta.url), codes = new Set<string>(Object.keys(constants.errno)), kinds = new Set<string>();
  const folders = self.endsWith(".ts") ? [dirname(self), join(dirname(self), "../../../packages/protocol/src")] : [];
  const files = folders.length ? folders.flatMap((folder) => readdirSync(folder).filter((name) => name.endsWith(".ts")).map((name) => join(folder, name))) : [self];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const [, code] of source.matchAll(/Error\d*\(\s*"([a-z][a-z0-9_]{2,63})"/g)) codes.add(code!);
    for (const [, kind] of source.matchAll(/"([a-z][a-z0-9]*(?:[._-][a-z0-9]+)+)"/g)) kinds.add(kind!);
  }
  return vocabulary = { codes, kinds };
}
const ownCode = (value: string | undefined) => value && (ownIdentifiers().codes.has(value) || ownIdentifiers().kinds.has(value)) ? value : "other";

const REASONS: [FailureReason, RegExp][] = [
  ["usage_limit", /usage limit|quota|credit balance|billing|insufficient.funds/i], ["rate_limit", /rate.?limit|too many requests|\b429\b|overloaded/i],
  ["sign_in", /sign.?in|log.?in|authenticat|unauthori[sz]ed|\b401\b|api key|token (?:expired|invalid)|credential/i], ["context_size", /context (?:window|length|size)|too long|maximum.*tokens/i],
  ["timeout", /tim(?:ed|e).?out|deadline/i], ["network", /network|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket|offline|\b50[234]\b/i], ["disk", /ENOSPC|disk|no space/i],
  ["permission", /permission|denied|not allowed|\b403\b|EACCES|EPERM/i], ["not_found", /not found|no longer exists|missing|ENOENT|\b404\b/i],
  ["conflict", /conflict|stale|changed (?:after|during|since)|\b409\b/i], ["process_exit", /exit(?:ed)?\b|crash|signal|SIG[A-Z]+/i],
];
/** A fixed category; the text itself never leaves this function. */
const failureReason = (text: string | null | undefined): FailureReason => REASONS.find(([, pattern]) => pattern.test(text ?? ""))?.[0] ?? "other";

class Counter {
  private readonly entries = new Map<string, FailureCount>();
  add(code: string, at: string, reason?: FailureReason) {
    const key = `${code}:${reason ?? ""}`, entry = this.entries.get(key);
    if (!entry) this.entries.set(key, { code, ...(reason ? { reason } : {}), count: 1, lastAt: at });
    else { entry.count++; if (at > entry.lastAt) entry.lastAt = at; }
  }
  top(): FailureCount[] { return [...this.entries.values()].sort((a, b) => b.count - a.count || a.code.localeCompare(b.code)).slice(0, 12); }
}
const version = (value: string | null | undefined) => value?.match(/\d+\.\d+(?:\.\d+)?/)?.[0];
const mib = (bytes: number) => Math.round(bytes / 1024 ** 2 * 10) / 10;

/** D108. What an Ask Moguri chat can look up: read-only, bounded, and free of user data at the source. */
export class AskMoguri {
  constructor(private readonly host: Host) {}
  private get now() { return this.host.now?.() ?? Date.now(); }
  async query(query: AskMoguriQuery): Promise<AskMoguriResponse> {
    return query.type === "moguri.diagnostics" ? { type: query.type, diagnostics: await this.diagnostics(query.sections) } : { type: query.type, draft: await this.report(query.report) };
  }
  async run(tool: AskMoguriTool, args: unknown, signal: AbortSignal): Promise<string> {
    if (tool === "moguri_github") return JSON.stringify(await readMoguriGithub(parse(MoguriGithubInputSchema, args), signal, this.host.fetch));
    return JSON.stringify(tool === "moguri_diagnostics" ? await this.diagnostics(parse(MoguriDiagnosticsInputSchema, args).sections) :
      { draft: await this.report(parse(MoguriReportInputSchema, args)), next: "The user sees this draft in Moguri, can edit it, and decides whether to open it on GitHub. Nothing was sent." });
  }
  async diagnostics(sections: readonly DiagnosticsSection[] = DIAGNOSTICS_SECTIONS): Promise<MoguriDiagnostics> {
    const snapshot = this.host.snapshot(), wanted = new Set(sections);
    return {
      collectedAt: new Date(this.now).toISOString(),
      ...(wanted.has("versions") ? { versions: this.versions() } : {}),
      ...(wanted.has("service") ? { service: this.service(snapshot) } : {}),
      ...(wanted.has("store") ? { store: await this.storeHealth() } : {}),
      ...(wanted.has("failures") ? { failures: this.failures(snapshot) } : {}),
      ...(wanted.has("sessions") ? { sessions: this.sessions(snapshot) } : {}),
      ...(wanted.has("providers") ? { providers: this.providers(snapshot) } : {}),
      ...(wanted.has("setup") ? { setup: this.setup(snapshot) } : {}),
    };
  }
  private versions(): NonNullable<MoguriDiagnostics["versions"]> {
    let moguri: string | null = null;
    try { moguri = this.host.reference ? readFileSync(join(this.host.reference, "VERSION"), "utf8").trim().match(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]{1,60})?$/)?.[0] ?? null : null; }
    catch (error) { console.error("The bundled Moguri version could not be read:", error instanceof Error && "code" in error ? String(error.code) : "version"); }
    return { moguri, sdk: SDK_BUILD.version, commit: SDK_BUILD.commit, protocol: PROTOCOL_VERSION, node: process.versions.node, os: process.platform, osRelease: release(), arch: process.arch };
  }
  private log(): { bytes: number; lines: string[] } {
    let file: number;
    try { file = openSync(join(this.host.stateDir, "service.log"), "r"); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return { bytes: 0, lines: [] }; throw error; }
    try {
      const bytes = fstatSync(file).size, length = Math.min(bytes, LOG_TAIL), buffer = Buffer.alloc(length);
      const read = readSync(file, buffer, 0, length, bytes - length), lines = buffer.toString("utf8", 0, read).split("\n");
      return { bytes, lines: bytes > length ? lines.slice(1) : lines };
    } finally { closeSync(file); }
  }
  private service(snapshot: Snapshot): NonNullable<MoguriDiagnostics["service"]> {
    const log = this.log();
    return { uptimeMinutes: Math.round(process.uptime() / 60), memoryMiB: Math.round(process.memoryUsage().rss / 1024 ** 2),
      startsInLog: log.lines.filter((line) => line.includes("Moguri service ready on loopback")).length, logKiB: Math.round(log.bytes / 1024),
      environments: snapshot.capabilities.map(({ env, ready }) => ({ env, ready })) };
  }
  private async storeHealth(): Promise<NonNullable<MoguriDiagnostics["store"]>> {
    const { store, stateDir } = this.host, health = store.historyHealth(), disk = await statfs(stateDir).catch(() => null);
    const freeDiskGiB = disk ? Math.round(disk.bavail * disk.bsize / 1024 ** 3 * 10) / 10 : null;
    return { sizeMiB: mib(health.bytes), events: health.events, schema: Number(store.db.prepare("PRAGMA user_version").get()?.user_version),
      walMiB: mib(statSync(`${store.path}-wal`, { throwIfNoEntry: false })?.size ?? 0), freeDiskGiB, largestTypes: health.types.slice(0, 8) };
  }
  private failures(snapshot: Snapshot): NonNullable<MoguriDiagnostics["failures"]> {
    const since = new Date(this.now - WINDOW_DAYS * 86_400_000).toISOString();
    const tools = new Counter(), turns = new Counter(), models = new Counter(), jobs = new Counter(), log = new Counter();
    const kinds = new Map(snapshot.jobs.map((job) => [job.id, job.kind])), events = this.host.events();
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]!;
      if (event.timestamp < since) break;
      if (event.event_type === "tool.completed" && event.payload.isError) tools.add(ownCode(event.payload.errorCode), event.timestamp, event.payload.errorCode ? undefined : failureReason(event.payload.text.slice(0, 2000)));
      else if (event.event_type === "turn.finished" && (event.payload.outcome === "failed" || event.payload.outcome === "partial")) turns.add(event.payload.outcome, event.timestamp, failureReason(event.payload.diagnostic));
      else if (event.event_type === "job.finished" && (event.payload.status === "failed" || event.payload.status === "partial")) jobs.add(ownCode(kinds.get(event.payload.jobId)), event.timestamp, failureReason(event.payload.error));
    }
    for (const failure of snapshot.modelFailures) if (failure.updatedAt >= since) models.add(failure.status, failure.updatedAt, failureReason(failure.diagnostic));
    const { codes } = ownIdentifiers();
    for (const line of this.log().lines) {
      const at = line.match(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z/)?.[0];
      if (at && at >= since) for (const code of new Set(line.match(/\b(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|E[A-Z]{3,})\b/g) ?? [])) if (codes.has(code)) log.add(code, at);
    }
    return { tools: tools.top(), turns: turns.top(), models: models.top(), jobs: jobs.top(), log: log.top() };
  }
  private sessions(snapshot: Snapshot): NonNullable<MoguriDiagnostics["sessions"]> {
    const open = snapshot.sessions.filter((session) => session.status !== "archived"), byStatus: Record<string, number> = {};
    for (const session of snapshot.sessions) byStatus[session.status] = (byStatus[session.status] ?? 0) + 1;
    const minutes = (session: { updatedAt: string }) => Math.max(0, Math.round((this.now - Date.parse(session.updatedAt)) / 60_000));
    const queue = open.flatMap((session) => session.queue);
    return { total: snapshot.sessions.length, byStatus, running: byStatus.running ?? 0, queuedPrompts: queue.filter((item) => !item.held).length, heldPrompts: queue.filter((item) => item.held).length,
      waitingApproval: open.filter((session) => session.pendingApproval).length, waitingAnswer: open.filter((session) => session.pendingQuestionId).length, interrupted: open.filter((session) => session.interruption).length,
      blocked: snapshot.blockedSessions.length, runningJobs: snapshot.jobs.filter((job) => job.status === "running").length,
      attention: open.filter((session) => ["waiting_input", "failed", "partial", "stopping"].includes(session.status) || session.status === "running" && minutes(session) >= STALE_MINUTES)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10).map((session) => ({ id: session.id.slice(0, 8), status: session.status, env: session.controls.env, mode: session.mode,
          harness: agentHarnessOf(session.controls.modelId) ?? "moguri", minutesSinceUpdate: minutes(session), ...(session.lastError ? { reason: failureReason(session.lastError) } : {}) })) };
  }
  private providers(snapshot: Snapshot): NonNullable<MoguriDiagnostics["providers"]> {
    const known = new Set<string>(["copilot", ...HOSTED_PROVIDER_IDS, ...AGENT_HARNESSES]), unnamed = new Map<string, number>();
    return (snapshot.provider.catalogue?.providers ?? []).slice(0, 40).map((provider) => {
      // A local or remote model endpoint carries the name and address the user gave it, so only its kind and a number are reported.
      const number = (unnamed.get(provider.scope) ?? 0) + 1;
      if (!known.has(provider.id)) unnamed.set(provider.scope, number);
      const harness = AGENT_HARNESSES.find((name) => name === provider.id), installed = harness ? version(this.host.harnessVersion(harness)) : undefined;
      return { id: known.has(provider.id) ? provider.id : `${provider.scope}-${number}`, kind: provider.scope, enabled: provider.enabled, status: provider.status,
        models: snapshot.provider.models.filter((model) => model.providerId === provider.id).length, ...(installed ? { version: installed } : {}),
        ...(provider.diagnostic && provider.status !== "connected" ? { reason: failureReason(provider.diagnostic) } : {}) };
    });
  }
  private setup(snapshot: Snapshot): NonNullable<MoguriDiagnostics["setup"]> {
    const values = snapshot.settings.values;
    return { projects: snapshot.projects.length, pushMethod: gitPushMethod(values), projectPushOverrides: snapshot.projects.filter((project) => this.host.projectValues(project.id).repo.pushMethod).length,
      userGuidance: Boolean(values.instructions.trim() || Object.values(values.guidance ?? {}).some((value) => value.trim())), memory: values.memory.enabled,
      enabledSkills: snapshot.registry.filter((entry) => entry.kind === "skill" && entry.enabled).length, skillSources: values.skillSources?.filter((source) => source.enabled).length ?? 0,
      mcpServers: values.mcpServers.length, budgetLimit: Boolean(snapshot.budgetPolicy.limit), automations: snapshot.automations.length,
      unpricedModelCalls: snapshot.budgetEntries.filter((entry) => entry.estimatedUsdMicros === null).length,
      improvementProposals: values.evolution.enabled, waitingProposals: snapshot.proposals.filter((proposal) => proposal.status === "pending").length,
      waitingConfiguration: snapshot.configurationProposals.filter((proposal) => proposal.status === "pending").length,
      defaultPermission: values.permissions.defaultDecision ?? "ask", deniedToolRules: values.permissions.tools.filter((rule) => rule.decision === "deny").length };
  }

  /** The facts come from the service; the words come from the model or the user, with every private value the service knows replaced. */
  async report(input: MoguriReportInput): Promise<MoguriReportDraft> {
    const scrub = reportScrubber(this.host.snapshot(), this.host.stateDir), facts = await this.diagnostics(["versions", "failures", "sessions", "providers"]);
    const versions = facts.versions!, sessions = facts.sessions!, providers = facts.providers!, named = (entry: { reason?: FailureReason }) => entry.reason && entry.reason !== "other" ? ` (${entry.reason})` : "";
    const counts = new Map<string, number>();
    for (const entry of Object.values(facts.failures!).flat().sort((a, b) => b.lastAt.localeCompare(a.lastAt))) {
      const label = `${entry.code}${named(entry)}`;
      if (label !== "other") counts.set(label, Math.max(entry.count, counts.get(label) ?? 0));
    }
    const codes = [...counts].slice(0, 12).map(([label, count]) => `${label} x${count}`);
    const connected = providers.filter((provider) => provider.status === "connected").map((provider) => `${provider.id}${provider.version ? ` ${provider.version}` : ""}`);
    const failing = providers.filter((provider) => provider.enabled && provider.status === "error").map((provider) => `${provider.id}${named(provider)}`);
    const body = [
      "## What happened", scrub.text(input.happened), "## What should happen", scrub.text(input.expected),
      ...(input.steps ? ["## Steps to reproduce", input.steps.map((step, index) => `${index + 1}. ${scrub.text(step).replace(/\s+/g, " ")}`).join("\n")] : []),
      "## Moguri", [
        `- Moguri ${versions.moguri ?? "version unknown"}, SDK ${versions.sdk}${versions.commit ? ` (${versions.commit.slice(0, 12)})` : ""}, protocol ${versions.protocol}`,
        `- ${versions.os} ${versions.osRelease} ${versions.arch}, Node ${versions.node}`,
        `- Sessions: ${sessions.total}, running ${sessions.running}, queued prompts ${sessions.queuedPrompts}, waiting ${sessions.waitingApproval + sessions.waitingAnswer}, blocked ${sessions.blocked}`,
        ...(connected.length ? [`- Connected providers: ${connected.join(", ")}`] : []), ...(failing.length ? [`- Providers with errors: ${failing.join(", ")}`] : []),
        `- Failures in the last ${WINDOW_DAYS} days: ${codes.length ? codes.join(", ") : "none recorded"}`,
      ].join("\n"),
    ].join("\n\n");
    return { repository: input.repository, title: scrub.text(input.title).replace(/\s+/g, " ").trim(), body, redacted: scrub.count() };
  }
}

const PUBLIC_WORDS = new Set(["moguri-dev", ...MOGURI_REPOSITORIES, "default", "main", "master", "github", "gitlab", "local", "remote", "sandbox", "localhost", "project", "projects", "workspace", "user", "users", "home",
  "ask moguri", "new task", "group chat", "untitled", "true", "false", "null", "github.com", "gitlab.com"]);
const PERSONAL_KEYS = new Set(["name", "path", "root", "repository", "repo", "account", "accountId", "accountName", "login", "owner", "org", "organization", "team", "label", "title", "alias", "host", "hostname", "user", "userName", "nickname", "email",
  "url", "baseUrl", "prUrl", "workItemUrl", "directory", "branch", "stateDir", "workspaceName", "viewer"]);
/** Collects every name, path and address kept under a personal key of the given records. */
function personalValues(value: unknown, found: Set<string>, personal = false, depth = 0): void {
  if (typeof value === "string") { if (personal && value.length <= 4096) found.add(value); return; }
  if (depth > 12) return;
  if (Array.isArray(value)) { for (const entry of value) personalValues(entry, found, personal, depth + 1); return; }
  if (isRecord(value)) for (const [key, entry] of Object.entries(value)) personalValues(entry, found, PERSONAL_KEYS.has(key), depth + 1);
}
/** Whole secrets, links and addresses go first, so a known name inside one can't leave the rest of it behind. */
const WHOLE: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[secret]"],
  [/\b(?:gh[a-z]_|github_pat_|glpat-|xox[a-z]-|sk-|pk-|rk_|lin_api_|AKIA|ASIA|AIza|ya29\.|npm_|hf_|eyJ)[A-Za-z0-9_.-]{8,}/g, "[secret]"],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=_.-]{8,}/g, "[secret]"],
  [/\b(?:token|password|passwd|secret|api[_ -]?key)\s*[:=]\s*["']?[^\s"',;]+/gi, "[secret]"],
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"')]+/gi, "[link]"],
  [/\b(?:git|ssh)@[^\s:]+:[^\s]+/g, "[link]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "[email]"],
];
/** What remains after the known names, some of which are paths with spaces, are gone. */
const REST: [RegExp, string][] = [
  [/(?:~|\/(?:Users|home|root|private|tmp|var|Volumes|opt|mnt|srv|etc)\b|\b[A-Za-z]:(?=\\))(?:[\\/](?:[^\s"'`<>|,;:()\\/]|\\ )+)+/g, "[path]"],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[address]"],
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, "[secret]"],
];
const OWN_LINK = new RegExp(`^https://github\\.com/moguri-dev/(?:${MOGURI_REPOSITORIES.join("|")})(?:/|$)`);
/** Replaces secrets, addresses, paths and every name this installation knows. The user still reads and edits the text before anything is sent. */
function reportScrubber(snapshot: Snapshot, stateDir: string): { text(value: string): string; count(): number } {
  const found = new Set<string>([homedir(), hostname(), hostname().split(".")[0]!, stateDir]);
  try { found.add(userInfo().username); } catch { /* This account has no name to hide. */ }
  const { settings, projects, projectFolders, sessions, githubOperations, linearOperations, myWorkSources, managedWorkspaces, changeSets, registry, personas, automations, profile } = snapshot;
  personalValues({ settings: settings.values, projects, projectFolders, githubOperations, linearOperations, myWorkSources, managedWorkspaces, changeSets, registry, personas, automations, profile }, found);
  for (const session of sessions) personalValues({ title: session.title, root: session.homeRoot?.root, repositories: session.repositories, groupRoot: session.groupRoot, url: [session.prUrl, session.workItemUrl, session.browserUrl] }, found);
  for (const value of [...found]) {
    if (/^(?:\/|[A-Za-z]:\\)/.test(value)) { found.add(basename(value)); if (dirname(value).split(/[\\/]/).length > 3) found.add(dirname(value)); }
    if (/^https?:\/\//.test(value) && URL.canParse(value)) found.add(new URL(value).hostname);
    const repository = value.match(/^([\w.-]+)\/([\w.-]+)$/) ?? value.match(/^https?:\/\/[^/]+\/([\w.-]+)\/([\w.-]+)/);
    if (repository) { found.add(repository[1]!); found.add(repository[2]!.replace(/\.git$/, "")); }
    const account = value.match(/^([A-Za-z0-9][A-Za-z0-9-]*):\d+$/);
    if (account) found.add(account[1]!);
  }
  const names = [...found].map((value) => value.trim()).filter((value) => value.length >= 3 && !PUBLIC_WORDS.has(value.toLowerCase()) && !/^\d+$/.test(value)).sort((a, b) => b.length - a.length);
  const known = names.length ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/(?<=[\p{L}\p{N}])[-_ ](?=[\p{L}\p{N}])/gu, "[-_ ]")).join("|")})(?![\\p{L}\\p{N}])`, "giu") : null;
  let replaced = 0;
  const hide = (text: string, patterns: [RegExp, string][]) => patterns.reduce((current, [pattern, label]) => current.replace(pattern, (match) => {
    if (label === "[link]" && OWN_LINK.test(match)) return match;
    replaced++; return label;
  }), text);
  return {
    text: (value) => hide(hide(hide(value, WHOLE), known ? [[known, "[private]"]] : []), REST),
    count: () => replaced,
  };
}
