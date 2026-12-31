import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { externalPreview, loopbackPeer, toolPreview } from "../apps/service/src/external-sessions.ts";
import { hookHandler, planHookInstall, planHookRemoval, unifiedDiff, wakeHandler, wakeHeaderPath } from "../apps/service/src/external-hooks.ts";
import { digest } from "../apps/service/src/store.ts";
import { EXTERNAL_HOOK_EVENTS, EXTERNAL_HOOK_PATH, defaultSettings, externalActionContext, externalMessageEffect, externalMessageHint, externalSessionActions, externalSessionsEnabled, externalStatusLine, externalSessionTitle, listedSessionState, parseClaudeAgents,
  type ExternalStatus } from "../packages/protocol/src/index.ts";
import { NATIVE, externalFixture, freePort, listed } from "./fixtures/external-sessions.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const status = async (fixture: Awaited<ReturnType<typeof externalFixture>>): Promise<ExternalStatus> => {
  const response = await fixture.runtime.query({ type: "external.status" });
  assert.equal(response.type, "external.status");
  return response.type === "external.status" ? response.status : assert.fail();
};
const preview = async (fixture: Awaited<ReturnType<typeof externalFixture>>, action: "install" | "remove") => {
  const response = await fixture.runtime.query({ type: "external.hooks.preview", action });
  return response.type === "external.hooks.preview" ? response.preview : assert.fail();
};
const USER_SETTINGS = `{
    "model": "generated-model",
    "permissions": {
        "allow": [
            "Bash(npm test)"
        ]
    },
    "hooks": {
        "Stop": [
            {
                "hooks": [
                    {
                        "type": "command",
                        "command": "echo generated"
                    }
                ]
            }
        ]
    }
}
`;

test("the list of Claude Code sessions is read by its documented fields, whatever else is in it", () => {
  const parsed = parseClaudeAgents(JSON.stringify([
    listed({ futureField: { nested: true } }),
    { id: "7c5dcf5d", cwd: "/generated/work/api", kind: "background", startedAt: 1_900_000_000_500, sessionId: NATIVE.background, state: "blocked", waitingFor: "permission prompt" },
    { cwd: "/generated/no-kind" }, "generated text", null, { kind: "interactive", cwd: 7 }, { kind: "teleported", cwd: "/generated/unknown-kind" },
  ]));
  assert.ok("sessions" in parsed);
  assert.equal(parsed.skipped, 5);
  assert.deepEqual(parsed.sessions.map((entry) => [entry.kind, entry.cwd, entry.sessionId, entry.id, listedSessionState(entry)]), [
    ["interactive", "/generated/work/app", NATIVE.terminal, null, "working"], ["background", "/generated/work/api", NATIVE.background, "7c5dcf5d", "waiting"]]);
  assert.ok("error" in parseClaudeAgents("generated banner\n[]"));
  assert.ok("error" in parseClaudeAgents('{"sessions":[]}'));
  assert.equal(listedSessionState({ kind: "background", state: "hibernating", status: null }), "idle", "an unknown word from a newer Claude Code is not a failure");
  assert.equal(listedSessionState({ kind: "background", state: "stopped", status: null }), "stopped");
  assert.equal(externalStatusLine({ state: "waiting", waitingFor: "permission prompt" }), "Waiting for you: permission prompt");
  assert.equal(externalSessionTitle({ name: null, cwd: "/generated/work/app" }), "app");
});

test("previews are one bounded line with likely secrets masked, and never a whole tool input", () => {
  assert.equal(externalPreview("npm test\n\n  --watch\u0007"), "npm test --watch");
  assert.equal(externalPreview("word ".repeat(200))?.length, 240);
  assert.equal(externalPreview(`/generated/work/${"a-long-folder-name/".repeat(6)}index.ts`)?.includes("redacted"), false, "a long path is not a secret");
  assert.equal(externalPreview(`key ${"A1b2".repeat(12)}`), "key [redacted]");
  assert.equal(externalPreview("curl -H 'Authorization: Bearer generatedsecretvalue123' https://example.invalid"), "curl -H 'Authorization: Bearer [redacted]' https://example.invalid");
  assert.equal(externalPreview("export GENERATED_TOKEN=sk-generated1234567890"), "export GENERATED_TOKEN=[redacted]");
  assert.equal(toolPreview({ file_path: "/generated/work/app/index.ts", content: "generated file body" }), "/generated/work/app/index.ts");
  assert.equal(toolPreview({ count: 3 }), null);
  assert.equal(externalPreview(undefined), null);
});

test("with the feature off nothing is started and no claude process runs", async () => {
  const fixture = await externalFixture({}, null);
  try {
    assert.equal(externalSessionsEnabled(defaultSettings()), false, "off by default");
    await fixture.list([listed()]);
    fixture.runtime.start();
    await fixture.runtime.sync();
    await fixture.runtime.poll();
    assert.deepEqual(await fixture.calls(), []);
    assert.deepEqual(fixture.events, []);
    const current = await status(fixture);
    assert.equal(current.enabled, false); assert.equal(current.pollMs, null); assert.equal(current.listener.state, "off");
    await assert.rejects(fixture.runtime.execute({ type: "external.refresh" }, fixture.finish), /External sessions are off/);
    await assert.rejects(fixture.runtime.execute({ type: "external.hooks.install", expectedDigest: "a".repeat(64), acknowledge: true }, fixture.finish), /Turn on external sessions/);
    assert.deepEqual(await readdir(join(fixture.home, ".claude")), [], "nothing was written to the Claude Code folder");
    assert.deepEqual(await fixture.calls(), []);
  } finally { await fixture.close(); }
});

test("the watcher lists external sessions, follows their state, and leaves out Moguri's own", async () => {
  const fixture = await externalFixture();
  try {
    fixture.projects.push({ id: "generated-project", name: "Generated", path: "/generated/work" }, { id: "generated-inner", name: "Inner", path: "/generated/work/app" });
    fixture.bind(NATIVE.own);
    await fixture.list([listed(), listed({ pid: 4102, sessionId: NATIVE.own, name: "Moguri's own run", cwd: "/generated/work/own" }),
      { id: "7c5dcf5d", cwd: "/generated/elsewhere", kind: "background", startedAt: 1_900_000_000_500, sessionId: NATIVE.background, state: "working", pid: 4103, status: "busy" }]);
    fixture.runtime.start();
    await fixture.runtime.execute({ type: "external.refresh" }, fixture.finish);
    const sessions = fixture.external().sessions;
    assert.deepEqual(sessions.map((session) => [session.nativeId, session.state, session.background, session.shortId, session.projectId, session.name]), [
      [NATIVE.terminal, "working", false, null, "generated-inner", "Generated terminal session"], [NATIVE.background, "working", true, "7c5dcf5d", null, null]]);
    assert.ok(sessions.every((session) => session.source.listed && !session.source.hooked && session.id.startsWith("ext_")));
    assert.equal(fixture.external().watch?.status, "ok");
    const calls = await fixture.calls();
    assert.ok(calls.length >= 1 && calls.every((call) => call.args.join(" ") === "agents --json --all" && call.cwd.endsWith("home") && call.managed === null));

    const before = fixture.events.length;
    await fixture.runtime.poll();
    assert.equal(fixture.events.length, before, "an unchanged listing commits nothing");

    await fixture.list([listed({ status: "waiting", waitingFor: "permission prompt" })]);
    await fixture.runtime.poll();
    const [terminal, background] = fixture.external().sessions;
    assert.deepEqual([terminal?.nativeId, terminal?.state, terminal?.waitingFor, terminal?.id], [NATIVE.terminal, "waiting", "permission prompt", sessions[0]?.id]);
    assert.deepEqual([background?.nativeId, background?.state, background?.source.listed], [NATIVE.background, "gone", false]);

    fixture.bind(NATIVE.terminal);
    await fixture.list([listed({ sessionId: NATIVE.terminal })]);
    await fixture.runtime.poll();
    assert.equal(fixture.external().sessions.find((session) => session.nativeId === NATIVE.terminal)?.state, "gone", "a session Moguri later binds stops being listed as external");
  } finally { await fixture.close(); }
});

test("a listing that fails or changes shape keeps the last list, backs off, and says why once", async () => {
  const fixture = await externalFixture({ listTimeoutMs: 400 });
  try {
    await fixture.list([listed()]);
    fixture.runtime.start();
    await fixture.runtime.execute({ type: "external.refresh" }, fixture.finish);
    assert.equal((await status(fixture)).pollMs, 3_600_000);
    await fixture.list("!fail");
    await fixture.runtime.poll(); await fixture.runtime.poll();
    assert.equal(fixture.external().watch?.status, "ok", "two failures are not reported");
    await fixture.runtime.poll(); await fixture.runtime.poll();
    const reports = fixture.events.filter((event) => event.event_type === "external.watch_reported" && event.payload.report.status === "failing");
    assert.equal(reports.length, 1);
    assert.match(fixture.external().watch?.diagnostic ?? "", /could not list its sessions: generated listing failure/);
    assert.equal((await status(fixture)).pollMs, 7_200_000, "three failures in a row slow the polling down");
    assert.equal(fixture.external().sessions[0]?.state, "working", "the last known list stays");

    await fixture.list('{"sessions": "a newer format"}');
    await fixture.runtime.poll();
    assert.equal(fixture.external().sessions.length, 1);
    await fixture.list("!hang");
    await fixture.runtime.poll();
    assert.equal(fixture.external().sessions.length, 1, "a listing that never answers is ended and changes nothing");

    await fixture.list([listed({ status: "idle" })]);
    await fixture.runtime.poll();
    assert.equal(fixture.external().watch?.status, "ok");
    assert.equal(fixture.external().sessions[0]?.state, "idle");
    assert.equal((await status(fixture)).pollMs, 3_600_000);

    await fixture.configure({ enabled: false });
    const calls = (await fixture.calls()).length;
    await fixture.runtime.poll();
    assert.equal((await fixture.calls()).length, calls, "turning the feature off stops the polling");
  } finally { await fixture.close(); }
});

test("with no client connected the watcher polls slowly", async () => {
  let clients = 0;
  const fixture = await externalFixture({ clients: () => clients });
  try {
    fixture.runtime.start();
    await fixture.runtime.sync();
    assert.equal((await status(fixture)).pollMs, 7_200_000);
    clients = 2;
    assert.equal((await status(fixture)).pollMs, 3_600_000);
  } finally { await fixture.close(); }
});

test("the hook install changes only its own entries, is bound to the shown diff, and is undone byte for byte", async () => {
  const fixture = await externalFixture();
  try {
    await writeFile(fixture.settingsPath, USER_SETTINGS, { mode: 0o600 });
    fixture.runtime.start();
    const port = await freePort();
    await fixture.configure({ enabled: true, hookPort: port });
    const shown = await preview(fixture, "install");
    assert.equal(shown.changes, true); assert.equal(shown.port, port); assert.equal(shown.settingsPath, fixture.settingsPath);
    assert.deepEqual(shown.warnings, []);
    assert.match(shown.diff, /^--- .*settings\.json\n\+\+\+ .*settings\.json\n@@ /);
    assert.match(shown.diff, new RegExp(`\\+\\s+"url": "http://127\\.0\\.0\\.1:${port}/v1/external/hooks/PermissionRequest"`));
    assert.ok(!shown.diff.split("\n").some((line) => line.startsWith("-") && !line.startsWith("---") && !/^-\s*[\]}]$/.test(line)), "nothing of the user's is removed");
    assert.equal(await readFile(fixture.settingsPath, "utf8"), USER_SETTINGS, "a preview writes nothing to the settings file");

    await assert.rejects(fixture.runtime.execute({ type: "external.hooks.install", expectedDigest: "0".repeat(64), acknowledge: true }, fixture.finish), /no longer what was shown/);
    await writeFile(fixture.settingsPath, USER_SETTINGS.replace("generated-model", "generated-other-model"));
    await assert.rejects(fixture.runtime.execute({ type: "external.hooks.install", expectedDigest: shown.digest, acknowledge: true }, fixture.finish), /no longer what was shown/);
    assert.equal(fixture.external().hooks, null);
    await writeFile(fixture.settingsPath, USER_SETTINGS);

    await fixture.runtime.execute({ type: "external.hooks.install", expectedDigest: shown.digest, acknowledge: true }, fixture.finish);
    const written = await readFile(fixture.settingsPath, "utf8"), parsed = JSON.parse(written) as { model: string; permissions: unknown; hooks: Record<string, { hooks: Record<string, unknown>[] }[]> };
    assert.equal(parsed.model, "generated-model"); assert.deepEqual(parsed.permissions, { allow: ["Bash(npm test)"] });
    assert.deepEqual(parsed.hooks.Stop?.[0], { hooks: [{ type: "command", command: "echo generated" }] }, "the user's own hook stays first and unchanged");
    assert.deepEqual(Object.keys(parsed.hooks).sort(), [...EXTERNAL_HOOK_EVENTS].sort());
    const token = await fixture.token(), wakeHeader = wakeHeaderPath(fixture.stateDir);
    for (const event of EXTERNAL_HOOK_EVENTS) assert.deepEqual(parsed.hooks[event]?.at(-1), { hooks: [hookHandler(event, port, token), ...(wakeHeader && (event === "Stop" || event === "SessionStart") ? [wakeHandler(port, wakeHeader)] : [])] });
    if (wakeHeader) assert.equal((await stat(wakeHeader)).mode & 0o777, 0o600, "only the user can read the waiting hook's header");
    assert.deepEqual(parsed.hooks.PermissionRequest?.[0]?.hooks[0], { type: "http", url: `http://127.0.0.1:${port}${EXTERNAL_HOOK_PATH}PermissionRequest`, timeout: 125,
      headers: { Authorization: `Bearer ${token}`, "X-Managed-By-Moguri": "$MANAGED_BY_MOGURI" }, allowedEnvVars: ["MANAGED_BY_MOGURI"] });
    assert.ok(written.includes('\n    "model"') && written.endsWith("}\n"), "the file keeps its indentation and final newline");
    if (process.platform !== "win32") assert.equal((await stat(fixture.settingsPath)).mode & 0o777, 0o600, "the file keeps its mode");

    const record = fixture.external().hooks;
    assert.deepEqual([record?.installed, record?.port, record?.tokenDigest, record?.fileDigest], [true, port, digest(token), digest(written)]);
    assert.ok(!JSON.stringify(fixture.events).includes(token), "the token never enters an event");
    assert.ok(!JSON.stringify(fixture.events).includes("generated-model"), "the user's settings never enter an event");
    assert.equal((await status(fixture)).listener.state, "listening");
    assert.equal((await preview(fixture, "install")).changes, false, "installing again changes nothing");

    const removal = await preview(fixture, "remove");
    await fixture.runtime.execute({ type: "external.hooks.remove", expectedDigest: removal.digest, acknowledge: true }, fixture.finish);
    assert.equal(await readFile(fixture.settingsPath, "utf8"), USER_SETTINGS, "an untouched file goes back to its exact earlier bytes");
    assert.equal(fixture.external().hooks?.installed, false);
    assert.equal((await status(fixture)).listener.state, "off");
    assert.deepEqual(await readdir(fixture.stateDir), [], "the token and the saved copy are gone");
  } finally { await fixture.close(); }
});

test("removing the hook after the user edited the file takes out only what Moguri wrote", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed();
    assert.deepEqual(Object.keys(JSON.parse(await readFile(fixture.settingsPath, "utf8")) as object), ["hooks"], "a missing settings file is created with only the hooks");
    const edited = JSON.parse(await readFile(fixture.settingsPath, "utf8")) as { hooks: Record<string, unknown[]>; theme?: string };
    edited.theme = "generated-dark";
    edited.hooks.Stop?.unshift({ matcher: "", hooks: [{ type: "command", command: "echo mine" }] });
    edited.hooks.PreToolUse = [{ matcher: "Bash", hooks: [{ type: "http", url: "http://127.0.0.1:9/generated" }] }];
    await writeFile(fixture.settingsPath, JSON.stringify(edited, null, 2));
    const shown = await preview(fixture, "remove");
    await fixture.runtime.execute({ type: "external.hooks.remove", expectedDigest: shown.digest, acknowledge: true }, fixture.finish);
    assert.deepEqual(JSON.parse(await readFile(fixture.settingsPath, "utf8")), { theme: "generated-dark", hooks: {
      Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo mine" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "http", url: "http://127.0.0.1:9/generated" }] }] } });

    const again = await fixture.installed();
    const changed = JSON.parse(await readFile(fixture.settingsPath, "utf8")) as { hooks: Record<string, { hooks: { timeout?: number }[] }[]> };
    changed.hooks.Stop!.at(-1)!.hooks[0]!.timeout = 99;
    const text = JSON.stringify(changed, null, 2);
    await writeFile(fixture.settingsPath, text);
    const refused = await preview(fixture, "remove");
    assert.equal(refused.changes, false);
    assert.ok(refused.warnings.some((warning) => warning.includes(`Stop: http://127.0.0.1:${again}`)));
    await assert.rejects(fixture.runtime.execute({ type: "external.hooks.remove", expectedDigest: refused.digest, acknowledge: true }, fixture.finish), /changed after Moguri wrote them/);
    assert.equal(await readFile(fixture.settingsPath, "utf8"), text, "the file is left alone");
    assert.equal(fixture.external().hooks?.installed, true);
    assert.notEqual(port, 0);
  } finally { await fixture.close(); }
});

test("a settings file Moguri cannot change safely is refused with the reason", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    await fixture.configure({ enabled: true, hookPort: await freePort() });
    const refusedWith = async (text: string, reason: RegExp) => {
      await writeFile(fixture.settingsPath, text);
      await assert.rejects(preview(fixture, "install"), reason);
      assert.equal(await readFile(fixture.settingsPath, "utf8"), text);
    };
    await refusedWith("{ // generated comment\n}", /not valid JSON/);
    await refusedWith("[]", /does not hold a JSON object/);
    await refusedWith('{"hooks": []}', /"hooks" value .* is not an object/);
    await refusedWith('{"hooks": {"Stop": {"hooks": []}}}', /not in the shape Claude Code documents/);
    await refusedWith('{"disableAllHooks": true}', /Hooks are turned off/);
    await refusedWith('{"allowedHttpHookUrls": ["https://hooks.example.invalid/*"]}', /limits HTTP hooks/);
    await writeFile(fixture.settingsPath, '{"allowedHttpHookUrls": ["http://127.0.0.1:*"]}');
    assert.equal((await preview(fixture, "install")).changes, true);

    await writeFile(fixture.settingsPath, "{}");
    await writeFile(join(fixture.directory, "managed", "managed-settings.json"), JSON.stringify({ allowManagedHooksOnly: true }));
    await assert.rejects(preview(fixture, "install"), /allows only its own hooks/);
    await writeFile(join(fixture.directory, "managed", "managed-settings.json"), "{}");
    await mkdir(join(fixture.directory, "managed", "managed-settings.d"));
    await writeFile(join(fixture.directory, "managed", "managed-settings.d", "10-generated.json"), JSON.stringify({ allowedHttpHookUrls: ["https://hooks.example.invalid/*"] }));
    await assert.rejects(preview(fixture, "install"), /does not list Moguri's local address/);
    await writeFile(join(fixture.directory, "managed", "managed-settings.d", "10-generated.json"), "{}");

    if (process.platform !== "win32") {
      await chmod(fixture.settingsPath, 0o644);
      assert.ok((await preview(fixture, "install")).warnings.some((warning) => warning.includes("Other accounts on this computer can read this file")));
      const outside = join(fixture.directory, "outside.json");
      await writeFile(outside, "{}");
      await writeFile(join(fixture.home, ".claude", "settings.json.keep"), "");
      const { rm } = await import("node:fs/promises");
      await rm(fixture.settingsPath);
      await symlink(outside, fixture.settingsPath);
      await assert.rejects(preview(fixture, "install"), /outside your home folder/);
      assert.equal(await readFile(outside, "utf8"), "{}");
    }
  } finally { await fixture.close(); }
});

test("the diff helpers plan exact bytes without touching a file", () => {
  const path = "/generated/home/.claude/settings.json", token = "a".repeat(64);
  const wake = "/generated/it's/external-wake-header";
  const fresh = planHookInstall(path, null, 47_843, token, wake);
  assert.equal(fresh.before, null);
  assert.match(fresh.diff, /^--- \/dev\/null\n\+\+\+ \/generated\/home\/\.claude\/settings\.json\n@@ -0,0 \+1,\d+ @@\n\+\{/);
  const tabs = planHookInstall(path, '{\r\n\t"model": "generated"\r\n}\r\n', 47_843, token, wake);
  assert.ok(tabs.after?.startsWith('{\r\n\t"model": "generated",\r\n\t"hooks": {\r\n\t\t"SessionStart"') && tabs.after.endsWith("}\r\n"));
  assert.deepEqual(tabs.warnings, []);
  assert.equal(planHookInstall(path, '{"model":"generated"}', 47_843, token, wake).warnings.length, 1, "a compact file is rewritten with a warning");
  const moved = planHookInstall(path, fresh.after, 50_000, "b".repeat(64), wake);
  assert.equal((JSON.parse(moved.after ?? "") as { hooks: Record<string, unknown[]> }).hooks.Stop?.length, 1, "a stale Moguri entry is replaced, not doubled");
  assert.notEqual(moved.digest, fresh.digest);
  const removal = planHookRemoval(path, fresh.after, 47_843, token, wake, null);
  const older = planHookInstall(path, null, 47_843, token, null);
  assert.equal(planHookRemoval(path, older.after, 47_843, token, wake, null).after, "{}\n", "an install from before the waiting hook is taken out whole");
  assert.equal((JSON.parse(planHookInstall(path, older.after, 47_843, token, wake).after ?? "") as { hooks: { Stop: { hooks: unknown[] }[] } }).hooks.Stop[0]?.hooks.length, 2, "installing again adds it");
  assert.ok(!fresh.after?.split("asyncRewake")[0]?.split('"command": ')[1]?.includes(token), "the token never shows in a process list");
  assert.equal(removal.after, "{}\n");
  assert.equal(planHookRemoval(path, fresh.after, 47_843, token, wake, { existed: false, text: "", fileDigest: digest(fresh.after ?? "") }).after, null, "a file Moguri created and nobody changed is removed again");
  assert.equal(planHookRemoval(path, fresh.after, 47_843, null, wake, null).edited.length, EXTERNAL_HOOK_EVENTS.length + 2, "without the token nothing can be proven Moguri's");
  assert.equal(unifiedDiff(path, "a\nb\n", "a\nb\n"), "");
  assert.equal(unifiedDiff(path, "a\nb\nc\n", "a\nx\nc\n"), `--- ${path}\n+++ ${path}\n@@ -1,3 +1,3 @@\n a\n-b\n+x\n c\n`);
});

test("the listener answers only a loopback caller with its own token, the exact host and no browser origin", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), payload = { session_id: NATIVE.terminal, cwd: "/generated/work/app", transcript_path: "/generated/t.jsonl", prompt: "generated prompt" };
    const ok = await fixture.hook(port, "UserPromptSubmit", payload);
    assert.deepEqual([ok.status, ok.body], [200, ""]);
    const count = () => fixture.events.filter((event) => event.event_type === "external.activity_observed").length;
    assert.equal(count(), 1);
    for (const [headers, expected, raw] of [
      [{ authorization: "Bearer " + "0".repeat(64) }, 401], [{ authorization: await fixture.token() }, 401], [{ authorization: "" }, 401],
      [{ host: `localhost:${port}` }, 403], [{ host: "attacker.example.invalid" }, 403], [{ host: `127.0.0.1:${port + 1}` }, 403],
      [{ origin: "https://attacker.example.invalid" }, 403], [{ origin: "null" }, 403], [{ "sec-fetch-site": "cross-site" }, 403], [{ "sec-fetch-site": "same-origin" }, 403],
      [{ "content-type": "text/plain" }, 415], [{}, 400, "{not json"], [{}, 400, JSON.stringify({ hook_event_name: "Stop", session_id: NATIVE.terminal })],
      [{}, 400, JSON.stringify({ hook_event_name: "UserPromptSubmit" })], [{}, 413, JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: NATIVE.terminal, prompt: "x".repeat(17 * 1024 * 1024) })],
    ] as [Record<string, string>, number, string?][]) {
      const refused = await fixture.hook(port, "UserPromptSubmit", payload, headers, raw).catch((error: NodeJS.ErrnoException) => ({ status: error.code === "ECONNRESET" || error.code === "EPIPE" ? 413 : -1, body: "" }));
      assert.deepEqual([refused.status, refused.body], [expected, ""], JSON.stringify(headers));
    }
    assert.equal(count(), 1, "a refused call records nothing");
    for (const method of ["GET", "OPTIONS", "PUT"]) {
      const response = await fetch(`http://127.0.0.1:${port}${EXTERNAL_HOOK_PATH}UserPromptSubmit`, { method, headers: { authorization: `Bearer ${await fixture.token()}` } });
      assert.equal(response.status, 404); assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/external/approvals`, { method: "POST", headers: { authorization: `Bearer ${await fixture.token()}`, "content-type": "application/json" }, body: "{}" })).status, 404,
      "the listener has no route that answers an approval");
    assert.equal((await status(fixture)).dropped.refused, 19);

    assert.ok(loopbackPeer("127.0.0.1") && loopbackPeer("::1") && loopbackPeer("::ffff:127.0.0.1"));
    assert.ok(!loopbackPeer("192.0.2.7") && !loopbackPeer("::ffff:192.0.2.7") && !loopbackPeer(undefined));
    const address = Object.values(networkInterfaces()).flat().find((entry) => entry && !entry.internal && entry.family === "IPv4")?.address;
    if (address) await assert.rejects(fetch(`http://${address}:${port}${EXTERNAL_HOOK_PATH}Stop`, { method: "POST", signal: AbortSignal.timeout(3_000) }), "the listener is not bound to any other interface");
  } finally { await fixture.close(); }
});

test("hook calls become bounded activity; Moguri's own runs and unknown events are dropped", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app", transcript_path: "/generated/home/.claude/projects/p/t.jsonl" };
    const secret = "generated-file-body-that-must-not-be-stored";
    await fixture.hook(port, "SessionStart", { ...base, source: "startup" });
    await fixture.hook(port, "UserPromptSubmit", { ...base, prompt: `Refactor the parser\n${"and more ".repeat(100)}` });
    await fixture.hook(port, "PostToolUse", { ...base, tool_name: "Write", tool_input: { file_path: "/generated/work/app/parser.ts", content: secret }, tool_response: { output: secret } });
    await fixture.hook(port, "PostToolUseFailure", { ...base, tool_name: "Bash", tool_input: { command: "npm test" }, error: secret });
    await fixture.hook(port, "Notification", { ...base, message: "Claude needs your permission to use Bash", notification_type: "permission_prompt" });
    let session = fixture.external().sessions[0];
    assert.deepEqual([session?.nativeId, session?.state, session?.waitingFor, session?.source, session?.transcriptPath, session?.cwd],
      [NATIVE.terminal, "waiting", "permission prompt", { listed: false, hooked: true }, base.transcript_path, base.cwd]);
    await fixture.hook(port, "Stop", { ...base, last_assistant_message: "The parser is refactored." });
    session = fixture.external().sessions[0];
    assert.deepEqual([session?.state, session?.summary], ["idle", "The parser is refactored."]);
    const response = await fixture.runtime.query({ type: "external.activity", id: session!.id });
    assert.equal(response.type, "external.activity");
    const activity = response.type === "external.activity" ? response.activity : [];
    assert.deepEqual(activity.map((entry) => [entry.kind, entry.tool, entry.outcome]), [["session_start", null, null], ["prompt", null, null], ["tool", "Write", "ok"], ["tool", "Bash", "failed"],
      ["notification", null, null], ["stop", null, null]]);
    assert.equal(activity[1]?.preview?.length, 240);
    assert.equal(activity[2]?.preview, "/generated/work/app/parser.ts");
    assert.ok(!JSON.stringify(fixture.events).includes(secret), "tool input bodies and results are never stored");
    const limited = await fixture.runtime.query({ type: "external.activity", id: session!.id, limit: 2 });
    assert.deepEqual(limited.type === "external.activity" && limited.activity.map((entry) => entry.kind), ["notification", "stop"]);

    const before = fixture.events.length;
    assert.equal((await fixture.hook(port, "Stop", base, { "x-managed-by-moguri": "1" })).status, 200);
    fixture.bind(NATIVE.own);
    const bound = fixture.events.length;
    assert.equal((await fixture.hook(port, "Stop", { ...base, session_id: NATIVE.own })).status, 200);
    assert.equal((await fixture.hook(port, "PreCompact", base)).status, 200);
    assert.equal(fixture.events.length, bound); assert.equal(bound, before + 1);
    const dropped = (await status(fixture)).dropped;
    assert.deepEqual([dropped.own, dropped.unknownEvent], [2, 1]);

    await fixture.list([listed()]);
    await fixture.runtime.poll();
    assert.equal(fixture.external().sessions.length, 1, "the listed session and the hooked one are the same record");
    assert.deepEqual(fixture.external().sessions[0]?.source, { listed: true, hooked: true });
    await fixture.hook(port, "SessionEnd", { ...base, reason: "prompt_input_exit" });
    assert.equal(fixture.external().sessions[0]?.state, "working", "a listed session's end is left to the listing");
    await fixture.hook(port, "SessionEnd", { ...base, session_id: NATIVE.background, reason: "other" });
    assert.equal(fixture.external().sessions.find((entry) => entry.nativeId === NATIVE.background)?.state, "gone");
  } finally { await fixture.close(); }
});

test("a flood of hook calls is cut off without failing Claude Code", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app" };
    for (let batch = 0; batch < 13; batch++) await Promise.all(Array.from({ length: 50 }, () => fixture.hook(port, "PostToolUse", { ...base, tool_name: "Read", tool_input: { file_path: "/generated/a" } })));
    assert.equal(fixture.events.filter((event) => event.event_type === "external.activity_observed").length, 600);
    assert.equal((await status(fixture)).dropped.rateLimited, 50);
    fixture.advance(61_000);
    await fixture.hook(port, "PostToolUse", { ...base, tool_name: "Read", tool_input: { file_path: "/generated/a" } });
    assert.equal(fixture.events.filter((event) => event.event_type === "external.activity_observed").length, 601);
  } finally { await fixture.close(); }
});

test("a taken port is reported and no other port is tried", async () => {
  const fixture = await externalFixture();
  const blocker = createServer();
  try {
    fixture.runtime.start();
    const port = await freePort();
    await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));
    await fixture.configure({ enabled: true, hookPort: port });
    const shown = await preview(fixture, "install");
    await fixture.runtime.execute({ type: "external.hooks.install", expectedDigest: shown.digest, acknowledge: true }, fixture.finish);
    const listener = (await status(fixture)).listener;
    assert.equal(listener.state, "port-taken"); assert.equal(listener.port, port);
    assert.match(listener.diagnostic ?? "", new RegExp(`Port ${port} on this computer is already in use.*no other port was tried`));
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await fixture.runtime.sync();
    assert.equal((await status(fixture)).listener.state, "listening", "the listener comes back once the port is free");
    assert.equal((await fixture.hook(port, "Stop", { session_id: NATIVE.terminal })).status, 200);
  } finally { if (blocker.listening) blocker.close(); await fixture.close(); }
});

test("turning the feature off takes the hook out again, and leaves entries someone changed", async () => {
  const fixture = await externalFixture();
  try {
    await writeFile(fixture.settingsPath, USER_SETTINGS, { mode: 0o600 });
    fixture.runtime.start();
    const port = await fixture.installed(), token = await fixture.token();
    await fixture.configure({ enabled: false });
    assert.equal(await readFile(fixture.settingsPath, "utf8"), USER_SETTINGS, "the file is back to its exact earlier bytes");
    assert.deepEqual([fixture.external().hooks?.installed, (await status(fixture)).listener.state, (await status(fixture)).listener.diagnostic], [false, "off", null]);
    assert.deepEqual(await readdir(fixture.stateDir), []);
    await assert.rejects(fixture.hook(port, "Stop", { session_id: NATIVE.terminal }, { authorization: `Bearer ${token}` }), "with the feature off nothing listens");

    const again = await fixture.installed();
    const changed = JSON.parse(await readFile(fixture.settingsPath, "utf8")) as { hooks: Record<string, { hooks: { timeout?: number }[] }[]> };
    changed.hooks.Stop!.at(-1)!.hooks[0]!.timeout = 99;
    const text = JSON.stringify(changed, null, 2);
    await writeFile(fixture.settingsPath, text);
    await fixture.configure({ enabled: false });
    assert.equal(await readFile(fixture.settingsPath, "utf8"), text, "a file with a changed entry is left alone");
    const left = await status(fixture);
    assert.equal(fixture.external().hooks?.installed, true);
    assert.match(left.listener.diagnostic ?? "", new RegExp(`External sessions are off, but Moguri's hook is still in .*settings\\.json: these entries were changed after Moguri wrote them: Stop: http://127\\.0\\.0\\.1:${again}`));
  } finally { await fixture.close(); }
});

test("a transcript is read on demand from Claude Code's own folder and never stored", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), folder = join(fixture.home, ".claude", "projects", "generated"), path = join(folder, "t.jsonl");
    await mkdir(folder, { recursive: true });
    await writeFile(path, [
      { type: "user", message: { role: "user", content: "Refactor the generated parser" }, timestamp: "2030-01-01T10:00:00.000Z" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "On it." }, { type: "tool_use", name: "Read", input: { file_path: "/generated/a" } }] } },
      { type: "summary", summary: "generated" }, { type: "user", isMeta: true, message: { role: "user", content: "meta" } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\nnot json\n");
    await fixture.hook(port, "Stop", { session_id: NATIVE.terminal, cwd: "/generated/work/app", transcript_path: path });
    const id = fixture.external().sessions[0]!.id, read = await fixture.runtime.query({ type: "external.transcript", id });
    assert.deepEqual(read.type === "external.transcript" && read.entries, [{ role: "user", text: "Refactor the generated parser", at: "2030-01-01T10:00:00.000Z" }, { role: "assistant", text: "On it.\n[tool: Read]", at: null }]);
    assert.ok(!JSON.stringify(fixture.events).includes("Refactor the generated parser"));
    await writeFile(path, "generated binary \u0000 format\nmore\n");
    await assert.rejects(fixture.runtime.query({ type: "external.transcript", id }), /writes a transcript Moguri cannot read/);
    const outside = join(fixture.directory, "outside.jsonl");
    await writeFile(outside, "{}\n");
    await fixture.hook(port, "Stop", { session_id: NATIVE.background, cwd: "/generated/work/app", transcript_path: outside });
    await assert.rejects(fixture.runtime.query({ type: "external.transcript", id: fixture.external().sessions.find((entry) => entry.nativeId === NATIVE.background)!.id }), /not a Claude Code transcript/);
    await assert.rejects(fixture.runtime.query({ type: "external.transcript", id: "ext_missing" }), /no longer listed/);
  } finally { await fixture.close(); }
});

const PERMISSION = { session_id: NATIVE.terminal, cwd: "/generated/work/app", permission_mode: "default", tool_name: "Bash",
  tool_input: { command: "npm publish", description: "generated-tool-input-body-that-must-not-be-stored" }, permission_suggestions: [{ type: "addRules", rules: ["generated-suggestion"] }] };
const waiting = (fixture: Awaited<ReturnType<typeof externalFixture>>) => fixture.until(() => fixture.external().approvals.find((approval) => approval.status === "waiting"));
const respond = (fixture: Awaited<ReturnType<typeof externalFixture>>, requestId: string, allow: boolean) =>
  fixture.runtime.execute({ type: "external.approval.respond", requestId, allow }, fixture.finish);

test("a permission request answered in time reaches the one hook call that asked, once", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), call = fixture.hook(port, "PermissionRequest", PERMISSION);
    const approval = await waiting(fixture);
    assert.deepEqual([approval.tool, approval.preview, approval.status], ["Bash", "npm publish", "waiting"]);
    assert.equal(Date.parse(approval.expiresAt) - Date.parse(approval.requestedAt), 25_000, "the wait is 25 seconds unless the user changes it");
    assert.deepEqual([fixture.external().sessions[0]?.state, fixture.external().sessions[0]?.waitingFor], ["waiting", "permission prompt"]);
    await assert.rejects(respond(fixture, "generated-unknown-request", true), /not known/);
    await respond(fixture, approval.id, true);
    const answer = await call;
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    assert.equal(fixture.external().approvals[0]?.status, "allowed");
    await assert.rejects(respond(fixture, approval.id, false), /already answered\. Nothing was sent again/);
    assert.equal(fixture.external().approvals[0]?.status, "allowed", "a replayed answer changes nothing");

    const second = fixture.hook(port, "PermissionRequest", PERMISSION), next = await waiting(fixture);
    assert.notEqual(next.id, approval.id, "every hook call gets its own request id");
    await respond(fixture, next.id, false);
    assert.deepEqual(JSON.parse((await second).body), { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Denied by the user from Moguri." } } });
    assert.deepEqual(fixture.external().approvals.map((entry) => entry.status), ["denied", "allowed"]);
    const stored = JSON.stringify(fixture.events);
    assert.ok(!stored.includes("generated-tool-input-body") && !stored.includes("generated-suggestion"), "only the tool name and one bounded preview are recorded");
    assert.deepEqual(fixture.events.filter((event) => event.event_type === "external.approval_answered").map((event) => event.event_type === "external.approval_answered" && [event.payload.allow, event.payload.actor]),
      [[true, "user"], [false, "user"]]);
  } finally { await fixture.close(); }
});

test("a permission request nobody answers falls back to Claude Code's own prompt, and a late answer is refused", async () => {
  const fixture = await externalFixture({ approvalWaitMs: 150 });
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), started = Date.now(), answer = await fixture.hook(port, "PermissionRequest", PERMISSION);
    assert.deepEqual([answer.status, answer.body], [200, ""], "no decision: Claude Code asks in its terminal");
    assert.ok(Date.now() - started >= 140);
    const approval = fixture.external().approvals[0]!;
    assert.deepEqual([approval.status, approval.expiry], ["expired", "timeout"]);
    await assert.rejects(respond(fixture, approval.id, true), /no longer waiting in Moguri: nobody answered in time\. Answer it in the Claude Code terminal/);
    assert.equal(fixture.events.filter((event) => event.event_type === "external.approval_answered").length, 0);
  } finally { await fixture.close(); }
});

test("a permission request ends when Claude Code hangs up, when the feature goes off, and when Moguri restarts", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), token = await fixture.token();
    const controller = new AbortController();
    const hung = fetch(`http://127.0.0.1:${port}${EXTERNAL_HOOK_PATH}PermissionRequest`, { method: "POST", signal: controller.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ hook_event_name: "PermissionRequest", ...PERMISSION }) }).catch(() => null);
    const first = await waiting(fixture);
    controller.abort(); await hung;
    await fixture.until(() => fixture.external().approvals.find((approval) => approval.id === first.id)?.expiry === "closed");
    await assert.rejects(respond(fixture, first.id, true), /Claude Code stopped waiting for it/);

    const held = fixture.hook(port, "PermissionRequest", PERMISSION).catch(() => ({ status: 0, body: "" })), second = await waiting(fixture);
    await fixture.configure({ enabled: false });
    assert.deepEqual([(await held).body, fixture.external().approvals.find((approval) => approval.id === second.id)?.expiry], ["", "disabled"]);

    fixture.events.push({ ...fixture.events.at(-1)!, seq: fixture.events.length + 1, event_type: "external.approval_requested",
      payload: { approval: { id: "generated-left-open", externalSessionId: second.externalSessionId, tool: "Bash", preview: null, requestedAt: second.requestedAt, expiresAt: second.expiresAt } } } as typeof fixture.events[number]);
    const restarted = await externalFixture({}, { enabled: true });
    try {
      for (const event of fixture.events) restarted.replay(event);
      restarted.runtime.start();
      assert.deepEqual(restarted.external().approvals.find((approval) => approval.id === "generated-left-open")?.expiry, "restart");
      await assert.rejects(respond(restarted, "generated-left-open", true), /Moguri restarted/);
    } finally { await restarted.close(); }
  } finally { await fixture.close(); }
});

test("with nobody connected, or too many requests open, Claude Code is not kept waiting", async () => {
  let clients = 0;
  const fixture = await externalFixture({ clients: () => clients });
  try {
    fixture.runtime.start();
    const port = await fixture.installed();
    assert.deepEqual(await fixture.hook(port, "PermissionRequest", PERMISSION), { status: 200, body: "" });
    assert.deepEqual(fixture.external().approvals, []);
    assert.equal(fixture.external().sessions[0]?.state, "waiting", "the session still shows that it needs the user");
    clients = 1;
    const held = Array.from({ length: 20 }, () => fixture.hook(port, "PermissionRequest", PERMISSION));
    await fixture.until(() => fixture.external().approvals.length === 20);
    assert.deepEqual(await fixture.hook(port, "PermissionRequest", PERMISSION), { status: 200, body: "" }, "the twenty-first open request gets no decision at once");
    for (const approval of fixture.external().approvals) await respond(fixture, approval.id, true);
    assert.ok((await Promise.all(held)).every((answer) => answer.body.includes('"allow"')));
  } finally { await fixture.close(); }
});

const BACKGROUND = { id: "7c5dcf5d", cwd: "", kind: "background", startedAt: 1_900_000_000_500, sessionId: NATIVE.background, state: "working", pid: 4103, status: "busy", name: "Generated background session" };
const context = (fixture: Awaited<ReturnType<typeof externalFixture>>, phone = false) => externalActionContext(fixture.snapshot(), { phone });

test("a note waits for the session and is handed over once, at its next stop or prompt", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    await fixture.list([listed()]);
    await fixture.runtime.execute({ type: "external.refresh" }, fixture.finish);
    const id = fixture.external().sessions[0]!.id, queue = (text: string) => fixture.runtime.execute({ type: "external.note.queue", id, text }, fixture.finish);
    assert.deepEqual(externalSessionActions(fixture.external().sessions[0]!, context(fixture)).note, { available: false, reason: "This goes through Moguri's hook in Claude Code. Install it first." });
    await assert.rejects(queue("generated note"), /Install it first/);
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app" };
    assert.equal(externalSessionActions(fixture.external().sessions[0]!, context(fixture)).note.available, true);
    await assert.rejects(queue("   "), /Write the note first/);
    const first = await queue("Use the generated parser, not the old one."), second = await queue("And keep the tests green.");
    assert.deepEqual(fixture.external().sessions[0]?.notes.map((note) => note.text), ["Use the generated parser, not the old one.", "And keep the tests green."]);
    await fixture.runtime.execute({ type: "external.note.withdraw", noteId: second.id! }, fixture.finish);
    await assert.rejects(fixture.runtime.execute({ type: "external.note.withdraw", noteId: second.id! }, fixture.finish), /no longer waiting/);

    const stop = await fixture.hook(port, "Stop", { ...base, stop_hook_active: false, last_assistant_message: "Done." });
    assert.deepEqual(JSON.parse(stop.body), { decision: "block", reason: "The user sent this message through Moguri while you were working:\n\nUse the generated parser, not the old one.\n\nStart your reply by quoting it in short: this chat does not show the user that it arrived." });
    assert.deepEqual([fixture.external().sessions[0]?.notes, fixture.external().sessions[0]?.state], [[], "working"]);
    assert.deepEqual(fixture.events.filter((event) => event.event_type === "external.note_delivered").map((event) => event.event_type === "external.note_delivered" && [event.payload.noteId, event.payload.via]), [[first.id, "stop"]]);
    assert.deepEqual(await fixture.hook(port, "Stop", { ...base, stop_hook_active: true }), { status: 200, body: "" }, "a delivered note is never handed over twice");
    assert.equal(fixture.external().sessions[0]?.state, "idle");

    await queue("First."); await queue("Second.");
    const prompt = await fixture.hook(port, "UserPromptSubmit", { ...base, prompt: "generated prompt" });
    assert.deepEqual(JSON.parse(prompt.body), { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "The user sent these messages through Moguri while you were working:\n\nFirst.\n\nSecond.\n\nStart your reply by quoting them in short: this chat does not show the user that they arrived." } });
    assert.deepEqual(fixture.external().sessions[0]?.notes, []);

    for (let index = 0; index < 10; index++) await queue(`Generated note ${index} ${"x ".repeat(2_000)}`);
    await assert.rejects(queue("One too many."), /10 notes are already waiting/);
    const partial = JSON.parse((await fixture.hook(port, "Stop", base)).body) as { reason: string };
    assert.ok(partial.reason.length < 10_000 && partial.reason.includes("Generated note 0") && !partial.reason.includes("Generated note 9"));
    assert.equal(fixture.external().sessions[0]?.notes.length, 8, "what does not fit waits for the next stop");

    await fixture.list([]);
    await fixture.runtime.poll();
    await fixture.hook(port, "SessionEnd", { ...base, reason: "other" });
    await assert.rejects(queue("Too late."), /This session has ended/);
  } finally { await fixture.close(); }
});

/** Starts the waiting hook exactly as it stands in the settings file, the way Claude Code runs a shell hook. */
async function waitingHook(fixture: Awaited<ReturnType<typeof externalFixture>>, payload: Record<string, unknown>, env: Record<string, string> = {}) {
  const settings = JSON.parse(await readFile(fixture.settingsPath, "utf8")) as { hooks: { Stop: { hooks: { type: string; command?: string; asyncRewake?: boolean }[] }[] } };
  const handler = settings.hooks.Stop[0]!.hooks.find((entry) => entry.type === "command")!;
  assert.equal(handler.asyncRewake, true);
  const child = spawn("sh", ["-c", handler.command!], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const ended = new Promise<{ code: number | null; stderr: string }>((resolve) => child.once("close", (code) => resolve({ code, stderr })));
  child.stdin.end(JSON.stringify({ hook_event_name: "Stop", ...payload }));
  return { ended, running: () => child.exitCode === null };
}

test("a message wakes an idle session, and a working one reads it after its current tool call", { skip: process.platform === "win32" && "The waiting hook is not installed on Windows.", timeout: ciTime(45_000) }, async () => {
  const fixture = await externalFixture({ wakeHoldMs: 150 });
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app" };
    const session = () => fixture.external().sessions[0]!, send = (text: string) => fixture.runtime.execute({ type: "external.note.queue", id: session().id, text }, fixture.finish);
    await fixture.hook(port, "Stop", { ...base, last_assistant_message: "Done." });
    assert.equal(session().state, "idle");

    const idle = await waitingHook(fixture, base);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(idle.running(), true, "the hook asks again after each held call");
    await send("Now ship the 'generated' part.\nThen $(stop).");
    assert.deepEqual(await idle.ended, { code: 2, stderr: "The user sent this message through Moguri. Treat it as the user's next prompt:\n\nNow ship the 'generated' part.\nThen $(stop).\n\nStart your reply by quoting it in short: this chat does not show the user that it arrived.\n" });
    assert.deepEqual([session().notes, session().state], [[], "working"]);

    const later = await waitingHook(fixture, base);
    await send("Use the other parser.");
    const call = { ...base, tool_name: "Read", tool_input: { file_path: "generated.ts" } };
    assert.equal((await fixture.hook(port, "PostToolUse", { ...call, agent_id: "generated-subagent" })).body, "", "a subagent does not get the session's message");
    assert.equal(session().notes.length, 1);
    assert.deepEqual(JSON.parse((await fixture.hook(port, "PostToolUse", call)).body), { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "The user sent this message through Moguri while you were working:\n\nUse the other parser.\n\nStart your reply by quoting it in short: this chat does not show the user that it arrived." } });
    assert.deepEqual(session().notes, []);
    assert.equal(later.running(), true, "a working session is not woken");

    await fixture.hook(port, "Stop", base);
    const newest = await waitingHook(fixture, base);
    assert.equal((await Promise.race([later.ended, newest.ended])).code, 0, "a session keeps one waiting hook");
    const kept = later.running() ? later : newest;
    assert.deepEqual(await (await waitingHook(fixture, base, { MANAGED_BY_MOGURI: "1" })).ended, { code: 0, stderr: "" }, "Moguri's own runs never wait");
    await fixture.configure({ enabled: false });
    assert.equal((await kept.ended).code, 0, "turning the feature off ends it");
  } finally { await fixture.close(); }
});

test("only a session whose waiting hook is connected is said to wake, also between its calls", { skip: process.platform === "win32" && "The waiting hook is not installed on Windows.", timeout: ciTime(45_000) }, async () => {
  const fixture = await externalFixture({ wakeHoldMs: 150 });
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app" };
    const session = () => fixture.external().sessions[0]!;
    await fixture.hook(port, "Stop", base);
    assert.equal(externalMessageEffect(session()), "wait", "the hook was installed after this session's last stop, so nothing waits for a message");
    assert.match(externalMessageHint(session()), /can't wake this session yet/);

    const idle = await waitingHook(fixture, base);
    for (let index = 0; index < 100 && !session().source.wakes; index++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(externalMessageEffect(session()), "wake");
    for (let index = 0; index < 20; index++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      await fixture.runtime.poll();
      assert.equal(session().source.wakes, true, "a hook that calls again still counts");
    }
    await fixture.runtime.execute({ type: "external.note.queue", id: session().id, text: "Generated wake" }, fixture.finish);
    assert.equal((await idle.ended).code, 2);
    assert.equal(externalMessageEffect(session()), "steer");
    await fixture.hook(port, "Stop", base);
    assert.equal(session().source.wakes, undefined, "the hook that woke it is used up");
  } finally { await fixture.close(); }
});

test("a tool call with a large result still hands over the message", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app" };
    await fixture.hook(port, "UserPromptSubmit", { ...base, prompt: "Generated" });
    await fixture.runtime.execute({ type: "external.note.queue", id: fixture.external().sessions[0]!.id, text: "Generated steer" }, fixture.finish);
    const reply = await fixture.hook(port, "PostToolUse", { ...base, tool_name: "Read", tool_input: { file_path: "generated.png" }, tool_response: "x".repeat(2 * 1024 * 1024) });
    assert.equal(reply.status, 200);
    assert.match(reply.body, /Generated steer/);
    assert.match(reply.body, /Start your reply by quoting it/);
  } finally { await fixture.close(); }
});

test("a message sent while no hook waits is handed over as soon as one does", { skip: process.platform === "win32" && "The waiting hook is not installed on Windows.", timeout: ciTime(45_000) }, async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    const port = await fixture.installed(), base = { session_id: NATIVE.terminal, cwd: "/generated/work/app" };
    await fixture.hook(port, "Stop", base);
    await fixture.runtime.execute({ type: "external.note.queue", id: fixture.external().sessions[0]!.id, text: "Generated early message" }, fixture.finish);
    assert.equal(fixture.external().sessions[0]?.notes.length, 1);
    const woken = await (await waitingHook(fixture, base)).ended;
    assert.equal(woken.code, 2);
    assert.match(woken.stderr, /Generated early message/);
  } finally { await fixture.close(); }
});

test("a session that ended in its terminal continues in the background with a new prompt", async () => {
  const fixture = await externalFixture();
  try {
    fixture.runtime.start();
    await fixture.list([listed({ cwd: fixture.home }), listed({ sessionId: NATIVE.background, cwd: "/generated/missing", pid: 4102 })]);
    await fixture.runtime.execute({ type: "external.refresh" }, fixture.finish);
    await fixture.list([]);
    await fixture.runtime.poll();
    const [here, missing] = [NATIVE.terminal, NATIVE.background].map((native) => fixture.external().sessions.find((session) => session.nativeId === native)!);
    assert.deepEqual([here!.state, here!.background, externalSessionActions(here!, context(fixture)).prompt], ["gone", false, { available: true, reason: null }]);
    await fixture.runtime.execute({ type: "external.prompt.send", id: here!.id, text: "Carry on" }, fixture.finish);
    assert.deepEqual((await fixture.calls()).filter((call) => call.args[0] !== "agents").map((call) => call.args), [["--resume", NATIVE.terminal, "--bg", "Carry on"]]);
    await assert.rejects(fixture.runtime.execute({ type: "external.prompt.send", id: missing!.id, text: "Carry on" }, fixture.finish), /folder is not there any more/);
    await fixture.list([{ ...BACKGROUND, sessionId: NATIVE.terminal, cwd: fixture.home }]);
    await fixture.runtime.poll();
    const continued = fixture.external().sessions.find((session) => session.nativeId === NATIVE.terminal)!;
    assert.deepEqual([continued.id, continued.background, continued.state], [here!.id, true, "working"], "it stays the same entry");
  } finally { await fixture.close(); }
});

test("a listing asked for during another one starts after it, so it never answers with older sessions", async () => {
  const fixture = await externalFixture({ listTimeoutMs: 1_500 });
  try {
    await fixture.list("!hang");
    let settled = false;
    const earlier = fixture.runtime.poll().then(() => { settled = true; });
    while (!settled && !(await fixture.calls()).length) await new Promise((resolve) => setTimeout(resolve, 10));
    await fixture.list([listed()]);
    await Promise.all([fixture.runtime.poll(), fixture.runtime.poll()]);
    assert.equal(settled, true, "listings never run at the same time");
    assert.deepEqual(fixture.external().sessions.map((session) => session.nativeId), [NATIVE.terminal]);
    assert.ok((await fixture.calls()).length <= 2, "calls made during a listing share the next one");
    await earlier;
  } finally { await fixture.close(); }
});

test("a prompt and a stop reach a background session through Claude Code's own commands", async () => {
  const fixture = await externalFixture({ actionTimeoutMs: ciTime(700) });
  try {
    fixture.runtime.start();
    await fixture.list([listed(), { ...BACKGROUND, cwd: fixture.home }]);
    await fixture.runtime.execute({ type: "external.refresh" }, fixture.finish);
    const terminal = fixture.external().sessions.find((session) => !session.background)!, background = fixture.external().sessions.find((session) => session.background)!;
    const actions = (id: string) => externalSessionActions(fixture.external().sessions.find((session) => session.id === id)!, context(fixture));
    assert.match(actions(terminal.id).prompt.reason ?? "", /open in a terminal, so it takes a message/);
    assert.match(actions(terminal.id).stop.reason ?? "", /Stop this one in its terminal/);
    await assert.rejects(fixture.runtime.execute({ type: "external.prompt.send", id: terminal.id, text: "generated" }, fixture.finish), /open in a terminal, so it takes a message/);
    await assert.rejects(fixture.runtime.execute({ type: "external.stop", id: terminal.id }, fixture.finish), /Stop this one in its terminal/);
    assert.deepEqual([actions(background.id).prompt, actions(background.id).stop], [{ available: true, reason: null }, { available: true, reason: null }]);
    const commands = async () => (await fixture.calls()).filter((call) => call.args[0] !== "agents");

    const sent = await fixture.runtime.execute({ type: "external.prompt.send", id: background.id, text: "  Now add the generated tests\nand run them.  " }, fixture.finish);
    assert.deepEqual((await commands()).map((call) => [call.args, call.cwd.endsWith("home"), call.managed]), [[["--resume", NATIVE.background, "--bg", "Now add the generated tests\nand run them."], true, null]]);
    const action = fixture.external().actions[0]!;
    assert.deepEqual([action.id, action.kind, action.status, action.exitCode, action.copied, action.preview], [sent.id, "prompt", "exited", 0, false, "Now add the generated tests and run them."]);
    assert.deepEqual(fixture.events.filter((event) => event.event_type === "external.prompt_sent").map((event) => event.event_type === "external.prompt_sent" && event.payload.action.status), ["started", "exited"],
      "the intent is recorded before the command runs");

    await fixture.runtime.execute({ type: "external.prompt.send", id: background.id, text: "generated copy please" }, fixture.finish);
    assert.deepEqual([fixture.external().actions[0]?.copied, fixture.external().actions[0]?.diagnostic], [true, "note: that session is running elsewhere, so this is a copy under a new ID"]);
    await fixture.runtime.execute({ type: "external.prompt.send", id: background.id, text: "--dangerously-skip-permissions" }, fixture.finish);
    assert.equal((await commands()).at(-1)?.args.at(-1), " --dangerously-skip-permissions", "a prompt is never read as an option");

    await assert.rejects(fixture.runtime.execute({ type: "external.prompt.send", id: background.id, text: "generated refusal" }, fixture.finish), /Claude Code refused \(exit 1\): Workspace not trusted/);
    assert.deepEqual([fixture.external().actions[0]?.status, fixture.external().actions[0]?.exitCode, fixture.external().actions[0]?.diagnostic], ["exited", 1, "Workspace not trusted"]);
    const slow = fixture.runtime.execute({ type: "external.prompt.send", id: background.id, text: "generated hang" }, fixture.finish);
    await fixture.until(() => fixture.external().actions[0]?.status === "started");
    await assert.rejects(fixture.runtime.execute({ type: "external.stop", id: background.id }, fixture.finish), /still sending the last request/);
    await assert.rejects(slow, /does not know whether this arrived\. It was not sent again/);
    assert.equal(fixture.external().actions[0]?.status, "unconfirmed");
    assert.equal((await commands()).filter((call) => call.args.at(-1) === "generated hang").length, 1, "an unconfirmed prompt is not sent again");

    await fixture.runtime.execute({ type: "external.stop", id: background.id }, fixture.finish);
    assert.deepEqual((await commands()).at(-1)?.args, ["stop", "7c5dcf5d"]);
    assert.deepEqual([fixture.external().actions[0]?.kind, fixture.external().actions[0]?.status, fixture.external().actions[0]?.exitCode], ["stop", "exited", 0]);
    // Every action starts its own refresh. It has to settle first, or the poll below joins it and sees the old list.
    await fixture.runtime.poll();
    await fixture.list([listed(), { ...BACKGROUND, cwd: fixture.home, state: "stopped", pid: undefined, status: undefined }]);
    await fixture.runtime.poll();
    assert.equal(actions(background.id).stop.reason, "This session is not running.");
    assert.equal(actions(background.id).prompt.available, true, "a stopped background session can still be continued");
    await fixture.list([listed(), { ...BACKGROUND, cwd: fixture.home, id: "generated-missing" }]);
    await fixture.runtime.poll();
    await assert.rejects(fixture.runtime.execute({ type: "external.stop", id: background.id }, fixture.finish), /Claude Code refused \(exit 1\): No background session with that id/);
    await fixture.runtime.poll();
    await fixture.list([listed(), { ...BACKGROUND, cwd: fixture.home, id: "--all" }]);
    await fixture.runtime.poll();
    await assert.rejects(fixture.runtime.execute({ type: "external.stop", id: background.id }, fixture.finish), /will not pass to a command/);

    const restarted = await externalFixture({}, { enabled: true });
    try {
      for (const event of fixture.events) restarted.replay(event);
      restarted.replay({ ...fixture.events.at(-1)!, event_type: "external.prompt_sent", payload: { action: { ...action, id: "generated-left-open", status: "started", exitCode: null, endedAt: null } } } as typeof fixture.events[number]);
      restarted.runtime.start();
      const left = restarted.external().actions.find((entry) => entry.id === "generated-left-open");
      assert.deepEqual([left?.status, left?.diagnostic], ["unconfirmed", "Moguri restarted before it saw how this ended. It was not sent again."]);
      assert.deepEqual(await restarted.calls(), [], "a restart never replays a prompt or a stop");
    } finally { await restarted.close(); }
  } finally { await fixture.close(); }
});

test("the action helper says what is possible for a session and why not", async () => {
  const fixture = await externalFixture({}, null);
  try {
    const session = { id: "ext_generated", agent: "claude-code" as const, nativeId: NATIVE.background, shortId: "7c5dcf5d", cwd: "/generated/work", name: null, state: "idle" as const, waitingFor: null, background: true,
      source: { listed: true, hooked: true }, projectId: "generated-project", startedAt: null, firstSeenAt: "", lastSeenAt: "", lastActivityAt: null, summary: null, transcriptPath: "/generated/t.jsonl", notes: [], adoptedSessionId: null, revision: 0 };
    const on = { enabled: true, hooksInstalled: true };
    assert.ok(Object.values(externalSessionActions(session, { enabled: false, hooksInstalled: true })).every((action) => !action.available && action.reason === "External sessions are turned off."));
    assert.ok(Object.values(externalSessionActions(session, on)).every((action) => action.available && action.reason === null));
    assert.equal(externalSessionActions(session, { ...on, listening: false }).respond.reason, "Moguri's listener is not running, so Claude Code can't reach it.");
    assert.equal(externalSessionActions(session, { ...on, phone: true }).adopt.reason, "Taking a session over is done on the computer.");
    assert.equal(externalSessionActions({ ...session, projectId: null }, on).adopt.reason, "Add this session's folder to Moguri as a project first.");
    assert.equal(externalSessionActions({ ...session, adoptedSessionId: "generated" }, on).adopt.reason, "This session was already taken over into a Moguri chat.");
    assert.match(externalSessionActions({ ...session, state: "working" }, on).adopt.reason ?? "", /Wait until Claude Code is idle/);
    assert.equal(externalSessionActions({ ...session, nativeId: null }, on).prompt.reason, "Claude Code has not reported this session's id yet.");
    assert.equal(externalSessionActions({ ...session, transcriptPath: null }, on).transcript.available, true, "the session id is enough to find it");
    assert.equal(externalSessionActions({ ...session, transcriptPath: null, nativeId: null }, on).transcript.available, false);
    assert.deepEqual(externalActionContext(fixture.snapshot()), { enabled: false, hooksInstalled: false });
  } finally { await fixture.close(); }
});
