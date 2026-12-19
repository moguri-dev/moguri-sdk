import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";
import test from "node:test";
import { WebSocket } from "ws";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { PROTOCOL_VERSION, phoneNotificationKind, phoneScopeViolation, type Attention, type AttentionAutomation } from "../packages/protocol/src/index.ts";
import { plainPreview } from "../apps/service/src/phone-notifications.ts";
import { encryptPush, generateVapidKeys, pushEndpoint, vapidAuthorization } from "../apps/service/src/web-push.ts";
import { setupFixture, waitFor } from "./fixture.ts";

const owner = "owner@generated.invalid";
const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, length: number) => createHmac("sha256", createHmac("sha256", salt).update(ikm).digest()).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, length);
function generatedSubscriber() {
  const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
  const auth = Buffer.from("generated-auth-16"), subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/generated-subscription", keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.subarray(0, 16).toString("base64url") } };
  const decrypt = (body: Buffer) => {
    const salt = body.subarray(0, 16), length = body.readUInt8(20), server = body.subarray(21, 21 + length), data = body.subarray(21 + length);
    const ikm = hkdf(auth.subarray(0, 16), ecdh.computeSecret(server), Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), server]), 32);
    const decipher = createDecipheriv("aes-128-gcm", hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12));
    decipher.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
    return plain.subarray(0, plain.lastIndexOf(2)).toString("utf8");
  };
  return { subscription, decrypt };
}

test("Web Push messages are encrypted for the subscriber, signed for the push service and sent only to known push hosts", () => {
  const subscriber = generatedSubscriber(), keys = generateVapidKeys();
  const body = encryptPush(subscriber.subscription, Buffer.from(JSON.stringify({ kind: "finished" })));
  assert.deepEqual(JSON.parse(subscriber.decrypt(body)), { kind: "finished" });
  assert.doesNotMatch(body.toString("latin1"), /finished/);
  const header = vapidAuthorization(pushEndpoint(subscriber.subscription.endpoint), keys, "https://generated.invalid/contact", Date.UTC(2026, 0, 1));
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!, [head, claims, signature] = token!.split(".");
  assert.equal(key, keys.publicKey);
  assert.deepEqual(JSON.parse(Buffer.from(claims!, "base64url").toString()), { aud: "https://fcm.googleapis.com", exp: Date.UTC(2026, 0, 1) / 1000 + 12 * 3600, sub: "https://generated.invalid/contact" });
  const point = Buffer.from(keys.publicKey, "base64url"), publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
  assert.equal(verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url")), true);
  for (const endpoint of ["http://fcm.googleapis.com/x", "https://generated.invalid/push", "https://user@fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "not a url"]) assert.throws(() => pushEndpoint(endpoint), /push/);
  assert.equal(pushEndpoint("https://web.push.apple.com/generated").hostname, "web.push.apple.com");
  const kind = (reason: Attention["reason"]) => phoneNotificationKind({ reason, sessionId: "s" });
  assert.deepEqual((["question", "approval", "script-review", "completed", "failed", "ci", "my-work", "tool-suggestion"] as const).map(kind),
    ["needs-input", "needs-input", "needs-input", "finished", "failed", "failed", null, null]);
  assert.equal(phoneNotificationKind({ reason: "ci", sessionId: "s" }, "success"), "finished");
  const run = (status: AttentionAutomation["status"], sessionId: string | null) => phoneNotificationKind({ reason: "automation", sessionId,
    automation: { automationId: "a", runId: "r", runRevision: 1, name: "Generated run", status } });
  assert.deepEqual((["completed", "failed", "partial", "stopped", "blocked", "running", "skipped"] as const).map((status) => run(status, null)),
    ["finished", "failed", "failed", "stopped", "failed", null, null]);
  assert.deepEqual([run("completed", "s"), run("blocked", "s")], [null, "failed"], "a run's own chat reports its turns, so it is not told twice");
  assert.match(phoneScopeViolation({ type: "terminal.open", sessionId: "s", cols: 80, rows: 24, root: "/elsewhere" }) ?? "", /cannot choose another folder/);
  assert.equal(phoneScopeViolation({ type: "terminal.open", sessionId: "s", cols: 80, rows: 24 }), null);
});

test("phone terminals and notifications are off by default; once on, a phone gets notifications live and by Web Push, without content while previews are off", async () => {
  const pushes: { url: string; headers: Headers; body: Buffer }[] = [];
  const fixture = await setupFixture({ responseMode: "text", maxOutputTokens: 64, phone: { port: 0, fetch: async (input, init) => {
    pushes.push({ url: String(input), headers: new Headers(init?.headers), body: Buffer.from(init?.body as Uint8Array) });
    return new Response(null, { status: 201 });
  } } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    await fixture.configure();
    let status = (await sdk.application.phone.status()).gateway;
    await sdk.application.phone.configure({ enabled: true, allowedLogins: [owner] }, status.revision);
    status = (await sdk.application.phone.status()).gateway;
    const origin = `http://127.0.0.1:${status.listening!.port}`;
    const call = (path: string, token: string, body?: unknown) => fetch(`${origin}${path}`, { method: body === undefined ? "GET" : "POST",
      headers: { "Tailscale-User-Login": owner, Authorization: `Bearer ${token}`, "X-Moguri-Profile": "default", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const code = async (response: Response) => ((await response.json()) as { error?: { code?: string } }).error?.code;
    const { code: pairing } = await sdk.application.phone.pair();
    const device = await (await fetch(`${origin}/phone/v1/pair`, { method: "POST", headers: { "Tailscale-User-Login": owner, "Content-Type": "application/json" },
      body: JSON.stringify({ code: pairing, deviceName: "Generated phone", protocolVersion: PROTOCOL_VERSION }) })).json() as { token: string };

    assert.equal(await code(await call("/phone/v1/push/key", device.token)), "phone_notifications_off");
    assert.equal(await code(await call("/phone/v1/query", device.token, { type: "terminal.read", terminalId: "generated", offset: 0, limit: 10 })), "phone_terminals_off");
    assert.equal(await code(await call("/phone/v1/terminal", device.token, { action: "input", terminalId: "generated", data: "ls\n" })), "phone_terminals_off");
    assert.equal(await code(await call("/phone/v1/commands", device.token, { id: crypto.randomUUID(), profileId: "default", command: { type: "terminal.open", sessionId: fixture.sessionId, cols: 80, rows: 24 } })), "phone_terminals_off");

    await sdk.application.phone.configure({ terminals: true, notifications: true }, status.revision);
    assert.equal(await code(await call("/phone/v1/query", device.token, { type: "usage.summary", sessionId: fixture.sessionId })), "phone_scope");
    assert.equal(await code(await call("/phone/v1/query", device.token, { type: "terminal.read", terminalId: "generated", offset: 0, limit: 10 })), "terminal_missing");
    assert.equal(await code(await call("/phone/v1/query", device.token, { type: "activity.list", sessionId: fixture.sessionId })), "phone_scope");
    const commands = await call("/phone/v1/query", device.token, { type: "activity.list", sessionId: fixture.sessionId, toolName: "run_command" });
    assert.equal(commands.status, 200);
    assert.equal(((await commands.json()) as { type: string }).type, "activity.list");
    assert.equal(await code(await call("/phone/v1/terminal", device.token, { action: "input", terminalId: "generated", data: "ls\n" })), "terminal_missing");

    const subscriber = generatedSubscriber();
    const key = await (await call("/phone/v1/push/key", device.token)).json() as { publicKey: string; subscribed: boolean };
    assert.equal(Buffer.from(key.publicKey, "base64url").length, 65); assert.equal(key.subscribed, false);
    assert.equal(await code(await call("/phone/v1/push/subscribe", device.token, { subscription: { ...subscriber.subscription, endpoint: "https://generated.invalid/push" } })), "push_subscription");
    assert.equal((await call("/phone/v1/push/subscribe", device.token, { subscription: subscriber.subscription })).status, 200);

    const socket = new WebSocket(`${origin.replace("http", "ws")}/phone/v1/notifications`, { headers: { "Tailscale-User-Login": owner } }), frames: { type: string; notification?: Record<string, unknown> }[] = [];
    socket.on("message", (data) => frames.push(JSON.parse(String(data))));
    socket.once("open", () => socket.send(JSON.stringify({ type: "authenticate", protocolVersion: PROTOCOL_VERSION, token: device.token, after: 0, profileId: "default" })));
    await waitFor(() => frames.some((frame) => frame.type === "ready"));

    const saved = await sdk.command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text: "Generated private prompt text.", attachments: [] });
    await sdk.command({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: saved.revision!, delivery: "queue" });
    await waitFor(() => frames.some((frame) => frame.type === "notification") && pushes.length > 0);
    const live = frames.find((frame) => frame.type === "notification")!.notification!;
    assert.deepEqual(Object.keys(live).sort(), ["at", "id", "kind", "sessionId"]);
    assert.equal(live.sessionId, fixture.sessionId); assert.ok(["finished", "failed", "needs-input"].includes(String(live.kind)));
    assert.equal(pushes[0]!.url, subscriber.subscription.endpoint);
    assert.equal(pushes[0]!.headers.get("Content-Encoding"), "aes128gcm");
    assert.match(pushes[0]!.headers.get("Authorization") ?? "", /^vapid t=/);
    assert.deepEqual(JSON.parse(subscriber.decrypt(pushes[0]!.body)), live);
    assert.doesNotMatch(JSON.stringify(live), /Generated private prompt text/);
    socket.close();
  } finally { sdk.disconnect(); await fixture.close(); }
});

test("phones hear about every final state, catch up after being away, and see content only with previews on", async () => {
  const fixture = await setupFixture({ maxOutputTokens: 64, phone: { port: 0 }, respond: (request) => JSON.stringify((request.messages as unknown[]).at(-1)).includes("generated held request") ? { text: "Partial", hold: true } :
    { text: "## Generated summary\n\nAll **three** files in [the folder](https://generated.invalid) are updated." } });
  const sdk = await new MoguriSdk(fixture.service.connection).ready();
  const sockets: WebSocket[] = [];
  try {
    await fixture.configure();
    let status = (await sdk.application.phone.status()).gateway;
    await sdk.application.phone.configure({ enabled: true, allowedLogins: [owner], notifications: true }, status.revision);
    status = (await sdk.application.phone.status()).gateway;
    const origin = `http://127.0.0.1:${status.listening!.port}`, { code } = await sdk.application.phone.pair();
    const device = await (await fetch(`${origin}/phone/v1/pair`, { method: "POST", headers: { "Tailscale-User-Login": owner, "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Generated phone", protocolVersion: PROTOCOL_VERSION }) })).json() as { token: string };
    type Frame = { type: string; seq: number; ids?: string[]; notification?: { id: string; kind: string; sessionId: string; title?: string; body?: string } };
    const listen = async (after: number) => {
      const socket = new WebSocket(`${origin.replace("http", "ws")}/phone/v1/notifications`, { headers: { "Tailscale-User-Login": owner } }), frames: Frame[] = [];
      sockets.push(socket);
      socket.on("message", (data) => frames.push(JSON.parse(String(data))));
      socket.once("open", () => socket.send(JSON.stringify({ type: "authenticate", protocolVersion: PROTOCOL_VERSION, token: device.token, after, profileId: "default" })));
      const ready = await waitFor(() => frames.find((frame) => frame.type === "ready"));
      return { socket, frames, ready, told: (kind: string) => frames.find((frame) => frame.notification?.kind === kind)?.notification };
    };
    const send = async (text: string) => {
      const saved = await sdk.command({ type: "draft.save", sessionId: fixture.sessionId, expectedRevision: fixture.session().draft.revision, text, attachments: [] });
      await sdk.command({ type: "message.send", sessionId: fixture.sessionId, expectedRevision: saved.revision!, delivery: "queue" });
    };
    const first = await listen(0);
    assert.deepEqual(first.frames.map((frame) => frame.type), ["ready"], "a new phone is not flooded with old entries");

    const settings = fixture.service.controller.snapshot().settings;
    await sdk.settings.update({ ...settings.values, notifications: { ...settings.values.notifications, previewContent: true } }, settings.revision);
    await send("Generated first request");
    const finished = await waitFor(() => first.told("finished"));
    assert.equal(finished.title, fixture.session().title);
    assert.equal(finished.body, "Generated summary All three files in the folder are updated.");

    await send("generated held request");
    await waitFor(() => first.frames.some((frame) => frame.type === "dismiss" && frame.ids?.includes(finished.id)));
    await waitFor(() => fixture.session().turnId && fixture.session().messages.some((message) => message.text.includes("Partial")));
    await sdk.command({ type: "session.stop", sessionId: fixture.sessionId });
    const stopped = await waitFor(() => first.told("stopped"));
    assert.deepEqual([stopped.sessionId, stopped.body], [fixture.sessionId, "Partial"]);
    const cursor = first.frames.at(-1)!.seq;
    first.socket.terminate();

    await send("Generated request while the phone sleeps");
    await waitFor(() => fixture.service.controller.snapshot().attention.find((entry) => entry.reason === "completed" && entry.active));
    const second = await listen(cursor);
    assert.ok(second.told("finished"), "what was raised while the phone was away arrives on reconnect");
    assert.equal(second.told("stopped"), undefined);
    assert.ok(second.frames.some((frame) => frame.type === "dismiss" && frame.ids?.includes(stopped.id)), "a notification that no longer applies is withdrawn");
    assert.equal(second.frames.at(-1)!.type, "ready");
    const third = await listen(second.ready.seq);
    assert.deepEqual(third.frames.map((frame) => frame.type), ["ready"], "nothing is told twice");
    assert.deepEqual((await listen(Number.MAX_SAFE_INTEGER)).frames.map((frame) => frame.type), ["ready"]);
  } finally { for (const socket of sockets) socket.terminate(); sdk.disconnect(); await fixture.close(); }
});

test("a notification preview is one bounded plain line", () => {
  assert.equal(plainPreview("# Done\n\n- `one`\n- **two**\n```ts\nconst three = 3;\n```"), "Done one two const three = 3;");
  const long = plainPreview("word ".repeat(200));
  assert.ok(Array.from(long).length <= 240 && long.endsWith("..."));
});
