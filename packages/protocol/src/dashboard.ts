import { Type, type Static } from "typebox";
import { BudgetRangeSchema, type BudgetTotals, type BudgetWindow } from "./budgets.ts";

export const DashboardQuerySchema = Type.Object({
  type: Type.Literal("dashboard.overview"), range: Type.Optional(BudgetRangeSchema),
  projectId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { additionalProperties: false });
export type DashboardQuery = Static<typeof DashboardQuerySchema>;
export interface WorkCounts { total: number; open: number; inProgress: number; completed: number; archived: number }
export interface DashboardDay {
  date: string; totals: BudgetTotals; completedTurns: number; failedTurns: number; interruptedTurns: number; interventions: number; medianCompletionMs: number | null;
}
export interface WorkspaceDashboard {
  window: BudgetWindow; work: WorkCounts; totals: BudgetTotals; days: DashboardDay[];
  projects: { projectId: string | null; name: string; work: WorkCounts; totals: BudgetTotals; sessionIds: string[] }[];
  models: { modelId: string; name: string; totals: BudgetTotals }[];
  velocity: {
    completedTurns: number; failedTurns: number; interruptedTurns: number; interventions: number; medianCompletionMs: number | null;
    unmeasuredCompletions: number; previousCompletedTurns: number; completionChangePercent: number | null; productivityIncrease: null;
    coverage: "retained-agent-turns-only";
  };
}
/** Protocol 129 (moguri-sdk#43): per-session accounting for the range, ranked by known estimated cost, then known tokens. */
export interface DashboardSession { sessionId: string; title: string; projectId: string | null; deleted: boolean; totals: BudgetTotals }
/** A repository checkout or managed worktree that owned model calls. `kind: "unattributed"` collects calls with no session or a removed one. */
export interface DashboardWorkspace {
  key: string; kind: "worktree" | "project" | "project-free" | "unattributed"; name: string; projectId: string | null; workspaceId: string | null;
  branch: string | null; sessions: number; totals: BudgetTotals;
}
/** File-writing tool calls by file extension. Only the extension is read from the recorded call; paths never leave the service. */
export interface DashboardLanguage { language: string; extensions: string[]; edits: number; failed: number; sessions: number }
export interface DashboardSkill { name: string; loads: number; userLoads: number; modelLoads: number; sessions: number }
/** Linked pull request outcomes for sessions in range. Sessions without a linked PR stay `withoutPullRequest`, never "not merged". */
export interface DashboardBranchOutcomes {
  sessions: number; merged: number; open: number; draft: number; closed: number; unknown: number; withoutPullRequest: number;
}
export interface DashboardInsights {
  sessions: DashboardSession[]; workspaces: DashboardWorkspace[]; languages: DashboardLanguage[]; skills: DashboardSkill[]; outcomes: DashboardBranchOutcomes;
}
export const DASHBOARD_INSIGHT_LIMITS = { sessions: 20, workspaces: 20, languages: 20, skills: 20 } as const;
export type DashboardResponse = { type: "dashboard.overview"; dashboard: WorkspaceDashboard & { insights: DashboardInsights } };
