import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExternalSessions, type ExternalSessionsOptions } from "../../apps/service/src/external-sessions.ts";
import type { WorkspaceFinish } from "../../apps/service/src/session-workspace.ts";
import { applyExternalEvent, createExternalProjection, defaultSettings, externalSnapshot, isExternalSessionEvent, EXTERNAL_HOOK_PATH,
  type CommandResult, type EventInput, type ExternalSessionsSettings, type Project, type Snapshot, type StoredEvent, type UserSettings } from "../../packages/protocol/src/index.ts";
import { removeGenerated } from "./access.ts";
import { generatedProgram } from "./generated-program.ts";
import { readJsonLines } from "./json-lines.ts";

/** Made-up Claude Code session ids. */
export const NATIVE = { terminal: "11111111-1111-4111-8111-111111111111", background: "22222222-2222-4222-8222-222222222222", own: "33333333-3333-4333-8333-333333333333" };
export const listed = (overrides: Record<string, unknown> = {}) => ({ pid: 4101, cwd: "/generated/work/app", kind: "interactive", startedAt: 1_900_000_000_000,
  sessionId: NATIVE.terminal, name: "Generated terminal session", status: "busy", ...overrides });
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("No generated port.");
  return address.port;
}

/**
 * The external sessions runtime on an in-memory event list, a temporary home and the generated `claude`. Nothing here reads or writes
 * the real `~/.claude`.
 */
export async function externalFixture(options: ExternalSessionsOptions = {}, initial: Partial<ExternalSessionsSettings> | null = { enabled: true }) {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-external-")), home = join(directory, "home"), stateDir = join(directory, "state");
  const claudeDir = join(home, ".claude"), settingsPath = join(claudeDir, "settings.json"), log = join(directory, "claude.log"), agents = join(directory, "agents.json");
  await Promise.all([mkdir(claudeDir, { recursive: true }), mkdir(stateDir), mkdir(join(directory, "managed"))]);
  await writeFile(agents, "[]");
  const executable = generatedProgram(join(directory, "claude"), { node: fileURLToPath(new URL("./fake-claude.mjs", import.meta.url)), env: { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_AGENTS: agents } });
  const events: StoredEvent[] = [], projection = createExternalProjection(), projects: Project[] = [];
  let settings: UserSettings = { ...defaultSettings(), ...(initial ? { externalSessions: { enabled: false, ...initial } } : {}) }, now = Date.parse("2030-01-01T10:00:00.000Z");
  const commit = (batch: EventInput[]) => {
    const stored = batch.map((event) => ({ ...event, seq: events.length + 1, id: randomUUID(), schema_version: 1, timestamp: new Date(now).toISOString(), work_item_id: null, parent_event_id: null }) as StoredEvent);
    for (const event of stored) {
      events.push(event);
      if (isExternalSessionEvent(event)) applyExternalEvent(projection, event);
      if (event.event_type === "settings.updated") settings = event.payload.settings;
    }
    runtime.observe(stored);
  };
  const snapshot = () => ({ profileId: "default", projects, projectConfigurations: [], settings: { revision: 0, permissionRevision: 0, values: settings, defaults: defaultSettings() }, external: externalSnapshot(projection) }) as unknown as Snapshot;
  const runtime = new ExternalSessions({ snapshot, events: () => events, commit }, stateDir, { home, managedSettingsDir: join(directory, "managed"),
    claude: { executable, environment: { PATH: process.env.PATH, HOME: home } }, pollMs: { fast: 3_600_000, slow: 7_200_000 }, now: () => now, ...options });
  const finish: WorkspaceFinish = (batch, result = {}) => { commit(batch); return result as CommandResult; };
  const configure = async (change: Partial<ExternalSessionsSettings>) => {
    commit([{ event_type: "settings.updated", profile_id: "default", payload: { settings: { ...settings, externalSessions: { enabled: false, ...settings.externalSessions, ...change } }, revision: 1, permissionRevision: 0 } }]);
    await runtime.sync();
  };
  const token = async () => (await readFile(join(stateDir, "external-hook-token"), "utf8")).trim();
  /** One hook call as Claude Code sends it; `headers` and `raw` let a test send what Claude Code never would. */
  const hook = async (port: number, event: string, payload: Record<string, unknown>, headers: Record<string, string> = {}, raw?: string) => {
    const body = raw ?? JSON.stringify({ hook_event_name: event, ...payload });
    const authorization = headers.authorization ?? `Bearer ${await token()}`;
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const call = request({ host: "127.0.0.1", port, path: `${EXTERNAL_HOOK_PATH}${event}`, method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers, authorization } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      call.on("error", reject); call.end(body);
    });
  };
  /** Turns the feature on with the hook installed, on a port nobody else holds. */
  const installed = async () => {
    const port = await freePort();
    await configure({ enabled: true, hookPort: port });
    const preview = await runtime.query({ type: "external.hooks.preview", action: "install" });
    if (preview.type !== "external.hooks.preview") throw new Error("No generated preview.");
    await runtime.execute({ type: "external.hooks.install", expectedDigest: preview.preview.digest, acknowledge: true }, finish);
    return port;
  };
  const until = async <T>(read: () => T | undefined | null | false, ms = 10_000): Promise<T> => {
    for (const end = Date.now() + ms; Date.now() < end;) { const value = read(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 10)); }
    throw new Error("The generated external fixture waited too long.");
  };
  return { directory, home, stateDir, settingsPath, runtime, until, events, projects, finish, configure, token, hook, installed, snapshot,
    external: () => externalSnapshot(projection), list: (entries: unknown) => writeFile(agents, typeof entries === "string" ? entries : JSON.stringify(entries)),
    calls: async () => (await readJsonLines(log).catch(() => [])) as { args: string[]; cwd: string; env: string[]; managed: string | null }[],
    advance: (ms: number) => { now += ms; },
    /** Loads one event of an earlier run, as a restarted service reads its store. */
    replay: (event: StoredEvent) => { events.push(event); if (isExternalSessionEvent(event)) applyExternalEvent(projection, event); if (event.event_type === "settings.updated") settings = event.payload.settings; }, bind: (nativeSessionId: string) => commit([{ event_type: "agent.session_bound", profile_id: "default", session_id: "generated-session", turn_id: "generated-turn",
      payload: { binding: { harness: "claude-agent", nativeSessionId, modelId: "generated", transport: "stream-json", executable: { path: executable, version: "2.1.334" }, authMethod: "api_key", root: home, resumed: false } } } as EventInput]),
    close: async () => { await runtime.close(); await removeGenerated(directory); } };
}
