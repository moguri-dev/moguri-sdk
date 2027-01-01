import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { SessionHomeRoot } from "./sessions.ts";

/**
 * Protocol 134 (D108). What Ask Moguri can look up about this installation, and the bug report it can draft. Diagnostics hold only numbers,
 * switches, versions and identifiers that Moguri's own code defines: never message text, prompts, file contents, paths or names.
 */
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength });
export const MOGURI_REPOSITORIES = ["moguri", "moguri-sdk", "moguri-tui"] as const;
export const MoguriRepositorySchema = Type.Union([Type.Literal("moguri"), Type.Literal("moguri-sdk"), Type.Literal("moguri-tui")]);
export type MoguriRepository = typeof MOGURI_REPOSITORIES[number];
export const DIAGNOSTICS_SECTIONS = ["versions", "service", "store", "failures", "sessions", "providers", "setup"] as const;
export const DiagnosticsSectionSchema = Type.Union([Type.Literal("versions"), Type.Literal("service"), Type.Literal("store"), Type.Literal("failures"), Type.Literal("sessions"), Type.Literal("providers"), Type.Literal("setup")]);
export type DiagnosticsSection = typeof DIAGNOSTICS_SECTIONS[number];
export const MoguriDiagnosticsInputSchema = Type.Object({ sections: Type.Optional(Type.Array(DiagnosticsSectionSchema, { minItems: 1, maxItems: DIAGNOSTICS_SECTIONS.length, uniqueItems: true })) }, { additionalProperties: false });
export const MoguriReportInputSchema = Type.Object({
  repository: MoguriRepositorySchema, title: text(120), happened: text(1200), expected: text(600),
  steps: Type.Optional(Type.Array(text(200), { minItems: 1, maxItems: 8 })),
}, { additionalProperties: false });
export type MoguriReportInput = Static<typeof MoguriReportInputSchema>;
/** D155. What an Ask Moguri chat can read on GitHub: only Moguri's own public repositories. */
export const MoguriGithubInputSchema = Type.Object({
  repository: Type.Union([MoguriRepositorySchema, Type.Literal("moguri-mobile-client")]),
  view: Type.Union([Type.Literal("overview"), Type.Literal("releases"), Type.Literal("issues"), Type.Literal("pulls"), Type.Literal("item")]),
  query: Type.Optional(text(200)), state: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed"), Type.Literal("all")])),
  number: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
export type MoguriGithubInput = Static<typeof MoguriGithubInputSchema>;
export const AskMoguriQuerySchema = Type.Union([
  Type.Object({ type: Type.Literal("moguri.diagnostics"), ...MoguriDiagnosticsInputSchema.properties }, { additionalProperties: false }),
  Type.Object({ type: Type.Literal("moguri.report"), report: MoguriReportInputSchema }, { additionalProperties: false }),
]);
export type AskMoguriQuery = Static<typeof AskMoguriQuerySchema>;
export const isAskMoguriQuery = (value: unknown): value is AskMoguriQuery => Value.Check(AskMoguriQuerySchema, value);

/** Why something failed, as a fixed category instead of its text, which can name files, accounts or repositories. */
export type FailureReason = "rate_limit" | "usage_limit" | "sign_in" | "network" | "timeout" | "context_size" | "permission" | "not_found" | "conflict" | "disk" | "process_exit" | "other";
/** `code` is an error code, job kind or outcome that Moguri's own code defines; anything else is counted as `other`. */
export interface FailureCount { code: string; reason?: FailureReason; count: number; lastAt: string }
export interface MoguriDiagnostics {
  collectedAt: string;
  versions?: { moguri: string | null; sdk: string; commit: string | null; protocol: number; node: string; os: string; osRelease: string; arch: string };
  service?: { uptimeMinutes: number; memoryMiB: number; startsInLog: number; logKiB: number; environments: { env: string; ready: boolean }[] };
  store?: { sizeMiB: number; events: number; schema: number; walMiB: number; freeDiskGiB: number | null; largestTypes: { type: string; count: number }[] };
  /** The last seven days, newest first by count. `log` counts error codes in the end of the service log. */
  failures?: { tools: FailureCount[]; turns: FailureCount[]; models: FailureCount[]; jobs: FailureCount[]; log: FailureCount[] };
  sessions?: {
    total: number; byStatus: Record<string, number>; running: number; queuedPrompts: number; heldPrompts: number; waitingApproval: number; waitingAnswer: number;
    interrupted: number; blocked: number; runningJobs: number;
    /** Up to ten sessions that wait, failed or have run without an update for 10 minutes; `id` is the start of the session's random ID. */
    attention: { id: string; status: string; env: string; mode: string; harness: string; minutesSinceUpdate: number; reason?: FailureReason }[];
  };
  providers?: { id: string; kind: string; enabled: boolean; status: string; models: number; version?: string; reason?: FailureReason }[];
  setup?: {
    projects: number; pushMethod: string; projectPushOverrides: number; userGuidance: boolean; memory: boolean; enabledSkills: number; skillSources: number; mcpServers: number;
    budgetLimit: boolean; unpricedModelCalls: number; automations: number; improvementProposals: boolean; waitingProposals: number; waitingConfiguration: number; defaultPermission: string; deniedToolRules: number;
  };
}
export interface MoguriReportDraft { repository: MoguriRepository; title: string; body: string; /** How many private values were replaced in the text. */ redacted: number }
export type AskMoguriResponse =
  | { type: "moguri.diagnostics"; diagnostics: MoguriDiagnostics }
  | { type: "moguri.report"; draft: MoguriReportDraft };

/** D89: the service runs an Ask Moguri chat in its private copy of the bundled docs and code, `<state>/moguri-reference/<VERSION>`. */
export function isAskMoguriSession(session: { projectId: string | null; homeRoot?: SessionHomeRoot }): boolean {
  return !session.projectId && /[\\/]moguri-reference[\\/][^\\/]+[\\/]?$/.test(session.homeRoot?.root ?? "");
}
export const ASK_MOGURI_TOOLS = ["moguri_diagnostics", "moguri_report", "moguri_github"] as const;
export type AskMoguriTool = typeof ASK_MOGURI_TOOLS[number];
export const isAskMoguriTool = (name: string): name is AskMoguriTool => (ASK_MOGURI_TOOLS as readonly string[]).includes(name);
/** The report a completed `moguri_report` call drafted, from any harness; null for every other tool result. */
export function moguriReportDraft(toolName: string, result: string): MoguriReportDraft | null {
  if (toolName !== "moguri_report" && !toolName.endsWith("__moguri_report")) return null;
  let value: unknown;
  try { value = JSON.parse(result); } catch { return null; }
  const draft = Type.Object({ draft: Type.Object({ repository: MoguriRepositorySchema, title: text(200), body: text(16 * 1024), redacted: Type.Integer({ minimum: 0 }) }) });
  return Value.Check(draft, value) ? value.draft as MoguriReportDraft : null;
}
/** GitHub refuses longer addresses, so a longer report has to be copied instead. */
export const MOGURI_ISSUE_URL_LIMIT = 8000;
/** GitHub's new-issue page with the report filled in; nothing is created until the user submits that page. Null when the text is too long for a link. */
export function moguriIssueUrl(report: Pick<MoguriReportDraft, "repository" | "title" | "body">): string | null {
  const url = `https://github.com/moguri-dev/${report.repository}/issues/new?title=${encodeURIComponent(report.title)}&body=${encodeURIComponent(report.body)}`;
  return url.length <= MOGURI_ISSUE_URL_LIMIT ? url : null;
}
