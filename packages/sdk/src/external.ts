import { ClientError } from "../../client/src/index.ts";
import { EXTERNAL_UNMETERED_NOTICE, externalApprovalStatusLabel, externalKindLabel, externalMessageEffect, externalMessageHint, externalSessionTitle, externalStatusLine,
  type ExternalActionAvailability, type ExternalSession, type ExternalSnapshot, type ExternalStatus } from "../../protocol/src/index.ts";
import type { MoguriSdk } from "./index.ts";

const usage = "Use /external list, show ID, allow REQUEST, deny REQUEST, note ID TEXT, prompt ID TEXT, stop ID, adopt ID, refresh, on, off, hook status, hook install [DIGEST] or hook remove [DIGEST].";
const short = (id: string) => id.replace(/^ext_/, "").slice(0, 8);
const line = (session: ExternalSession) => `${short(session.id)} ${externalSessionTitle(session)} (${externalKindLabel(session)}): ${externalStatusLine(session)}${session.summary ? `. ${session.summary}` : ""}`;
/** A readable list of the Claude Code sessions Moguri watches and the permission requests waiting in them, shared by the TUI and CLI. */
export function externalSummary(external: ExternalSnapshot | undefined, enabled: boolean, status?: ExternalStatus): string {
  if (!enabled) return "External sessions are off. Use /external on to watch Claude Code sessions started outside Moguri.";
  const sessions = (external?.sessions ?? []).filter((session) => session.state !== "gone"), waiting = (external?.approvals ?? []).filter((approval) => approval.status === "waiting");
  const problem = external?.watch && external.watch.status !== "ok" ? external.watch.diagnostic : status?.listener.diagnostic ?? null;
  return [
    sessions.length ? `${sessions.length} external session${sessions.length === 1 ? "" : "s"}:` : "No Claude Code session is running outside Moguri.",
    ...sessions.map(line),
    ...waiting.map((approval) => `Waiting: ${approval.id.slice(0, 8)} wants ${approval.tool}${approval.preview ? `: ${approval.preview}` : ""} in ${short(approval.externalSessionId)}. Use /external allow ${approval.id.slice(0, 8)} or deny.`),
    ...(external?.hooks?.installed ? [] : ["Live activity, approvals and notes need Moguri's hook in Claude Code. Use /external hook install to review the change."]),
    ...(problem ? [problem] : []),
    ...(sessions.length ? [EXTERNAL_UNMETERED_NOTICE] : []),
  ].join("\n");
}
const refusal = (availability: ExternalActionAvailability) => new ClientError("external_unavailable", availability.reason ?? "That is not available for this session.");

/**
 * Shared `/external` and `moguri external` handling. A hook change is two steps: without a digest it shows the exact change to the
 * user's Claude Code settings; with the digest it shows, it writes it.
 */
export async function executeExternalCommand(sdk: MoguriSdk, argument: string): Promise<string> {
  const [action = "list", target, ...rest] = argument.trim().split(/\s+/).filter(Boolean), text = rest.join(" ");
  const snapshot = sdk.getState().snapshot, external = snapshot?.external, settings = sdk.settings.get();
  const enabled = settings?.values.externalSessions?.enabled === true;
  if (action === "list" && !target) return externalSummary(external, enabled, enabled ? await sdk.external.status().catch(() => undefined) : undefined);
  if ((action === "on" || action === "off") && !target) {
    if (!settings) throw new ClientError("settings_unavailable", "Reconnect this profile before changing this setting.");
    await sdk.settings.update({ ...settings.values, externalSessions: { ...settings.values.externalSessions, enabled: action === "on" } }, settings.revision);
    return action === "on" ? "Moguri now watches Claude Code sessions started outside it. Use /external hook install for live activity and approvals." :
      "External sessions are off. Moguri's hook was taken out of your Claude Code settings; /external hook status says so if it could not be.";
  }
  if (action === "refresh" && !target) { await sdk.external.refresh(); return externalSummary(sdk.getState().snapshot?.external, true); }
  if (action === "hook") {
    if (target === "status" && !rest.length) {
      const status = await sdk.external.status();
      return [status.hooks?.installed ? `Moguri's hook is installed in ${status.hooks.settingsPath}.` : "Moguri's hook is not installed in your Claude Code settings.",
        `Listener on 127.0.0.1:${status.listener.port}: ${status.listener.state}.`, ...(status.listener.diagnostic ? [status.listener.diagnostic] : []),
        `A permission request waits ${status.approvalWaitSeconds} seconds for your answer in Moguri before Claude Code asks in its terminal.`].join("\n");
    }
    if ((target !== "install" && target !== "remove") || rest.length > 1) throw new ClientError("external_command", usage);
    if (rest[0]) {
      await (target === "install" ? sdk.external.hooks.install(rest[0]) : sdk.external.hooks.remove(rest[0]));
      return target === "install" ? "The hook is in your Claude Code settings. Running sessions pick it up by themselves." : "Moguri's hook is out of your Claude Code settings.";
    }
    const preview = await sdk.external.hooks.preview(target);
    if (!preview.changes) return target === "install" ? `${preview.settingsPath} already has Moguri's hook.` : `${preview.settingsPath} has nothing of Moguri's to remove.${preview.warnings.length ? `\n${preview.warnings.join("\n")}` : ""}`;
    return [`This is the exact change to ${preview.settingsPath}:`, preview.diff, ...preview.warnings,
      `To ${target === "install" ? "write" : "remove"} it, run /external hook ${target} ${preview.digest}`].join("\n");
  }
  if (!target) throw new ClientError("external_command", usage);
  if (action === "allow" || action === "deny") {
    const matches = (external?.approvals ?? []).filter((approval) => approval.status === "waiting" && approval.id.startsWith(target));
    if (matches.length !== 1 || rest.length) throw new ClientError("external_command", "Give one waiting request ID or unique prefix from /external.");
    await sdk.external.respond(matches[0]!.id, action === "allow");
    return `${action === "allow" ? "Allowed" : "Denied"} ${matches[0]!.tool} in ${short(matches[0]!.externalSessionId)}.`;
  }
  const matches = (external?.sessions ?? []).filter((session) => session.id === target || short(session.id).startsWith(target) || session.id.startsWith(target) || session.shortId === target);
  if (matches.length !== 1) throw new ClientError("external_command", "Give one external session ID or unique prefix from /external.");
  const session = matches[0]!, actions = sdk.external.actions(session.id);
  switch (action) {
    case "show": {
      if (rest.length) throw new ClientError("external_command", usage);
      const activity = await sdk.external.activity(session.id, 20);
      return [line(session), `Folder: ${session.cwd}`, ...session.notes.map((note) => `Note waiting: ${note.text}`),
        ...(external?.approvals ?? []).filter((approval) => approval.externalSessionId === session.id).slice(0, 5).map((approval) => `${approval.tool}${approval.preview ? `: ${approval.preview}` : ""}: ${externalApprovalStatusLabel(approval)}`),
        ...activity.map((entry) => `${entry.at.slice(11, 19)} ${entry.kind}${entry.tool ? ` ${entry.tool}` : ""}${entry.outcome === "failed" ? " (failed)" : ""}${entry.preview ? `: ${entry.preview}` : ""}`),
        ...Object.entries(actions ?? {}).flatMap(([name, availability]) => availability.available ? [] : [`${name}: ${availability.reason}`]), EXTERNAL_UNMETERED_NOTICE].join("\n");
    }
    case "note":
      if (!text) throw new ClientError("external_command", "Write the note after the ID.");
      if (actions && !actions.note.available) throw refusal(actions.note);
      await sdk.external.note(session.id, text);
      return session.state === "working" || session.state === "waiting" ? `Claude reads your message in ${externalSessionTitle(session)} after its current step.` :
        externalMessageEffect(session) === "wake" ? `Your message wakes ${externalSessionTitle(session)}.` :
        `Your message waits for ${externalSessionTitle(session)}. ${externalMessageHint(session)}`;
    case "prompt":
      if (!text) throw new ClientError("external_command", "Write the prompt after the ID.");
      if (actions && !actions.prompt.available) throw refusal(actions.prompt);
      await sdk.external.prompt(session.id, text);
      return `Sent the prompt to ${externalSessionTitle(session)}.`;
    case "stop":
      if (rest.length) throw new ClientError("external_command", usage);
      if (actions && !actions.stop.available) throw refusal(actions.stop);
      await sdk.external.stop(session.id);
      return `Asked Claude Code to stop ${externalSessionTitle(session)}.`;
    case "adopt": {
      if (rest.length) throw new ClientError("external_command", usage);
      if (actions && !actions.adopt.available) throw refusal(actions.adopt);
      const { id } = await sdk.external.adopt(session.id);
      return `Took ${externalSessionTitle(session)} over into a new Moguri chat${id ? ` (${id.slice(0, 8)})` : ""}. Its first prompt continues a copy; the session in Claude Code is untouched.`;
    }
    default: throw new ClientError("external_command", usage);
  }
}
