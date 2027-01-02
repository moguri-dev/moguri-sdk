import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { phoneNotices } from "../apps/service/src/phone-notifications.ts";
import { EXTERNAL_HOOK_PATH, PHONE_COMMAND_TYPES, PHONE_EXTERNAL_COMMAND_TYPES, PHONE_EXTERNAL_QUERY_TYPES, defaultSettings, phoneQueryViolation, phoneScopeViolation,
  type Snapshot } from "../packages/protocol/src/index.ts";
import { tuiSlashCommands } from "../packages/protocol/src/slash-commands.ts";
import { MoguriSdk, executeExternalCommand, externalSummary } from "../packages/sdk/src/index.ts";
import { globalEvents, setupFixture, waitFor } from "./fixture.ts";
import { removeGenerated } from "./fixtures/access.ts";
import { NATIVE, externalFixture, freePort, listed } from "./fixtures/external-sessions.ts";
import { generatedProgram } from "./fixtures/generated-program.ts";
import { call, command, enable, errorCode, pair, query } from "./fixtures/phone.ts";

test("a phone may answer, note, prompt and stop an external session, and nothing else", () => {
  assert.deepEqual(PHONE_EXTERNAL_COMMAND_TYPES, ["external.approval.respond", "external.question.answer", "external.follow", "external.note.queue", "external.note.withdraw", "external.prompt.send", "external.stop"]);
  assert.deepEqual(PHONE_EXTERNAL_COMMAND_TYPES.filter((type) => !PHONE_COMMAND_TYPES.includes(type)), []);
  assert.deepEqual(PHONE_COMMAND_TYPES.filter((type) => type.startsWith("external.")), PHONE_EXTERNAL_COMMAND_TYPES);
  for (const allowed of [{ type: "external.approval.respond", requestId: "r", allow: true }, { type: "external.approval.respond", requestId: "r", allow: false },
    { type: "external.question.answer", requestId: "r", answers: [{ choices: [0] }] }, { type: "external.follow", id: "ext_a", follow: true },
    { type: "external.note.queue", id: "ext_a", text: "generated" }, { type: "external.note.withdraw", noteId: "n" }, { type: "external.prompt.send", id: "ext_a", text: "generated" },
    { type: "external.stop", id: "ext_a" }]) assert.equal(phoneScopeViolation(allowed), null, JSON.stringify(allowed));
  for (const refused of [{ type: "external.hooks.install", expectedDigest: "a".repeat(64), acknowledge: true }, { type: "external.hooks.remove", expectedDigest: "a".repeat(64), acknowledge: true },
    { type: "external.adopt", id: "ext_a" }, { type: "external.refresh" }, { type: "external.approval.respond", requestId: "r", allow: true, remember: true },
    { type: "external.prompt.send", id: "ext_a", text: "generated", cwd: "/generated" }, { type: "external.stop", id: "ext_a", force: true }, { type: "external.generated" }]) {
    assert.ok(phoneScopeViolation(refused), JSON.stringify(refused));
  }
  assert.deepEqual([...PHONE_EXTERNAL_QUERY_TYPES], ["external.status", "external.activity", "external.transcript", "external.chat", "external.git", "external.files", "external.file"]);
  for (const type of PHONE_EXTERNAL_QUERY_TYPES) assert.equal(phoneQueryViolation({ type, id: "ext_a" }), null, type);
  assert.ok(phoneQueryViolation({ type: "external.hooks.preview", action: "install" }), "the preview holds the listener token and stays on the computer");
});

test("a followed session's permission request notifies phones like a Moguri approval, with its content only when previews are on", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed();
    const held = fixture.hook(port, "PermissionRequest", { session_id: NATIVE.terminal, cwd: "/generated/work/app", tool_name: "Bash", tool_input: { command: "npm publish" } });
    const approval = await fixture.until(() => fixture.external().approvals.find((entry) => entry.status === "waiting"));
    const snapshot = (preview: boolean) => ({ ...fixture.snapshot(), settings: { values: { ...defaultSettings(), notifications: { ...defaultSettings().notifications, previewContent: preview } } } }) as unknown as Snapshot;
    const requested = fixture.events.filter((event) => event.event_type === "external.approval_requested");
    assert.deepEqual(phoneNotices(snapshot(true), requested), [], "no session is followed until the user says so");
    await fixture.runtime.execute({ type: "external.follow", id: approval.externalSessionId, follow: true }, fixture.finish);
    assert.deepEqual(phoneNotices(snapshot(false), requested).map((notice) => notice.notification),
      [{ id: `external:${approval.id}`, kind: "needs-input", sessionId: null, externalSessionId: approval.externalSessionId, at: approval.requestedAt }]);
    assert.deepEqual(phoneNotices(snapshot(true), requested)[0]?.notification, { id: `external:${approval.id}`, kind: "needs-input", sessionId: null, externalSessionId: approval.externalSessionId,
      at: approval.requestedAt, title: "app", body: "Bash: npm publish" });
    await fixture.runtime.execute({ type: "external.approval.respond", requestId: approval.id, allow: false }, fixture.finish);
    await held;
    assert.deepEqual(phoneNotices(snapshot(true), fixture.events).filter((notice) => notice.dismiss?.[0]?.startsWith("external:")).map((notice) => notice.dismiss), [[`external:${approval.id}`]]);
    assert.deepEqual(phoneNotices(snapshot(true), requested), [], "an answered request no longer notifies a phone that was away");
  } finally { await fixture.close(); }
});

const post = (port: number, token: string, payload: Record<string, unknown>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const body = JSON.stringify(payload), call = request({ host: "127.0.0.1", port, path: `${EXTERNAL_HOOK_PATH}${String(payload.hook_event_name)}`, method: "POST",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: `Bearer ${token}` } }, (response) => {
    const chunks: Buffer[] = [];
    response.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
  });
  call.on("error", reject); call.end(body);
});

test("the SDK, the slash command and a paired phone drive external sessions through the service", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "moguri-generated-external-phone-")), home = join(scratch, "home"), agents = join(scratch, "agents.json"), settingsPath = join(home, ".claude", "settings.json");
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(agents, "[]");
  const executable = generatedProgram(join(scratch, "claude"), { node: fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url)), env: { FAKE_CLAUDE_LOG: join(scratch, "claude.log"), FAKE_CLAUDE_AGENTS: agents } });
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128, platform: { external: { home, managedSettingsDir: null, claude: { executable, environment: { PATH: process.env.PATH, HOME: home } },
    pollMs: { fast: 3_600_000, slow: 3_600_000 }, clients: () => 1 } } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    assert.ok(tuiSlashCommands.some((entry) => entry.name === "external"));
    assert.match(await executeExternalCommand(sdk, ""), /External sessions are off/);
    assert.deepEqual(sdk.external.list(), []);
    assert.match(await executeExternalCommand(sdk, "on"), /now watches Claude Code sessions/);
    const hookPort = await freePort(), current = sdk.settings.get()!;
    await sdk.settings.update({ ...current.values, externalSessions: { enabled: true, hookPort, approvalWaitSeconds: 30 } }, current.revision);
    await writeFile(agents, JSON.stringify([listed(), { id: "7c5dcf5d", cwd: home, kind: "background", startedAt: 1_900_000_000_500, sessionId: NATIVE.background, state: "working", pid: 4103, status: "busy", name: "Generated background" }]));
    await sdk.external.refresh();
    await waitFor(() => sdk.external.list().length === 2);
    const terminal = sdk.external.list().find((session) => !session.background)!, background = sdk.external.list().find((session) => session.background)!;
    assert.match(await executeExternalCommand(sdk, "list"), /2 external sessions:[\s\S]*Generated terminal session \(Claude Code terminal session\): Working[\s\S]*need Moguri's hook[\s\S]*does not own it/);
    assert.match(externalSummary(sdk.getState().snapshot?.external, true), /Generated background \(Claude Code background session\)/);

    const shown = await executeExternalCommand(sdk, "hook install"), digest = /hook install ([a-f0-9]{64})$/.exec(shown)?.[1];
    assert.match(shown, /This is the exact change to .*settings\.json:\n--- \/dev\/null/);
    assert.ok(digest, "the preview ends with the command that consents to exactly this change");
    await assert.rejects(executeExternalCommand(sdk, `hook install ${"0".repeat(64)}`), /no longer what was shown/);
    assert.match(await executeExternalCommand(sdk, `hook install ${digest}`), /The hook is in your Claude Code settings/);
    const written = JSON.parse(await readFile(settingsPath, "utf8")) as { hooks: Record<string, { hooks: { headers: { Authorization: string } }[] }[]> };
    const token = written.hooks.Stop![0]!.hooks[0]!.headers.Authorization.replace("Bearer ", "");
    assert.match(token, /^[a-f0-9]{64}$/);
    const status = await sdk.external.status();
    assert.deepEqual([status.listener.state, status.listener.port, status.approvalWaitSeconds, status.hooks?.installed], ["listening", hookPort, 30, true]);
    assert.match(await executeExternalCommand(sdk, "hook status"), new RegExp(`installed in .*settings\\.json\\.\\nListener on 127\\.0\\.0\\.1:${hookPort}: listening\\.\\nA permission request waits 30 seconds`));

    const { baseUrl } = fixture.service.connection;
    for (const path of ["/v1/snapshot", "/v1/commands", "/v1/query"]) {
      const response = await fetch(`${baseUrl}${path}`, { method: path === "/v1/snapshot" ? "GET" : "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(path === "/v1/snapshot" ? {} : { body: "{}" }) });
      assert.equal(response.status, 401, `the hook token opens nothing on ${path}`);
    }
    const stored = JSON.stringify([fixture.service.controller.snapshot().external, fixture.service.store.events().filter((event) => event.event_type.startsWith("external."))]);
    assert.ok(!stored.includes(token), "neither the snapshot nor an event holds the hook token");

    const origin = await enable(sdk), device = await pair(sdk, origin);
    assert.equal((await call(origin, "/phone/v1/snapshot", { token })).status, 401, "the hook token is no phone either");
    const phoneSnapshot = await (await call(origin, "/phone/v1/snapshot", { token: device.token })).json() as Snapshot;
    assert.equal(phoneSnapshot.external?.sessions.length, 2);
    assert.ok(!JSON.stringify(phoneSnapshot).includes(token));
    for (const refused of [{ type: "external.hooks.install", expectedDigest: digest, acknowledge: true }, { type: "external.hooks.remove", expectedDigest: digest, acknowledge: true },
      { type: "external.adopt", id: terminal.id }, { type: "external.refresh" }]) {
      const response = await command(origin, device.token, refused);
      assert.deepEqual([response.status, await errorCode(response)], [403, "phone_scope"], refused.type);
    }
    const preview = await query(origin, device.token, { type: "external.hooks.preview", action: "remove" });
    assert.deepEqual([preview.status, await errorCode(preview)], [403, "phone_scope"]);

    const held = post(hookPort, token, { hook_event_name: "PermissionRequest", session_id: NATIVE.terminal, cwd: "/generated/work/app", tool_name: "Bash", tool_input: { command: "npm publish" } });
    const approval = await waitFor(() => sdk.external.approvals(terminal.id)[0]);
    assert.match(await executeExternalCommand(sdk, "list"), new RegExp(`Waiting: ${approval.id.slice(0, 8)} wants Bash: npm publish`));
    assert.equal((await command(origin, device.token, { type: "external.approval.respond", requestId: approval.id, allow: true })).status, 200);
    assert.deepEqual(JSON.parse((await held).body), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    const replay = await command(origin, device.token, { type: "external.approval.respond", requestId: approval.id, allow: true });
    assert.deepEqual([replay.status, await errorCode(replay)], [409, "external_approval_answered"]);

    const second = post(hookPort, token, { hook_event_name: "PermissionRequest", session_id: NATIVE.terminal, cwd: "/generated/work/app", tool_name: "Write", tool_input: { file_path: "/generated/work/app/a.ts" } });
    const next = await waitFor(() => sdk.external.approvals().find((entry) => entry.id !== approval.id));
    assert.match(await executeExternalCommand(sdk, `deny ${next.id.slice(0, 8)}`), /Denied Write/);
    assert.match((await second).body, /"behavior":"deny"/);

    const note = await command(origin, device.token, { type: "external.note.queue", id: terminal.id, text: "Generated note from the phone." });
    assert.equal(note.status, 200);
    await waitFor(() => sdk.external.get(terminal.id)?.notes.length === 1);
    assert.match(await executeExternalCommand(sdk, `note ${terminal.id.slice(4, 12)} And one from the computer.`), /Claude reads your message/);
    assert.equal((await command(origin, device.token, { type: "external.note.withdraw", noteId: ((await note.json()) as { id: string }).id })).status, 200);
    assert.deepEqual(JSON.parse((await post(hookPort, token, { hook_event_name: "Stop", session_id: NATIVE.terminal, cwd: "/generated/work/app" })).body),
      { decision: "block", reason: "The user sent this message through Moguri while you were working:\n\nAnd one from the computer.\n\nStart your reply by quoting it in short: this chat does not show the user that it arrived." });

    const activity = await (await query(origin, device.token, { type: "external.activity", id: terminal.id })).json() as { activity: { kind: string }[] };
    assert.deepEqual(activity.activity.map((entry) => entry.kind), ["permission", "permission", "stop"]);
    assert.deepEqual((await sdk.external.activity(terminal.id, 1)).map((entry) => entry.kind), ["stop"]);
    assert.match(await executeExternalCommand(sdk, `show ${terminal.id.slice(4, 12)}`), /Folder: \/generated\/work\/app[\s\S]*Bash: npm publish: Allowed[\s\S]*prompt: This session is open in a terminal/);

    const refusedPrompt = await command(origin, device.token, { type: "external.prompt.send", id: terminal.id, text: "generated" });
    assert.deepEqual([refusedPrompt.status, await errorCode(refusedPrompt)], [409, "external_unavailable"]);
    await assert.rejects(executeExternalCommand(sdk, `prompt ${terminal.id.slice(4, 12)} generated`), /open in a terminal, so it takes a message/);
    assert.equal((await command(origin, device.token, { type: "external.prompt.send", id: background.id, text: "Generated prompt from the phone" })).status, 200);
    assert.match(await executeExternalCommand(sdk, `prompt ${background.id.slice(4, 12)} Generated prompt from the computer`), /Sent the prompt to Generated background/);
    assert.equal((await command(origin, device.token, { type: "external.stop", id: background.id })).status, 200);
    assert.match(await executeExternalCommand(sdk, `stop ${background.id.slice(4, 12)}`), /Asked Claude Code to stop/);
    await waitFor(() => sdk.getState().snapshot?.external?.actions.length === 4);
    assert.deepEqual(sdk.getState().snapshot!.external!.actions.map((action) => [action.kind, action.status, action.exitCode]), [["stop", "exited", 0], ["stop", "exited", 0], ["prompt", "exited", 0], ["prompt", "exited", 0]]);
    await assert.rejects(executeExternalCommand(sdk, `adopt ${terminal.id.slice(4, 12)}`), /Wait until Claude Code is idle in this session/);
    await assert.rejects(executeExternalCommand(sdk, "show generated-none"), /Give one external session ID/);
    await assert.rejects(executeExternalCommand(sdk, "generated"), /Use \/external list/);

    const admitted = globalEvents(fixture.service.store).flatMap((event) => event.event_type === "application.phone_command_admitted" ? [event.payload.commandType] : []);
    assert.deepEqual(admitted, ["external.approval.respond", "external.approval.respond", "external.note.queue", "external.note.withdraw", "external.prompt.send", "external.prompt.send", "external.stop"]);

    const removal = await sdk.external.hooks.preview("remove");
    await sdk.external.hooks.remove(removal.digest);
    await assert.rejects(readFile(settingsPath, "utf8"), /ENOENT/, "the settings file Moguri created goes away with the hook");
    assert.match(await executeExternalCommand(sdk, "off"), /External sessions are off/);
    assert.equal((await sdk.external.status()).listener.state, "off");
  } finally { sdk.disconnect(); await fixture.close(); await removeGenerated(scratch); }
});
