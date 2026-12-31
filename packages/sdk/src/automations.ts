import { ClientError } from "../../client/src/index.ts";
import { activeAutomationRun, clockHours, autonomyLabel, envLabel, describeAutomationSchedule, describeAutomationStep, type Automation, type AutomationRun } from "../../protocol/src/index.ts";
import { watchesSummary } from "./watches.ts";
import type { MoguriSdk } from "./index.ts";

export async function webhookSecret(): Promise<{ secret: string; digest: string }> {
  const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(""), secret = hex(crypto.getRandomValues(new Uint8Array(32)));
  return { secret, digest: hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)))) };
}

const when = (value: string | null) => value ? new Date(value).toLocaleString() : "none";
const runLine = (run: AutomationRun) => `  ${run.id.slice(0, 8)} ${run.status}${run.missed ? ` (+${run.missed} missed)` : ""} ${run.event ? `${run.event.kind}${run.event.number ? ` #${run.event.number}` : ""}` : run.trigger} ${run.localTime.replace("T", " ")}` +
  `${run.sessionId ? ` chat ${run.sessionId.slice(0, 8)}` : ""}${run.diagnostic ? ` - ${run.diagnostic}` : ""}`;
/** A readable list of automations with their next occurrence and recent runs, shared by the TUI and CLI. */
export function automationsSummary(automations: Automation[], runs: AutomationRun[], projectName: (id: string) => string = (id) => id): string {
  if (!automations.length) return "No automations. Create one with `moguri automations create WORKFLOW_FILE --project ID` (or `--no-project`) or in the desktop Automations view.";
  return automations.map((automation) => {
    const recent = runs.filter((run) => run.automationId === automation.id).slice(0, 3);
    return [`${automation.name} [${automation.id.slice(0, 8)}] ${automation.status === "active" ? "Active" : "Paused"} ${automation.projectId === null ? "without a project" : `in ${projectName(automation.projectId)}`}`,
      `  ${describeAutomationSchedule(automation.schedule)}; ${automation.schedule.kind === "event" ? `${automation.status === "active" ? "watching" : "paused"}, at most ${automation.schedule.maxPerHour} an hour${automation.events?.pending.length ? `, ${automation.events.pending.length} waiting` : ""}` : `next ${automation.status === "active" ? when(automation.nextAt) : "paused"}`}`,
      ...(automation.diagnostic ? [`  ${automation.diagnostic}`] : []),
      `  ${envLabel(automation.controls.env)}, ${automation.controls.modelId ?? "no model"}, ${autonomyLabel(automation.controls.autonomy)}, budget ${automation.controls.budget.kind}`,
      ...automation.steps.map((step, index) => `  ${index + 1}. ${describeAutomationStep(step)}`),
      ...recent.map(runLine)].join("\n");
  }).join("\n\n");
}
function find<T extends { id: string }>(values: T[], prefix: string | undefined, label: string): T {
  const matches = prefix ? values.filter((value) => value.id === prefix || value.id.startsWith(prefix)) : [];
  if (matches.length !== 1) throw new ClientError("automation_missing", `Give one ${label} ID or unique prefix from /automations.`);
  return matches[0]!;
}
/** Shared `/automations` handling: list, runs, enable, pause, run, stop and delete. Creation and editing use a workflow file or the desktop. */
export async function executeAutomationsCommand(sdk: MoguriSdk, argument: string): Promise<string> {
  const [action = "list", target, flag, ...rest] = argument.trim().split(/\s+/).filter(Boolean);
  const automations = sdk.automations.list(), runs = sdk.automations.runs();
  const names = (id: string) => sdk.getState().snapshot?.projects.find((project) => project.id === id)?.name ?? id;
  if (action === "list" && !target) {
    const waits = sdk.watches.active(), snapshot = sdk.getState().snapshot;
    const summary = automationsSummary(automations, runs, names);
    return waits.length ? `Waiting\n${watchesSummary(waits, { hours: clockHours(snapshot?.settings.values), sessionName: (id) => snapshot?.sessions.find((session) => session.id === id)?.title ?? id.slice(0, 8) })}\n\n${summary}` : summary;
  }
  if (action === "triggers" && !target) {
    const triggers = sdk.automations.triggers();
    return triggers.length ? automationsSummary(triggers, runs, names) : "No automation starts from an event. Create one from a workflow file whose schedule has `kind: event`, or in the desktop Automations view.";
  }
  if (rest.length || flag && !(action === "delete" && flag === "stop-running")) throw new ClientError("automation_command", "Use /automations list, triggers, runs ID, enable ID, pause ID, run ID, stop RUN_ID or delete ID [stop-running].");
  if (action === "runs") {
    const owner = find(automations, target, "automation"), lines = runs.filter((run) => run.automationId === owner.id).map(runLine);
    return lines.length ? lines.join("\n") : "No runs yet.";
  }
  if (action === "stop") {
    const run = find(runs.filter(activeAutomationRun), target, "active run");
    await sdk.automations.stopRun(run.id); return `Stop requested for run ${run.id.slice(0, 8)}. Later steps will not run.`;
  }
  const automation = find(automations, target, "automation");
  if (action === "enable") { await sdk.automations.enable(automation.id); return `${automation.name} is active. ${automation.schedule.kind === "event" ? "It starts only from new events." : "It runs only at its scheduled times."}`; }
  if (action === "pause") { await sdk.automations.pause(automation.id); return `${automation.name} is paused. Active runs continue until they finish or you stop them.`; }
  if (action === "run") { await sdk.automations.runNow(automation.id); return `${automation.name} started in a new ${automation.projectId === null ? "project-free " : ""}chat.`; }
  if (action === "delete") { await sdk.automations.delete(automation.id, { stopRunning: flag === "stop-running" }); return `${automation.name} was deleted. Its run chats are kept.`; }
  throw new ClientError("automation_command", "Use /automations list, triggers, runs ID, enable ID, pause ID, run ID, stop RUN_ID or delete ID [stop-running].");
}
