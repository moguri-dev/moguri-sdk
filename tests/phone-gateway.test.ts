import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import WebSocket from "ws";
import { GLOBAL_PROFILE_ID, PROTOCOL_VERSION, type Snapshot } from "../packages/protocol/src/index.ts";
import { MoguriSdk, phoneSlash } from "../packages/sdk/src/index.ts";
import { EventStore, harnessTitlesSchemaMarker, otlpGenAiSchemaMarker, harnessLimitsSchemaMarker, workspacePreferencesSchemaMarker, groupRepositoriesSchemaMarker, settingsFileSchemaMarker, groupWorkSchemaMarker, tokenlessUpdatesSchemaMarker, phoneGatewaySchemaMarker } from "../apps/service/src/store.ts";
import { startService } from "../apps/service/src/server.ts";
import { setupFixture, waitFor } from "./fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const owner = "owner@generated.invalid", stranger = "stranger@generated.invalid";

async function enable(sdk: MoguriSdk, logins = [owner]) {
  const status = (await sdk.application.phone.status()).gateway;
  await sdk.application.phone.configure({ enabled: true, allowedLogins: logins }, status.revision);
  const live = (await sdk.application.phone.status()).gateway;
  assert.ok(live.listening, live.diagnostic ?? "the gateway should listen");
  return `http://127.0.0.1:${live.listening.port}`;
}
const call = (origin: string, path: string, init: { method?: string; login?: string | null; token?: string; profile?: string; body?: unknown; origin?: string } = {}) =>
  fetch(`${origin}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      ...(init.login === null ? {} : { "Tailscale-User-Login": init.login ?? owner }),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
      ...(init.profile ?? init.token ? { "X-Moguri-Profile": init.profile ?? "default" } : {}),
      ...(init.origin ? { Origin: init.origin } : {}),
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const errorCode = async (response: Response) => ((await response.json()) as { error?: { code?: string } }).error?.code;
async function pair(sdk: MoguriSdk, origin: string, name = "Generated phone", login = owner) {
  const { code } = await sdk.application.phone.pair();
  const response = await call(origin, "/phone/v1/pair", { login, body: { code: code.toLowerCase(), deviceName: name, protocolVersion: PROTOCOL_VERSION } });
  assert.equal(response.status, 200);
  return await response.json() as { deviceId: string; token: string; profileId: string; protocolVersion: number };
}
const command = (origin: string, token: string, value: Record<string, unknown>, id: string = crypto.randomUUID()) =>
  call(origin, "/phone/v1/commands", { token, body: { id, profileId: "default", command: value } });
function events(origin: string, token: string) {
  const socket = new WebSocket(`${origin.replace("http", "ws")}/phone/v1/events`, { headers: { "Tailscale-User-Login": owner } });
  const frames: { type: string }[] = [];
  const closed = new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
  socket.on("message", (data) => frames.push(JSON.parse(String(data))));
  socket.once("open", () => socket.send(JSON.stringify({ type: "authenticate", protocolVersion: PROTOCOL_VERSION, token, after: 0, profileId: "default" })));
  return { socket, frames, closed };
}

test("the phone gateway is off by default and needs an allowlist before it listens", async () => {
  const fixture = await setupFixture({ responseMode: "text" });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const status = (await sdk.application.phone.status()).gateway;
    assert.deepEqual([status.settings.enabled, status.listening, status.devices], [false, null, []]);
    await assert.rejects(() => sdk.application.phone.configure({ enabled: true }, status.revision), /at least one Tailscale login/);
    await assert.rejects(() => sdk.application.phone.pair(), /Turn the phone gateway on/);
    assert.match((await phoneSlash(sdk, "status") as { text: string }).text, /Phone gateway: off/);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("pairing needs an allowed Tailscale login and a one-time code that never reaches durable state", async () => {
  const fixture = await setupFixture({ responseMode: "text" });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const origin = await enable(sdk);
    const commandId = crypto.randomUUID();
    const issued = await sdk.command({ type: "application.phone.pair" }, commandId);
    const code = issued.phonePairing!.code!;
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const receipt = await sdk.commandReceipt({ type: "application.phone.pair" }, commandId);
    assert.deepEqual(receipt.status === "committed" && receipt.result.phonePairing, { code: null, expiresAt: issued.phonePairing!.expiresAt }, "the receipt keeps no code");
    const raw = new DatabaseSync(join(fixture.directory, "state", "state.sqlite"));
    try { assert.equal(raw.prepare("SELECT count(*) AS n FROM events WHERE data LIKE ?").get(`%${code.replace("-", "")}%`)?.n, 0); } finally { raw.close(); }
    const body = { code, deviceName: "Generated phone", protocolVersion: PROTOCOL_VERSION };
    assert.equal(await errorCode(await call(origin, "/phone/v1/pair", { login: null, body })), "identity_not_allowed");
    assert.equal(await errorCode(await call(origin, "/phone/v1/pair", { login: stranger, body })), "identity_not_allowed");
    assert.equal(await errorCode(await call(origin, "/phone/v1/pair", { body: { ...body, protocolVersion: PROTOCOL_VERSION - 1 } })), "protocol_mismatch");
    assert.equal(await errorCode(await call(origin, "/phone/v1/pair", { body, origin: "https://elsewhere.invalid" })), "origin_denied");
    const paired = await call(origin, "/phone/v1/pair", { body });
    assert.equal(paired.status, 200);
    const device = await paired.json() as { deviceId: string; token: string; profileId: string };
    assert.equal(device.profileId, "default");
    assert.equal(await errorCode(await call(origin, "/phone/v1/pair", { body })), "pairing_code", "a code works once");
    const listed = (await sdk.application.phone.status()).gateway.devices;
    assert.deepEqual(listed.map((entry) => [entry.id, entry.login, entry.revokedAt]), [[device.deviceId, owner, null]]);
    assert.equal(JSON.stringify(listed).includes("tokenDigest"), false);
    // Repeated wrong guesses burn the open code.
    const next = await sdk.application.phone.pair();
    for (let attempt = 0; attempt < 10; attempt++) await call(origin, "/phone/v1/pair", { body: { ...body, code: "ZZZZ-ZZZZ" } });
    assert.equal(await errorCode(await call(origin, "/phone/v1/pair", { body: { ...body, code: next.code } })), "pairing_code");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("a paired phone reads and steers within its scope only, with device provenance", { skip: process.platform !== "darwin" }, async () => {
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 128 });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    const origin = await enable(sdk), device = await pair(sdk, origin);
    assert.equal(await errorCode(await call(origin, "/phone/v1/snapshot", { login: owner })), "device_unknown", "identity headers alone are not enough");
    assert.equal(await errorCode(await call(origin, "/phone/v1/snapshot", { token: device.token, login: stranger })), "identity_not_allowed");
    await enable(sdk, [owner, stranger]);
    assert.equal(await errorCode(await call(origin, "/phone/v1/snapshot", { token: device.token, login: stranger })), "device_identity");
    assert.equal(await errorCode(await call(origin, "/phone/v1/snapshot", { token: device.token, profile: "another" })), "device_profile");
    const snapshot = await (await call(origin, "/phone/v1/snapshot", { token: device.token })).json() as Snapshot;
    assert.equal(snapshot.protocolVersion, PROTOCOL_VERSION);
    assert.ok(snapshot.sessions.some((session) => session.id === fixture.sessionId));
    for (const refused of [{ type: "policy.set", allowedEnvs: ["Sandbox"] }, { type: "application.phone.configure", expectedRevision: 0, changes: { enabled: false } },
      { type: "approval.respond", sessionId: fixture.sessionId, approvalId: "generated", allow: true, remember: { scope: "session" } },
      { type: "session.create", projectId: fixture.session().projectId, overrides: { autonomy: "Autopilot" } },
      { type: "session.create", projectId: fixture.session().projectId, reference: "moguri" },
      { type: "session.create", projectId: fixture.session().projectId, title: "Generated phone chat" }, { type: "session.create" },
      { type: "queue.edit", sessionId: fixture.sessionId, messageId: "generated", expectedRevision: 0, text: "x", attachments: [] },
      { type: "queue.add", sessionId: fixture.sessionId, expectedRevision: 0, text: "x", client: "desktop" }]) {
      const response = await command(origin, device.token, refused);
      assert.equal(response.status, 403); assert.equal(await errorCode(response), "phone_scope");
    }
    const sessions = fixture.service.controller.snapshot().sessions.length;
    const created = await command(origin, device.token, { type: "session.create", projectId: fixture.session().projectId });
    assert.equal(created.status, 200);
    const { id: phoneChatId } = await created.json() as { id: string };
    const phoneChat = fixture.service.controller.snapshot().sessions.find((value) => value.id === phoneChatId)!;
    assert.deepEqual([fixture.service.controller.snapshot().sessions.length, phoneChat.projectId], [sessions + 1, fixture.session().projectId]);
    assert.deepEqual(phoneChat.controls, { env: "Local", modelId: null, autonomy: "Manual", budget: { kind: "unlimited" } }, "a phone chat uses the saved defaults");
    const session = fixture.session();
    assert.equal((await command(origin, device.token, { type: "draft.save", sessionId: fixture.sessionId, expectedRevision: session.draft.revision,
      text: "Please answer generated slow phone task.", attachments: [] })).status, 200);
    const sendId = crypto.randomUUID();
    const send = { type: "message.send", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, delivery: "auto" };
    assert.equal((await command(origin, device.token, send, sendId)).status, 200);
    await waitFor(() => fixture.requests.length === 1 && fixture.session().turnId !== null);
    assert.equal((await command(origin, device.token, send, sendId)).status, 200, "a resent command id returns its receipt");
    assert.equal(fixture.requests.length, 1, "and is never applied twice");
    const receipt = await call(origin, "/phone/v1/command-receipt", { token: device.token, body: { id: sendId, profileId: "default", command: send } });
    assert.equal(((await receipt.json()) as { status: string }).status, "committed");
    assert.equal((await command(origin, device.token, { type: "session.stop", sessionId: fixture.sessionId })).status, 200);
    await waitFor(() => fixture.session().turnId === null);
    const draft = fixture.session().draft.text;
    assert.equal((await command(origin, device.token, { type: "queue.add", sessionId: fixture.sessionId, expectedRevision: fixture.session().queueRevision,
      text: "Generated phone queued prompt.", held: true })).status, 200);
    const queued = fixture.session().queue.find((item) => item.text === "Generated phone queued prompt.");
    assert.ok(queued); assert.equal(fixture.session().draft.text, draft, "queueing from a phone never touches the shared draft");
    assert.equal((await command(origin, device.token, { type: "queue.remove", sessionId: fixture.sessionId, messageId: queued.id,
      expectedRevision: fixture.session().queueRevision })).status, 200);
    assert.equal(fixture.session().queue.some((item) => item.id === queued.id), false);
    const admitted = fixture.service.store.view(GLOBAL_PROFILE_ID).events().filter((event) => event.event_type === "application.phone_command_admitted");
    assert.deepEqual(admitted.map((event) => event.event_type === "application.phone_command_admitted" && [event.payload.deviceId, event.payload.commandType]),
      [[device.deviceId, "session.create"], [device.deviceId, "draft.save"], [device.deviceId, "message.send"], [device.deviceId, "session.stop"],
        [device.deviceId, "queue.add"], [device.deviceId, "queue.remove"]]);
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("revoking a phone or turning the gateway off closes its live stream at once", async () => {
  const fixture = await setupFixture({ responseMode: "text" });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const origin = await enable(sdk), first = await pair(sdk, origin, "Generated first"), second = await pair(sdk, origin, "Generated second");
    const stream = events(origin, first.token);
    await waitFor(() => stream.frames.some((frame) => frame.type === "ready"));
    await sdk.sessions.organize(fixture.sessionId, { pinned: true });
    await waitFor(() => stream.frames.some((frame) => frame.type === "event"));
    await sdk.application.phone.revoke(first.deviceId);
    assert.equal(await stream.closed, 1008);
    assert.equal(await errorCode(await call(origin, "/phone/v1/snapshot", { token: first.token })), "device_revoked");
    assert.equal((await call(origin, "/phone/v1/snapshot", { token: second.token })).status, 200, "other phones keep working");
    const other = events(origin, second.token);
    await waitFor(() => other.frames.some((frame) => frame.type === "ready"));
    await sdk.application.phone.configure({ enabled: false }, (await sdk.application.phone.status()).gateway.revision);
    assert.equal(await other.closed, 1008);
    await assert.rejects(() => fetch(`${origin}/phone/v1/snapshot`, { signal: AbortSignal.timeout(ciTime(2000)) }), "the listener is gone");
    assert.equal((await sdk.application.phone.status()).gateway.listening, null);
    // A phone may also unpair itself.
    const again = await enable(sdk), self = await pair(sdk, again, "Generated self");
    assert.equal((await call(again, "/phone/v1/device/revoke", { token: self.token, body: {} })).status, 200);
    const revoked = (await sdk.application.phone.status()).gateway.devices.find((device) => device.id === self.deviceId);
    assert.equal(revoked?.revokedBy, "device");
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("paired phones, revocations and settings survive a restart; pairing codes do not", async () => {
  const fixture = await setupFixture({ responseMode: "text" });
  let sdk = await new MoguriSdk(fixture.service.connection).ready(), service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const origin = await enable(sdk), kept = await pair(sdk, origin, "Generated kept"), gone = await pair(sdk, origin, "Generated gone");
    await sdk.application.phone.revoke(gone.deviceId);
    const pending = await sdk.application.phone.pair();
    sdk.disconnect();
    await fixture.service.close();
    service = await startService({ stateDir: join(fixture.directory, "state"), provider: fixture.provider, retentionKey: fixture.retentionKey, phone: { port: 0 } });
    sdk = await new MoguriSdk(service.connection).ready();
    const status = (await sdk.application.phone.status()).gateway;
    assert.equal(status.settings.enabled, true);
    assert.deepEqual(status.settings.allowedLogins, [owner]);
    assert.equal(status.pairingExpiresAt, null);
    const restarted = `http://127.0.0.1:${status.listening!.port}`;
    assert.equal((await call(restarted, "/phone/v1/snapshot", { token: kept.token })).status, 200);
    assert.equal(await errorCode(await call(restarted, "/phone/v1/snapshot", { token: gone.token })), "device_revoked");
    assert.equal(await errorCode(await call(restarted, "/phone/v1/pair", { body: { code: pending.code, deviceName: "Generated late", protocolVersion: PROTOCOL_VERSION } })), "pairing_code");
  } finally { sdk.disconnect(); await service?.close(); await fixture.close(); }
});

test("the gateway serves the built mobile client from its own folder only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-phone-client-"));
  const client = join(directory, "client");
  await mkdir(join(client, "assets"), { recursive: true });
  await writeFile(join(client, "index.html"), "<!doctype html><title>Generated phone client</title>");
  await writeFile(join(client, "assets", "app.js"), "console.log('generated');");
  await writeFile(join(directory, "secret.txt"), "generated outside");
  const fixture = await setupFixture({ responseMode: "text", phone: { port: 0, staticDir: client } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const origin = await enable(sdk);
    const index = await fetch(`${origin}/`);
    assert.match(await index.text(), /Generated phone client/);
    assert.match(index.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal((await fetch(`${origin}/assets/app.js`)).headers.get("content-type"), "text/javascript");
    assert.match(await (await fetch(`${origin}/sessions/deep-link`)).text(), /Generated phone client/, "unknown paths fall back to the app shell");
    assert.doesNotMatch(await (await fetch(`${origin}/..%2fsecret.txt`)).text(), /generated outside/);
  } finally { sdk.disconnect(); await fixture.close(); await rm(directory, { recursive: true, force: true }); }
});

test("protocol 127 adds the phone gateway marker and refuses phone history relabelled as older", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-phone-")), path = join(directory, "state.sqlite"), key = Buffer.alloc(32, 0x5d);
  try {
    new EventStore(path, key).close();
    let raw = new DatabaseSync(path);
    raw.exec(`DELETE FROM retention_metadata WHERE id IN ('${phoneGatewaySchemaMarker}','${harnessTitlesSchemaMarker}','${otlpGenAiSchemaMarker}','${tokenlessUpdatesSchemaMarker}','${harnessLimitsSchemaMarker}','${workspacePreferencesSchemaMarker}','${groupRepositoriesSchemaMarker}','${settingsFileSchemaMarker}','${groupWorkSchemaMarker}','lazy_group_schema','repository_creation_schema'); PRAGMA user_version=126;`); raw.close();
    const store = new EventStore(path, key);
    assert.equal(store.db.prepare("PRAGMA user_version").get()?.user_version, PROTOCOL_VERSION);
    assert.equal(store.db.prepare("SELECT value FROM retention_metadata WHERE id=?").get(phoneGatewaySchemaMarker)?.value, "1");
    store.commit([{ event_type: "application.phone_configured", profile_id: GLOBAL_PROFILE_ID, payload: { revision: 1, settings: { enabled: true, port: 47_821, allowedLogins: [owner] } } }]);
    store.close();
    raw = new DatabaseSync(path); raw.exec(`DELETE FROM retention_metadata WHERE id IN ('${harnessTitlesSchemaMarker}','${otlpGenAiSchemaMarker}','${tokenlessUpdatesSchemaMarker}','${harnessLimitsSchemaMarker}','${workspacePreferencesSchemaMarker}','${groupRepositoriesSchemaMarker}','${settingsFileSchemaMarker}','${groupWorkSchemaMarker}','lazy_group_schema','repository_creation_schema'); PRAGMA user_version=126;`); raw.close();
    assert.throws(() => new EventStore(path, key), /Premature phone gateway schema marker/);
    raw = new DatabaseSync(path); raw.exec(`DELETE FROM retention_metadata WHERE id='${phoneGatewaySchemaMarker}';`); raw.close();
    assert.throws(() => new EventStore(path, key), /pre-127 lineage/);
    raw = new DatabaseSync(path); raw.exec(`PRAGMA user_version=${PROTOCOL_VERSION};`); raw.close();
    assert.throws(() => new EventStore(path, key), /Missing or invalid phone gateway schema marker/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
