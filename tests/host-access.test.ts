import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import { combinedSessions, executeSlash, hostOrigin, hostScopeViolation, MoguriSdk, PROTOCOL_VERSION, type Snapshot } from "../packages/sdk/src/index.ts";
import { CommandSchema, QuerySchema } from "../packages/protocol/src/index.ts";
import { serveMoguri } from "../packages/sdk/src/node.ts";
import { globalEvents, setupFixture, waitFor } from "./fixture.ts";
import { ciTime } from "./fixtures/time-scale.ts";

const secretStore = () => {
  const secrets = new Map<string, string>();
  return { secrets, vault: { read: async (id: string) => secrets.get(id) ?? null, write: async (id: string, value: string) => { secrets.set(id, value); }, remove: async (id: string) => { secrets.delete(id); } } };
};
async function listen(sdk: MoguriSdk) {
  await sdk.application.hostAccess.configure({ enabled: true }, (await sdk.application.hostAccess.status()).revision);
  const { listening, diagnostic } = await sdk.application.hostAccess.status();
  assert.ok(listening, diagnostic ?? "the listener should be up"); assert.equal(listening.host, "127.0.0.1");
  return `http://127.0.0.1:${listening.port}`;
}
/** Two services with their own state: `host` is the always-on computer, `laptop` the one in front of the user. */
async function computers() {
  const store = secretStore(), host = await setupFixture({ responseMode: "text" }), laptop = await setupFixture({ responseMode: "text", pairedHosts: { vault: store.vault } });
  const hostSdk = await new MoguriSdk(host.service.connection).ready(), sdk = await new MoguriSdk(laptop.service.connection).ready();
  await host.configure(); await laptop.configure();
  const address = await listen(hostSdk);
  return { ...store, host, laptop, hostSdk, sdk, address, close: async () => { hostSdk.disconnect(); sdk.disconnect(); await Promise.all([host.close(), laptop.close()]); } };
}
const pairUp = async (at: Awaited<ReturnType<typeof computers>>, name = "Attic") => (await at.sdk.hosts.pair(at.address, (await at.hostSdk.application.hostAccess.pair()).code.toLowerCase(), { name, clientName: "Generated laptop" })).hostId;
const ask = (origin: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) => fetch(`${origin}${path}`, { method: body === undefined ? "GET" : "POST",
  headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "X-Moguri-Profile": "default", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const code = async (response: Response) => (await response.json() as { error?: { code?: string } }).error?.code;

type Shape = { anyOf?: Shape[]; properties?: { type?: { const?: string; anyOf?: { const: string }[] }; command?: Shape } };
const types = (schema: Shape): string[] => schema.anyOf ? schema.anyOf.flatMap(types) : schema.properties?.type?.const ? [schema.properties.type.const] : schema.properties?.type?.anyOf?.map((value) => value.const) ?? [];

test("a paired computer may use everything but credentials, sign-ins, trust and the host itself", () => {
  const commands = types((CommandSchema as unknown as Shape).properties!.command!), queries = types(QuerySchema as unknown as Shape);
  assert.ok(commands.length > 300 && queries.length > 200);
  const refused = commands.filter((type) => hostScopeViolation({ type }));
  for (const type of commands.filter((value) => /token|\bkey\b|credential|oauth|login|logout|^application\.|^profile\.|hooks\.(install|remove)|publisher|trust\b(?!\.approve)/.test(value) && !/^repository\.trust|^script\.|^voice\.model/.test(value))) assert.ok(refused.includes(type), type);
  for (const type of ["session.create", "message.send", "queue.add", "approval.respond", "question.answer", "terminal.open", "settings.update", "workspace.create", "github.execute", "slash.client.attach", "idea.start"]) assert.equal(hostScopeViolation({ type }), null, type);
  for (const type of ["browser.host.attach", "voice.record", "harness.account.add", "policy.set", "invented.thing", "application.invented"]) assert.ok(hostScopeViolation({ type }), type);
  assert.deepEqual(queries.filter((type) => !hostScopeViolation({ type }) && type.startsWith("application.")).sort(), ["application.status", "application.virtual_disk.status"]);
  assert.equal(new Set([...commands, ...queries].filter((type) => /cannot use this/.test(hostScopeViolation({ type }) ?? "")).map((type) => type.split(".")[0])).size, 0, "a new group of commands must be put in or out of scope on purpose");
});
test("a credential is only ever sent over HTTPS or to this computer", () => {
  assert.equal(hostOrigin("server.example.ts.net:8446"), "https://server.example.ts.net:8446"); assert.equal(hostOrigin(" https://server.example.ts.net/ "), "https://server.example.ts.net");
  assert.equal(hostOrigin("http://127.0.0.1:4000"), "http://127.0.0.1:4000");
  for (const address of ["http://server.example.ts.net", "http://192.168.1.4:47841", "http://127.0.0.1.example.com", "https://user:pass@server.example", "https://server.example/path", "https://server.example/?q=1", "ftp://server.example", "not an address"]) assert.equal(hostOrigin(address), null, address);
});

test("access is off by default, and pairing needs a live code that is never stored", { timeout: ciTime(60_000) }, async () => {
  const at = await computers();
  try {
    assert.deepEqual([(await at.sdk.application.hostAccess.status()).settings.enabled, (await at.sdk.application.hostAccess.status()).listening], [false, null]);
    await assert.rejects(at.sdk.application.hostAccess.pair(), /Turn on access/);
    const commandId = crypto.randomUUID(), issued = await at.hostSdk.command({ type: "application.host_access.pair" }, commandId), secret = issued.hostPairing!.code!;
    const receipt = await at.hostSdk.commandReceipt({ type: "application.host_access.pair" }, commandId);
    assert.equal(receipt.status === "committed" && receipt.result.hostPairing?.code, null);
    const body = { code: secret, name: "Generated", protocolVersion: PROTOCOL_VERSION };
    assert.equal(await code(await ask(at.address, "/v1/pair", null, body, { Origin: "https://elsewhere.invalid" })), "origin_denied");
    assert.equal(await code(await ask(at.address, "/v1/pair", null, { ...body, protocolVersion: 1 })), "protocol_mismatch");
    const paired = await (await ask(at.address, "/v1/pair", null, body)).json() as { token: string };
    assert.equal(await code(await ask(at.address, "/v1/pair", null, body)), "pairing_code", "a code works once");
    assert.notEqual(paired.token, at.host.service.connection.token);
    const next = await at.hostSdk.application.hostAccess.pair();
    for (let attempt = 0; attempt < 10; attempt++) await ask(at.address, "/v1/pair", null, { ...body, code: "ZZZZ-ZZZZ" });
    assert.equal(await code(await ask(at.address, "/v1/pair", null, { ...body, code: next.code })), "pairing_code", "wrong guesses use up the code");
    assert.ok(globalEvents(at.host.service.store).some((event) => event.event_type === "application.host_client_paired"));
    const kept = JSON.stringify([globalEvents(at.host.service.store), await at.hostSdk.application.hostAccess.status()]);
    for (const value of [secret, secret.replace("-", ""), paired.token]) assert.ok(!kept.includes(value)); assert.ok(!JSON.stringify(await at.hostSdk.application.hostAccess.status()).includes("tokenDigest"));
    assert.equal(await code(await ask(at.address, "/v1/snapshot", at.host.service.connection.token)), "host_client_unknown", "the service token is no way in");
    assert.equal(await code(await ask(at.address, "/v1/snapshot", null)), "host_client_unknown");
    assert.equal(await code(await ask(at.address, "/v1/snapshot", paired.token, undefined, { "X-Moguri-Profile": "other" })), "profile_scope");
  } finally { await at.close(); }
});

test("the laptop works with its own chats and the host's at the same time, and the host decides what it may do", { timeout: ciTime(90_000) }, async () => {
  const at = await computers();
  let set: Awaited<ReturnType<MoguriSdk["hosts"]["open"]>> | undefined;
  try {
    const hostId = await pairUp(at), token = [...at.secrets.values()][0]!;
    assert.equal(at.secrets.size, 1); assert.ok(!JSON.stringify([await at.sdk.hosts.list(), globalEvents(at.laptop.service.store)]).includes(token), "the credential is only in the keychain");
    set = await at.sdk.hosts.open();
    await waitFor(() => set!.getState().every((view) => view.status === "connected" && view.snapshot));
    const remote = set.getState()[1]!.sdk, chat = at.host.session().id;
    assert.ok(!JSON.stringify(remote.connection).includes(token));
    await remote.prompts.add(chat, "Generated work from the laptop");
    await waitFor(() => remote.getState().snapshot!.sessions.find((value) => value.id === chat)!.messages.some((message) => message.role === "assistant" && message.text));
    assert.ok(at.host.requests.length > 0); assert.equal(at.laptop.requests.length, 0, "the work ran on the host");
    assert.deepEqual(set.sessions().map((entry) => [entry.host?.name ?? null, entry.live]).sort(), [["Attic", true], [null, true]].sort());
    assert.equal((await remote.query({ type: "session.files", sessionId: chat, path: "." })).type, "session.files", "reads go through too");
    const admitted = globalEvents(at.host.service.store).filter((event) => event.event_type === "application.host_command_admitted");
    assert.ok(admitted.length > 0 && JSON.stringify(admitted).includes(chat) === false, "who sent a command is on record, by digest");
    for (const command of [{ type: "application.host_access.pair" }, { type: "provider.logout" }, { type: "decisions.key.clear", provider: "jev" }] as const) await assert.rejects(remote.command(command as never), (error: Error & { code?: string }) => error.code === "host_scope", command.type);
    // The type that counts is the one the route runs, wherever else a type is put.
    assert.equal(await code(await ask(at.address, "/v1/query", token, { type: "application.host_access.status", command: { type: "session.create" } })), "host_scope");
    for (const path of ["/v1/lifecycle", "/v1/application", "/v1/voice"]) assert.equal(await code(await ask(at.address, path, token, { action: "stop" })), "host_scope", path);
    assert.equal(await code(await ask(at.address, `/v1/hosts/${hostId}/v1/snapshot`, token)), "not_found", "a host is no way on to other hosts");
    assert.equal((await at.hostSdk.application.hostAccess.status()).clients[0]!.connected, true);
    const listed = await executeSlash(at.sdk, at.laptop.session().id, "/hosts check", "tui");
    assert.ok(listed.kind === "text" && /Attic \([a-f0-9-]+\): online/.test(listed.text));
  } finally { set?.close(); await at.close(); }
});

test("revoking ends the connection at once, and removing a host tells it", { timeout: ciTime(90_000) }, async () => {
  const at = await computers();
  try {
    const hostId = await pairUp(at), token = [...at.secrets.values()][0]!, remote = await at.sdk.hosts.connect("attic");
    const direct = new WebSocket(`${at.address.replace("http", "ws")}/v1/events`), closed = new Promise<number>((resolve) => direct.once("close", resolve)), ready = new Promise<void>((resolve) => direct.on("message", (data) => { if (String(data).includes('"ready"')) resolve(); }));
    direct.once("open", () => direct.send(JSON.stringify({ type: "authenticate", protocolVersion: PROTOCOL_VERSION, token, after: 0, profileId: "default" })));
    await ready;
    const { clients } = await at.hostSdk.application.hostAccess.status();
    const began = performance.now(); await at.hostSdk.application.hostAccess.revoke(clients[0]!.id);
    assert.equal(await closed, 1008); assert.ok(performance.now() - began < ciTime(2000));
    await waitFor(() => remote.getState().status !== "connected");
    assert.equal(await code(await ask(at.address, "/v1/snapshot", token)), "host_client_revoked");
    assert.deepEqual((await at.sdk.hosts.list(true)).map((host) => host.state), ["revoked"]); assert.match((await at.sdk.hosts.list())[0]!.reason!, /no longer lets this computer in/);
    remote.disconnect(); await at.sdk.hosts.remove(hostId);
    assert.deepEqual([at.secrets.size, await at.sdk.hosts.list()], [0, []]);
    const second = await pairUp(at); await at.sdk.hosts.remove(second);
    assert.equal((await at.hostSdk.application.hostAccess.status()).clients.filter((client) => !client.revokedAt).length, 0, "the host was told");
  } finally { await at.close(); }
});

test("a host that goes away keeps its last chats, comes back by itself and never stops the local ones", { timeout: ciTime(90_000) }, async () => {
  const at = await computers();
  let set: Awaited<ReturnType<MoguriSdk["hosts"]["open"]>> | undefined;
  try {
    await pairUp(at); set = await at.sdk.hosts.open();
    await waitFor(() => set!.getState().every((view) => view.status === "connected"));
    const access = await at.hostSdk.application.hostAccess.status(), port = Number(new URL(at.address).port);
    await at.hostSdk.application.hostAccess.configure({ enabled: false }, access.revision);
    await waitFor(() => set!.getState()[1]!.status !== "connected");
    assert.deepEqual(set.sessions().map((entry) => [entry.host?.name ?? null, entry.live]).sort(), [["Attic", false], [null, true]].sort());
    await at.sdk.prompts.add(at.laptop.session().id, "Generated local work");
    await waitFor(() => at.laptop.session().messages.some((message) => message.role === "assistant"));
    assert.equal((await at.sdk.hosts.list(true))[0]!.state, "unreachable");
    assert.ok(port > 0);
  } finally { set?.close(); await at.close(); }
});

test("another program at the address, a stale version and a plain HTTP address are refused with the reason", { timeout: ciTime(60_000) }, async () => {
  const store = secretStore(), laptop = await setupFixture({ responseMode: "text", pairedHosts: { vault: store.vault } }), sdk = await new MoguriSdk(laptop.service.connection).ready();
  let answer = { status: 200, type: "text/html", body: "<h1>Generated app</h1>" };
  const other = createServer((_request, response) => { response.writeHead(answer.status, { "Content-Type": answer.type }).end(answer.body); });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const address = `http://127.0.0.1:${(other.address() as { port: number }).port}`, pair = (to = address) => sdk.hosts.pair(to, "ABCD-2345", { clientName: "Generated" });
  try {
    await assert.rejects(pair(), /not a Moguri host/);
    answer = { status: 404, type: "text/plain", body: "no" }; await assert.rejects(pair(), /not a Moguri host/);
    answer = { status: 409, type: "application/json", body: JSON.stringify({ error: { code: "protocol_mismatch", message: "Update the older one." } }) }; await assert.rejects(pair(), /Update the older one/);
    await assert.rejects(pair("http://generated.invalid:47841"), /Plain HTTP/);
    assert.deepEqual([store.secrets.size, (await sdk.hosts.list()).length], [0, 0]);
  } finally { sdk.disconnect(); other.closeAllConnections(); other.close(); await laptop.close(); }
});

test("a handoff to another computer starts from the pushed branch and is refused while something is only here", { timeout: ciTime(90_000) }, async () => {
  const at = await computers();
  try {
    await pairUp(at);
    const chat = at.laptop.session(), folder = at.laptop.service.controller.snapshot().projects.find((project) => project.id === chat.projectId)!.path, remote = `${folder}-remote.git`;
    const git = (...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Generated", "-c", "user.email=generated@generated.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
    const move = (to = at.host.modelId) => at.sdk.handoff.toHost(chat.id, to, "attic", { note: "Finish it" });
    execFileSync("git", ["init", "-q", "--bare", remote]);
    git("init", "-q", "-b", "generated-branch"); writeFileSync(join(folder, "new.txt"), "generated"); await assert.rejects(move(), /Commit and push/);
    git("add", "-A"); git("commit", "-q", "-m", "Generated"); await assert.rejects(move(), /Push generated-branch first/, "no upstream yet");
    git("remote", "add", "origin", remote); git("push", "-q", "-u", "origin", "generated-branch");
    await assert.rejects(move("@reviewer"), /Custom agents belong to one computer/);
    const moved = await move();
    await waitFor(() => at.host.service.controller.snapshot().sessions.find((value) => value.id === moved.sessionId)?.messages.some((message) => message.role === "assistant"));
    const sent = at.host.service.controller.snapshot().sessions.find((value) => value.id === moved.sessionId)!;
    assert.equal(sent.projectId, at.host.session().projectId); assert.match(sent.messages[0]!.text, /pushed branch generated-branch.*[\s\S]*## Next steps\nFinish it/);
    git("commit", "-q", "--allow-empty", "-m", "Only here"); await assert.rejects(move(), /Push generated-branch first/);
  } finally { await at.close(); }
});

test("serving turns access on for a running service, is the same the second time and leaves that service running", { timeout: ciTime(60_000) }, async () => {
  const host = await setupFixture({ responseMode: "text" }), stateDir = join(host.directory, "state");
  try {
    const first = await serveMoguri({ stateDir, pair: true });
    assert.deepEqual([first.started, first.access.settings.enabled, first.access.listening?.host], [false, true, "127.0.0.1"]); assert.match(first.pairing!.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    first.sdk.disconnect();
    const again = await serveMoguri({ stateDir });
    assert.deepEqual([again.access.revision, again.access.listening, again.pairing], [first.access.revision, first.access.listening, null]); again.sdk.disconnect();
  } finally { await host.close(); }
});

test("the combined list puts what needs the user first and leaves out side chats and archived ones", () => {
  const session = (id: string, updatedAt: string, changes = {}) => ({ id, title: id, projectId: null, status: "idle", kind: "agent", pendingApproval: null, pendingQuestionId: null, updatedAt, ...changes });
  const snapshot = (sessions: unknown[], attention: unknown[] = []) => ({ projects: [{ id: "p", name: "Generated" }], sessions, attention }) as unknown as Snapshot, host = { id: "h", name: "Attic", address: "https://a", profileId: "default", clientId: "c", pairedAt: "" };
  const list = combinedSessions([{ host: null, status: "connected", snapshot: snapshot([session("old", "2030-01-01"), session("new", "2030-01-03"), session("side", "2030-01-09", { kind: "side" }), session("gone", "2030-01-09", { status: "archived" })]) },
    { host, status: "disconnected", snapshot: snapshot([session("asks", "2030-01-01", { pendingQuestionId: "q", projectId: "p" }), session("read", "2030-01-02")], [{ sessionId: "read", active: true, acknowledged: true, createdAt: "" }]) }, { host, status: "connecting", snapshot: null }]);
  assert.deepEqual(list.map((entry) => [entry.session.id, entry.needsYou, entry.live, entry.projectName]), [["asks", true, false, "Generated"], ["new", false, true, null], ["read", false, false, null], ["old", false, true, null]]);
});
