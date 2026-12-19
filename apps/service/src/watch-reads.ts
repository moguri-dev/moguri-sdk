import { MoguriError, watchConclusion, watchVerdict, WATCH_LIMITS, type SessionWatch, type WatchItem, type WatchResult } from "../../../packages/protocol/src/index.ts";
import type { ProjectIntegrations } from "./project-integrations.ts";

export type WatchAccess = "public" | "gh-cli";
/** One successful read. `result` is set only when GitHub itself reported the end; a failed read throws and is never a result. */
export interface WatchReading {
  finished: number; total: number; failing: string[]; url: string | null;
  result: Omit<WatchResult, "at"> | null;
  /** The commit has no checks yet. The runtime decides when that is the answer. */
  empty?: Omit<WatchResult, "at">;
}
type Reader = Pick<ProjectIntegrations, "githubRequest" | "headChecks">;
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const invalid = (what: string) => new MoguriError("watch_response", `GitHub returned an invalid ${what}. No result was inferred.`, 502);
const github = (value: unknown): string | null => typeof value === "string" && value.startsWith("https://github.com/") && value.length <= 2048 ? value : null;
const text = (value: unknown, limit: number): string | null => typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : null;
const bad = new Set(["failure", "startup_failure", "action_required", "timed_out"]);

function settle(items: WatchItem[], running: number, page: { sha: string | null; title: string | null; url: string | null }, verdict = watchVerdict(items)): WatchReading {
  const failing = items.filter((item) => bad.has(item.conclusion)).map((item) => item.name);
  // Failures lead, so a bounded list never hides them.
  const ordered = [...items].sort((a, b) => Number(a.conclusion === "success") - Number(b.conclusion === "success") || Number(bad.has(b.conclusion)) - Number(bad.has(a.conclusion)) || a.name.localeCompare(b.name));
  return { finished: items.length, total: items.length + running, failing: failing.slice(0, 20), url: page.url,
    result: running ? null : { verdict, ...page, items: ordered.slice(0, WATCH_LIMITS.items), total: items.length } };
}

async function readChecks(reader: Reader, target: Extract<SessionWatch["target"], { kind: "checks" }>, access: WatchAccess, root: string | null, signal: AbortSignal): Promise<WatchReading> {
  const base = `repos/${target.repository}`;
  let sha = target.sha, title: string | null = null, url: string;
  if (target.number !== null) {
    const pull = await reader.githubRequest(`${base}/pulls/${target.number}`, access, root, signal);
    if (!isObject(pull) || pull.number !== target.number || !isObject(pull.head) || typeof pull.head.sha !== "string" || !/^[a-f0-9]{40}$/.test(pull.head.sha)) throw invalid("pull request");
    sha = pull.head.sha; title = text(pull.title, 300); url = `${github(pull.html_url) ?? `https://github.com/${target.repository}/pull/${target.number}`}/checks`;
    if (pull.state === "closed" && pull.merged !== true) return { finished: 0, total: 0, failing: [], url, result: { verdict: "closed", title, sha, url, items: [], total: 0 } };
  } else url = `https://github.com/${target.repository}/commit/${sha}/checks`;
  const [checks, runs] = await Promise.all([reader.headChecks(base, sha!, access, root, signal, 5),
    reader.githubRequest(`${base}/actions/runs?head_sha=${sha}&per_page=100`, access, root, signal)]);
  if (!isObject(runs) || !Array.isArray(runs.workflow_runs)) throw invalid("workflow run list");
  const listed = new Set(checks.flatMap((check) => check.runId ?? [])), items: WatchItem[] = [];
  let running = 0;
  for (const check of checks) {
    if (check.status !== "completed") running++;
    else items.push({ name: check.name.slice(0, 255) || "(unnamed check)", conclusion: watchConclusion(check.conclusion), url: check.url ?? null });
  }
  // Newest first: a run that a later run of the same workflow replaced no longer says anything about this commit.
  const latest = new Set<string>();
  for (const run of runs.workflow_runs) {
    if (!isObject(run) || run.head_sha !== sha) continue;
    const workflow = `${String(run.workflow_id)} ${String(run.event)}`, replaced = latest.has(workflow);
    latest.add(workflow);
    // A job that waits for another has no check yet, so a workflow still running means more checks may come.
    if (run.status !== "completed") { if (!running) running++; continue; }
    // A run that never started a job (an invalid workflow file, a run waiting for approval) reports only here.
    if (!replaced && typeof run.id === "number" && !listed.has(run.id) && ["startup_failure", "action_required", "failure", "cancelled", "timed_out"].includes(String(run.conclusion))) {
      items.push({ name: `${text(run.name, 240) ?? "Workflow"} (run)`, conclusion: watchConclusion(run.conclusion), url: github(run.html_url) });
    }
  }
  const page = { sha: sha!, title, url };
  if (!items.length && !running) return { finished: 0, total: 0, failing: [], url, result: null, empty: { verdict: "none", ...page, items: [], total: 0 } };
  return settle(items, running, page);
}

async function readRun(reader: Reader, target: Extract<SessionWatch["target"], { kind: "run" }>, access: WatchAccess, root: string | null, signal: AbortSignal): Promise<WatchReading> {
  const base = `repos/${target.repository}/actions/runs/${target.runId}`, run = await reader.githubRequest(base, access, root, signal);
  if (!isObject(run) || run.id !== target.runId || typeof run.status !== "string") throw invalid("workflow run");
  const jobs: unknown[] = [];
  let total = Infinity;
  for (let page = 1; page <= 5 && jobs.length < total; page++) {
    const value = await reader.githubRequest(`${base}/jobs?filter=latest&per_page=100${page > 1 ? `&page=${page}` : ""}`, access, root, signal);
    if (!isObject(value) || !Array.isArray(value.jobs)) throw invalid("job list");
    if (!value.jobs.length) break;
    jobs.push(...value.jobs); total = typeof value.total_count === "number" ? value.total_count : jobs.length;
  }
  const items: WatchItem[] = [], known = jobs.filter(isObject);
  for (const job of known) if (job.status === "completed") items.push({ name: text(job.name, 255) ?? "(unnamed job)", conclusion: watchConclusion(job.conclusion), url: github(job.html_url) });
  const done = run.status === "completed", own = watchConclusion(run.conclusion), open = known.length - items.length;
  // The run's own conclusion decides: it knows about jobs that were allowed to fail.
  const verdict = own === "success" || own === "neutral" ? "passed" : watchVerdict([{ conclusion: own }]);
  return settle(items, done ? 0 : Math.max(1, open), { sha: typeof run.head_sha === "string" && /^[a-f0-9]{40}$/.test(run.head_sha) ? run.head_sha : null,
    title: text(run.display_title, 300) ?? text(run.name, 300), url: github(run.html_url) }, verdict);
}

async function readRelease(reader: Reader, target: Extract<SessionWatch["target"], { kind: "release" }>, access: WatchAccess, root: string | null, signal: AbortSignal): Promise<WatchReading> {
  const values = await reader.githubRequest(`repos/${target.repository}/releases?per_page=50`, access, root, signal);
  if (!Array.isArray(values)) throw invalid("release list");
  const release = values.filter(isObject).find((value) => value.draft === false && typeof value.published_at === "string" &&
    (target.tag === null ? Date.parse(value.published_at) > Date.parse(target.after) : value.tag_name === target.tag));
  if (!release) return { finished: 0, total: 0, failing: [], url: null, result: null };
  const url = github(release.html_url), name = text(release.name, 200), tag = text(release.tag_name, 255);
  return { finished: 1, total: 1, failing: [], url, result: { verdict: "published", sha: null, title: name && tag && !name.includes(tag) ? `${name} (${tag})`.slice(0, 300) : name ?? tag, url, items: [], total: 0 } };
}

export function readWatch(reader: Reader, target: Exclude<SessionWatch["target"], { kind: "timer" }>, access: WatchAccess, root: string | null, signal: AbortSignal): Promise<WatchReading> {
  return target.kind === "checks" ? readChecks(reader, target, access, root, signal) : target.kind === "run" ? readRun(reader, target, access, root, signal) : readRelease(reader, target, access, root, signal);
}
