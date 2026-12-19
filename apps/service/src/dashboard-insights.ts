import { extname } from "node:path";
import {
  DASHBOARD_INSIGHT_LIMITS, detachedMergeAt, sessionIndicator, type BudgetEntry, type BudgetTotals, type DashboardInsights, type DashboardLanguage, type DashboardSkill,
  type DashboardWorkspace, type ManagedWorkspace, type Snapshot, type StoredEvent,
} from "../../../packages/protocol/src/index.ts";
import { budgetTotals } from "./budgets.ts";

/** Tools that write a file at `arguments.path`. Harness edits (Claude Code, Codex) are recorded as `write_file`. */
export const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "edit_file", "write_document", "edit_document"]);
const LANGUAGES: Record<string, string> = {
  ".ts": "TypeScript", ".tsx": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript", ".js": "JavaScript", ".jsx": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".py": "Python", ".rs": "Rust", ".go": "Go", ".java": "Java", ".kt": "Kotlin", ".kts": "Kotlin", ".swift": "Swift", ".rb": "Ruby", ".php": "PHP", ".cs": "C#",
  ".c": "C", ".h": "C", ".cc": "C++", ".cpp": "C++", ".hpp": "C++", ".m": "Objective-C", ".scala": "Scala", ".dart": "Dart", ".lua": "Lua", ".ex": "Elixir", ".exs": "Elixir",
  ".sh": "Shell", ".bash": "Shell", ".zsh": "Shell", ".sql": "SQL", ".html": "HTML", ".css": "CSS", ".scss": "CSS", ".vue": "Vue", ".svelte": "Svelte",
  ".md": "Markdown", ".mdx": "Markdown", ".json": "JSON", ".yaml": "YAML", ".yml": "YAML", ".toml": "TOML", ".xml": "XML", ".tf": "Terraform",
  ".docx": "Documents", ".xlsx": "Documents", ".pptx": "Documents", ".pdf": "Documents", ".txt": "Text",
};
const byCost = (a: { totals: BudgetTotals; name: string }, b: { totals: BudgetTotals; name: string }) =>
  b.totals.knownEstimatedUsd - a.totals.knownEstimatedUsd || b.totals.knownReportedTokens - a.totals.knownReportedTokens || a.name.localeCompare(b.name);
const leaf = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/**
 * Metadata-only insight aggregates for one dated dashboard window (moguri-sdk#43). `entries` are the window's dated ledger entries,
 * `events` the profile/project-scoped event stream and `sessionIds` the sessions the dashboard lists in range.
 */
export function dashboardInsights(snapshot: Snapshot, events: readonly StoredEvent[], entries: readonly BudgetEntry[], sessionIds: readonly string[],
  inRange: (timestamp: string) => boolean): DashboardInsights {
  const sessions = new Map(snapshot.sessions.map((session) => [session.id, session]));
  const owners = new Map<string, BudgetEntry[]>(), unowned: BudgetEntry[] = [];
  for (const entry of entries) {
    const owner = entry.ownerSessionId ?? entry.sessionId;
    if (!owner) { unowned.push(entry); continue; }
    const list = owners.get(owner) ?? []; list.push(entry); owners.set(owner, list);
  }
  const sessionRows = [...owners].map(([sessionId, list]) => {
    const session = sessions.get(sessionId);
    return { sessionId, title: session?.title ?? "Deleted session", name: session?.title ?? "", projectId: session?.projectId ?? list[0]!.projectId, deleted: !session, totals: budgetTotals(list) };
  }).sort(byCost).slice(0, DASHBOARD_INSIGHT_LIMITS.sessions).map(({ name: _name, ...row }) => row);

  const worktrees = new Map<string, ManagedWorkspace>();
  for (const event of events) if (event.event_type === "workspace.saved") worktrees.set(event.payload.workspace.id, event.payload.workspace);
  const workspaces = new Map<string, DashboardWorkspace & { entries: BudgetEntry[]; sessionSet: Set<string> }>();
  const workspace = (key: string, seed: Omit<DashboardWorkspace, "key" | "sessions" | "totals">) => {
    let value = workspaces.get(key);
    if (!value) { value = { key, ...seed, sessions: 0, totals: budgetTotals([]), entries: [], sessionSet: new Set() }; workspaces.set(key, value); }
    return value;
  };
  const unattributed = () => workspace("unattributed", { kind: "unattributed", name: "Unattributed calls", projectId: null, workspaceId: null, branch: null });
  for (const [owner, list] of owners) {
    const session = sessions.get(owner);
    let target: ReturnType<typeof workspace>;
    if (!session) target = unattributed();
    else if (session.workspaceId && worktrees.has(session.workspaceId)) {
      const tree = worktrees.get(session.workspaceId)!;
      target = workspace(`worktree:${tree.id}`, { kind: "worktree", name: `${snapshot.projects.find((project) => project.id === tree.projectId)?.name ?? leaf(tree.path)} (${tree.branch})`,
        projectId: tree.projectId, workspaceId: tree.id, branch: tree.branch });
    } else if (session.projectId) {
      const project = snapshot.projects.find((value) => value.id === session.projectId);
      target = workspace(`project:${session.projectId}`, { kind: "project", name: project?.name ?? `Removed project (${session.projectId})`, projectId: session.projectId, workspaceId: null, branch: null });
    } else target = workspace("project-free", { kind: "project-free", name: "Project-free chats", projectId: null, workspaceId: null, branch: null });
    target.entries.push(...list); target.sessionSet.add(owner);
  }
  if (unowned.length) unattributed().entries.push(...unowned);
  const workspaceRows = [...workspaces.values()].map(({ entries: list, sessionSet, ...row }) => ({ ...row, sessions: sessionSet.size, totals: budgetTotals(list) }))
    .sort(byCost).slice(0, DASHBOARD_INSIGHT_LIMITS.workspaces);

  const writes = new Map<string, { language: string; extension: string; sessionId: string | null }>(), failed = new Set<string>();
  const languages = new Map<string, DashboardLanguage & { sessionSet: Set<string>; extensionSet: Set<string> }>();
  const skills = new Map<string, DashboardSkill & { sessionSet: Set<string> }>();
  for (const event of events) {
    if (!inRange(event.timestamp)) continue;
    if (event.event_type === "tool.started" && FILE_WRITE_TOOLS.has(event.payload.call.name) && typeof event.payload.call.arguments.path === "string") {
      const extension = extname(event.payload.call.arguments.path).toLowerCase();
      writes.set(event.payload.call.id, { language: LANGUAGES[extension] ?? (extension ? "Other" : "No extension"), extension: extension || "(none)", sessionId: event.session_id ?? null });
    } else if (event.event_type === "tool.completed" && event.payload.isError) failed.add(event.payload.call.id);
    else if (event.event_type === "skill.loaded" || event.event_type === "skill.used") {
      const name = event.payload.name, value = skills.get(name) ?? { name, loads: 0, userLoads: 0, modelLoads: 0, sessions: 0, sessionSet: new Set<string>() };
      value.loads++; if (event.payload.actor === "model") value.modelLoads++; else value.userLoads++;
      if (event.session_id) value.sessionSet.add(event.session_id);
      skills.set(name, value);
    }
  }
  for (const [callId, write] of writes) {
    const value = languages.get(write.language) ?? { language: write.language, extensions: [], edits: 0, failed: 0, sessions: 0, sessionSet: new Set<string>(), extensionSet: new Set<string>() };
    value.edits++; if (failed.has(callId)) value.failed++;
    value.extensionSet.add(write.extension); if (write.sessionId) value.sessionSet.add(write.sessionId);
    languages.set(write.language, value);
  }
  const languageRows = [...languages.values()].map(({ sessionSet, extensionSet, ...row }) => ({ ...row, extensions: [...extensionSet].sort(), sessions: sessionSet.size }))
    .sort((a, b) => b.edits - a.edits || a.language.localeCompare(b.language)).slice(0, DASHBOARD_INSIGHT_LIMITS.languages);
  const skillRows = [...skills.values()].map(({ sessionSet, ...row }) => ({ ...row, sessions: sessionSet.size }))
    .sort((a, b) => b.loads - a.loads || a.name.localeCompare(b.name)).slice(0, DASHBOARD_INSIGHT_LIMITS.skills);

  const outcomes = { sessions: 0, merged: 0, open: 0, draft: 0, closed: 0, unknown: 0, withoutPullRequest: 0 };
  for (const id of new Set(sessionIds)) {
    const session = sessions.get(id);
    if (!session) continue;
    outcomes.sessions++;
    const indicator = sessionIndicator(session, snapshot);
    if (!indicator.prCount) outcomes[detachedMergeAt(session, snapshot) ? "merged" : "withoutPullRequest"]++; else outcomes[indicator.prState]++;
  }
  return { sessions: sessionRows, workspaces: workspaceRows, languages: languageRows, skills: skillRows, outcomes };
}
