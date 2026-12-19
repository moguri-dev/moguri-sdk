import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { envelope } from "../../apps/service/src/controller.ts";
import { acpAgentModelId, claudeAgentModelId, codexAgentModelId, defaultAcpAgentSettings, defaultClaudeAgentSettings, defaultCodexAgentSettings, type UserSettings } from "../../packages/protocol/src/index.ts";
import type { PlatformOptions } from "../../apps/service/src/platform.ts";
import { setupFixture, waitFor } from "../fixture.ts";

export const harnesses = {
  "claude stream-json": { kind: "claude", modelId: claudeAgentModelId("sonnet"), settings: { claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport: "stream-json" } } },
  "claude sdk": { kind: "claude", modelId: claudeAgentModelId("sonnet"), settings: { claudeAgent: { ...defaultClaudeAgentSettings(), enabled: true, transport: "sdk" } } },
  codex: { kind: "codex", modelId: codexAgentModelId("gpt-generated"), settings: { codexAgent: { ...defaultCodexAgentSettings(), enabled: true } } },
  acp: { kind: "acp", modelId: acpAgentModelId("gemini-agent", "gemini-generated-pro"), settings: { geminiAgent: { ...defaultAcpAgentSettings(), enabled: true } } },
} as const satisfies Record<string, { kind: string; modelId: string; settings: Partial<UserSettings> }>;
export type Harness = keyof typeof harnesses;

/** A session on a generated harness executable, plus a second project named `generated-other`. `fakeEnvironment` configures the stand-in. */
export async function harnessFixture(harness: Harness, extra: PlatformOptions = {}, fakeEnvironment: Record<string, string> = {}) {
  const { kind, modelId, settings } = harnesses[harness], directory = await mkdtemp(join(tmpdir(), "moguri-generated-harness-"));
  const executable = join(directory, "harness"), log = join(directory, "harness.log"), fake = fileURLToPath(new URL(`./fake-${kind}.mjs`, import.meta.url));
  await writeFile(executable, `#!/bin/sh\n${Object.entries(fakeEnvironment).map(([name, value]) => `${name}='${value}' `).join("")}FAKE_${kind.toUpperCase()}_LOG='${log}' exec '${process.execPath}' '${fake}' "$@"\n`);
  await chmod(executable, 0o755);
  const options = { executable, environment: { PATH: process.env.PATH, HOME: directory } };
  const platform: PlatformOptions = { ...extra, ...kind === "claude" ? { claudeAgent: options } : kind === "codex" ? { codexAgent: options } : { acpAgents: { "gemini-agent": options } } };
  const fixture = await setupFixture({ platform }), { controller } = fixture.service;
  const update = async (change: Partial<UserSettings>) => {
    const current = controller.snapshot().settings;
    await controller.dispatch(envelope({ type: "settings.update", expectedRevision: current.revision, acknowledgePromptRisk: false, settings: { ...current.values, ...change } }));
  };
  await update(settings);
  await waitFor(() => controller.snapshot().provider.models.some((model) => model.id === modelId), 15_000);
  await controller.dispatch(envelope({ type: "session.configure", sessionId: fixture.sessionId, expectedRevision: fixture.session().revision, controls: { ...fixture.session().controls, modelId } }));
  const root = join(fixture.directory, "generated-other");
  await mkdir(root);
  const other = (await controller.dispatch(envelope({ type: "project.add", path: root }))).id!;
  // A linked session then runs on the same harness, so tests also prove it accepts a dispatched task.
  await update({ startup: { global: { modelId }, profile: {} } });
  const approve = async (allow = true) => {
    const pending = await waitFor(() => fixture.session().pendingApproval, 20_000);
    await controller.dispatch(envelope({ type: "approval.respond", sessionId: fixture.sessionId, approvalId: pending.id, allow }));
    return pending;
  };
  const children = () => controller.snapshot().sessions.filter((session) => session.createdParentSessionId === fixture.sessionId);
  return { ...fixture, kind, modelId, other, platform, update, approve, children, log: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>),
    close: async () => { await fixture.close(); await rm(directory, { recursive: true, force: true }); } };
}
