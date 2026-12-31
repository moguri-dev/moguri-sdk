import { ciTime } from "./fixtures/time-scale.ts";
import test, { type TestContext } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import type { LocalTerminalOwner, Snapshot, TerminalOwner, TerminalState } from "../packages/protocol/src/index.ts";
import { TerminalChannel, suspendAwareDeadline, systemDeadlineClock, type DeadlineClock } from "../apps/service/src/terminal-channel.ts";
import { terminalOwnerScope, terminalProof } from "../apps/service/src/terminal-identity.ts";
import { TERMINAL_FRAME_BYTES, type TerminalControlChannel, type TerminalOwnerInfo, type TerminalRequestInput } from "../apps/service/src/terminal-protocol.ts";
import { JsonLineChannel } from "../apps/service/src/worker-wire.ts";
import { TerminalManager } from "../apps/service/src/terminals.ts";
import type { SecretVault } from "../apps/service/src/gateway.ts";
import { listenPrivately, localEndpoint } from "../apps/service/src/local-endpoint.ts";

const PROFILE = "generated-profile";
const timeout = { timeout: ciTime(15_000) };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, ms = ciTime(5000)) {
  const end = Date.now() + ms;
  while (!predicate()) { if (Date.now() > end) throw new Error("Generated condition was not reached."); await delay(5); }
}
function generatedOwner(directory: string, pid = process.pid, id: string = randomUUID()): LocalTerminalOwner {
  const now = new Date().toISOString();
  return { id, profileId: PROFILE, protocol: 1, buildDigest: "a".repeat(64), scopeDigest: terminalOwnerScope({ id, profileId: PROFILE }), directory,
    endpoint: localEndpoint(directory, "control.sock"), pid, status: "running", cleanup: "retained", createdAt: now, updatedAt: now, diagnostic: null };
}
function fakeClock() {
  let wall = 0, monotonic = 0;
  const timers: { at: number; callback: () => void }[] = [];
  const clock: DeadlineClock = {
    wall: () => wall, monotonic: () => monotonic,
    setTimer: (callback, ms) => { const timer = { at: monotonic + ms, callback }; timers.push(timer); return timer; },
    clearTimer: (timer) => { const index = timers.indexOf(timer as (typeof timers)[number]); if (index >= 0) timers.splice(index, 1); },
  };
  return {
    clock, get timers() { return timers.length; },
    advance(ms: number, wallJump = 0) {
      wall += ms + wallJump; monotonic += ms;
      for (const timer of timers.filter((entry) => entry.at <= monotonic)) { timers.splice(timers.indexOf(timer), 1); timer.callback(); }
    },
  };
}

// Generated broker speaking the real authenticated control protocol over a private Unix socket.
async function fakeBroker(handle: (request: Record<string, unknown>, reply: (value: unknown) => void) => void) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "mo-")));
  const owner = generatedOwner(directory), key = randomBytes(32).toString("base64");
  const info: TerminalOwnerInfo = { owner, terminalIds: [], nodeVersion: process.version };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    const wire = new JsonLineChannel(socket, socket, false, TERMINAL_FRAME_BYTES), nonce = randomBytes(32).toString("hex");
    wire.on("error", () => socket.destroy());
    socket.on("error", () => socket.destroy());
    wire.send({ type: "challenge", protocol: 1, ownerId: owner.id, profileId: PROFILE, scopeDigest: owner.scopeDigest, buildDigest: owner.buildDigest, pid: process.pid, nonce });
    wire.on("message", (value) => {
      const frame = value as Record<string, unknown>;
      if (frame.type === "authenticate") {
        const clientId = String(frame.clientId);
        if (frame.proof !== terminalProof(key, "client", nonce, owner.scopeDigest, clientId)) { socket.destroy(); return; }
        wire.send({ type: "ready", proof: terminalProof(key, "server", `${nonce}:${String(frame.clientNonce)}`, owner.scopeDigest, clientId), info });
        return;
      }
      handle(frame, (reply) => { if (!socket.destroyed) wire.send(reply); });
    });
  });
  await listenPrivately(server, owner.endpoint);
  return {
    owner, key, info,
    drop: () => { for (const socket of sockets) socket.destroy(); },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
const answer = (info: TerminalOwnerInfo) => (request: Record<string, unknown>) => ({ id: request.id, ok: true, value: info });

test("a request deadline expires on time but re-arms once after a suspension or event-loop stall", () => {
  const onTime = fakeClock(); let expired = 0;
  suspendAwareDeadline(5000, () => expired++, onTime.clock);
  onTime.advance(4999); assert.equal(expired, 0);
  onTime.advance(1); assert.equal(expired, 1);

  const slept = fakeClock(); expired = 0;
  suspendAwareDeadline(5000, () => expired++, slept.clock);
  slept.advance(5000, 60_000);
  assert.equal(expired, 0, "a wall-clock jump from sleep must not expire the request before its reply can be read");
  assert.equal(slept.timers, 1);
  slept.advance(5000); assert.equal(expired, 1, "a real unanswered request still expires after one re-arm");

  const stalled = fakeClock(); expired = 0;
  suspendAwareDeadline(5000, () => expired++, stalled.clock);
  stalled.advance(15_000); assert.equal(expired, 0);
  stalled.advance(5000); assert.equal(expired, 1);

  const cancelled = fakeClock(); expired = 0;
  const cancel = suspendAwareDeadline(5000, () => expired++, cancelled.clock);
  cancel(); cancelled.advance(60_000); assert.equal(expired, 0); assert.equal(cancelled.timers, 0);
});

test("a slow broker reply only rejects its own request and leaves the authenticated channel attached", timeout, async () => {
  let slow = true;
  const broker = await fakeBroker((request, reply) => {
    const response = answer(broker.info)(request);
    if (slow) { slow = false; setTimeout(() => reply(response), ciTime(600)); } else reply(response);
  });
  const lost: string[] = [];
  const { channel } = await TerminalChannel.connect(broker.owner, broker.key, randomUUID(), (diagnostic) => lost.push(diagnostic), undefined, { requestMs: ciTime(200) });
  try {
    await assert.rejects(() => channel.request({ action: "info" }), { code: "terminal_request_timeout" });
    await delay(ciTime(700));
    assert.deepEqual(lost, [], "a late reply for an expired request must not tear down the healthy channel");
    assert.equal((await channel.inspectOwner()).owner.pid, process.pid);
    assert.deepEqual(lost, []);
  } finally { channel.detach(); await broker.close(); }
});

test("a reply slower than usual but within its deadline still resolves", timeout, async () => {
  const broker = await fakeBroker((request, reply) => setTimeout(() => reply(answer(broker.info)(request)), ciTime(100)));
  const { channel } = await TerminalChannel.connect(broker.owner, broker.key, randomUUID(), () => assert.fail("channel lost"), undefined, { requestMs: ciTime(1000) });
  try { assert.equal((await channel.inspectOwner()).owner.id, broker.owner.id); }
  finally { channel.detach(); await broker.close(); }
});

test("a late timer after simulated sleep waits for the queued broker reply instead of failing", timeout, async () => {
  const broker = await fakeBroker((request, reply) => setTimeout(() => reply(answer(broker.info)(request)), ciTime(400)));
  let jump = 0;
  const clock: DeadlineClock = { ...systemDeadlineClock, wall: () => Date.now() + jump };
  const lost: string[] = [];
  const { channel } = await TerminalChannel.connect(broker.owner, broker.key, randomUUID(), (diagnostic) => lost.push(diagnostic), undefined, { requestMs: ciTime(300), clock });
  try {
    const pending = channel.inspectOwner();
    setTimeout(() => { jump = 60_000; }, ciTime(100));
    assert.equal((await pending).owner.pid, process.pid);
    assert.deepEqual(lost, []);
  } finally { channel.detach(); await broker.close(); }
});

test("an unresponsive broker is torn down only after consecutive unanswered requests and nothing is resent", timeout, async () => {
  const received: string[] = [];
  const broker = await fakeBroker((request) => { received.push(String(request.action)); });
  const lost: string[] = [];
  const { channel } = await TerminalChannel.connect(broker.owner, broker.key, randomUUID(), (diagnostic) => lost.push(diagnostic), undefined, { requestMs: ciTime(100) });
  try {
    const input: TerminalRequestInput = { action: "input", terminalId: "generated-terminal", bindingDigest: "b".repeat(64), data: "GENERATED_INPUT\n" };
    await assert.rejects(() => channel.request(input), { code: "terminal_request_timeout" });
    assert.deepEqual(lost, []);
    await assert.rejects(() => channel.request({ action: "info" }), { code: "terminal_request_timeout" });
    await assert.rejects(() => channel.request({ action: "info" }), { code: "terminal_request_timeout" });
    await until(() => lost.length === 1);
    assert.match(lost[0]!, /stopped answering/);
    await assert.rejects(() => channel.request({ action: "info" }), { code: "terminal_disconnected" });
    assert.deepEqual(received, ["input", "info", "info"], "the uncertain input was never replayed");
  } finally { channel.detach(); await broker.close(); }
});

test("an intentional detach rejects pending work without reporting a lost owner", timeout, async () => {
  const broker = await fakeBroker(() => {});
  const lost: string[] = [];
  const { channel } = await TerminalChannel.connect(broker.owner, broker.key, randomUUID(), (diagnostic) => lost.push(diagnostic), undefined, { requestMs: ciTime(5000) });
  try {
    const pending = channel.request({ action: "info" });
    channel.detach();
    await assert.rejects(() => pending, { code: "terminal_detached" });
    assert.deepEqual(lost, []);
  } finally { await broker.close(); }
});

test("a dropped broker connection still reports the owner lost", timeout, async () => {
  const broker = await fakeBroker(() => {});
  const lost: string[] = [];
  const { channel } = await TerminalChannel.connect(broker.owner, broker.key, randomUUID(), (diagnostic) => lost.push(diagnostic));
  try {
    const pending = channel.request({ action: "info" });
    broker.drop();
    // macOS surfaces the drop as a closed stream, Linux as ECONNRESET; both are transport loss.
    await assert.rejects(() => pending, (error: NodeJS.ErrnoException) => ["terminal_disconnected", "ECONNRESET"].includes(String(error.code)));
    assert.equal(lost.length, 1);
    await assert.rejects(() => channel.request({ action: "info" }), { code: "terminal_disconnected" });
  } finally { channel.detach(); await broker.close(); }
});

/** A generated process that names the owner in its arguments, as a real broker does, so its owner is not taken for a dead one. */
async function generatedBroker(t: TestContext) {
  const id = randomUUID(), child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", id], { stdio: "ignore", windowsHide: true });
  await once(child, "spawn");
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; } };
  t.after(stop); return { id, pid: child.pid!, stop };
}
function managerFixture(broker: { id: string; pid: number }, options: { attempts?: number; shellPid?: number } = {}) {
  const owner = generatedOwner("/private/generated/mo-abcdef", broker.pid, broker.id);
  const binding = { profileId: PROFILE, sessionId: "generated-session", projectId: "generated-project", workspaceId: null, root: "/private/generated/root",
    env: "Local" as const, device: "1", inode: "2", digest: "c".repeat(64) };
  const terminal: TerminalState = { id: randomUUID(), sessionId: binding.sessionId, projectId: binding.projectId, workspaceId: null, title: "Terminal", pid: options.shellPid ?? 4343,
    cols: 80, rows: 24, status: "running", diagnostic: null, env: "Local", binding, ownerId: owner.id, commandId: randomUUID(), commandDigest: "d".repeat(64), launchDigest: "e".repeat(64) };
  let ownerSaves = 0;
  let snapshot = { profileId: PROFILE, terminalOwners: [owner as TerminalOwner], terminals: [terminal] } as unknown as Snapshot;
  const host = {
    snapshot: () => snapshot,
    changed: (next: TerminalState) => { snapshot = { ...snapshot, terminals: snapshot.terminals.map((entry) => entry.id === next.id ? next : entry) }; },
    ownerChanged: (next: TerminalOwner) => { ownerSaves++; snapshot = { ...snapshot, terminalOwners: snapshot.terminalOwners.map((entry) => entry.id === next.id ? next : entry) }; },
    inputAllowed: () => {},
  };
  const vault = { read: async () => randomBytes(32).toString("base64"), write: async () => {}, remove: async () => {} } as unknown as SecretVault;
  const manager = new TerminalManager(host, { vault, autoReconcile: { attempts: options.attempts ?? 5, baseMs: 10, maxMs: 40 } });
  const info: TerminalOwnerInfo = { owner, terminalIds: [terminal.id], nodeVersion: process.version };
  return { manager, owner, terminal, info, state: () => snapshot.terminals[0]!, ownerState: () => snapshot.terminalOwners[0]!, ownerSaves: () => ownerSaves };
}

test("an unexpectedly lost Local channel auto-reconciles the same owner back to running with the same PID and no input replay", timeout, async (t) => {
  const requests: string[] = [], lostCallbacks: ((diagnostic: string) => void)[] = [];
  let fixture!: ReturnType<typeof managerFixture>;
  const channel: TerminalControlChannel = {
    request: async (input) => {
      requests.push(input.action);
      if (input.action !== "inspect") throw new Error("Only inspection is expected during reconciliation.");
      return { terminal: { ...fixture.terminal, status: "running", diagnostic: null }, launchDigest: fixture.terminal.launchDigest };
    },
    inspectOwner: async () => fixture.info, detach: () => {}, retire: () => {},
  };
  const broker = await generatedBroker(t);
  fixture = managerFixture(broker);
  t.mock.method(TerminalChannel, "connect", async (_owner: unknown, _key: unknown, _client: unknown, lost: (diagnostic: string) => void) => {
    lostCallbacks.push(lost); return { channel, info: fixture.info };
  });
  await fixture.manager.reconcileOwner(fixture.owner.id);
  assert.equal(fixture.state().status, "running");
  lostCallbacks[0]!("Terminal control connection was lost. Pending input may be unconfirmed and was not replayed.");
  assert.equal(fixture.state().status, "unconfirmed");
  assert.equal(fixture.ownerState().status, "unconfirmed");
  await until(() => fixture.state().status === "running" && lostCallbacks.length === 2);
  assert.equal(fixture.state().pid, 4343);
  assert.equal(fixture.ownerState().pid, broker.pid);
  assert.deepEqual(requests, ["inspect", "inspect"], "reconciliation only inspected; no open/input was sent");
  fixture.manager.beginClose();
});

test("automatic reconcile is bounded, resets on success and never runs during shutdown", timeout, async (t) => {
  let fixture!: ReturnType<typeof managerFixture>, failing = true, connects = 0;
  const lostCallbacks: ((diagnostic: string) => void)[] = [];
  const channel: TerminalControlChannel = {
    request: async () => ({ terminal: { ...fixture.terminal, status: "running", diagnostic: null }, launchDigest: fixture.terminal.launchDigest }),
    inspectOwner: async () => fixture.info, detach: () => {}, retire: () => {},
  };
  fixture = managerFixture(await generatedBroker(t), { attempts: 2 });
  t.mock.method(TerminalChannel, "connect", async (_owner: unknown, _key: unknown, _client: unknown, lost: (diagnostic: string) => void) => {
    connects++; lostCallbacks.push(lost);
    if (failing) throw Object.assign(new Error("Generated refused endpoint."), { code: "ECONNREFUSED" });
    return { channel, info: fixture.info };
  });
  const errors = t.mock.method(console, "error", () => {});
  await fixture.manager.reconcileOwner(fixture.owner.id);
  await until(() => errors.mock.calls.some((call) => String(call.arguments[0]).includes("stopped after 2 attempts")));
  await delay(ciTime(100));
  assert.equal(connects, 3, "one explicit attempt plus two bounded automatic attempts");
  assert.equal(fixture.state().status, "unconfirmed");

  failing = false;
  await fixture.manager.reconcileOwner(fixture.owner.id);
  assert.equal(fixture.state().status, "running");
  lostCallbacks.at(-1)!("Generated control loss after a successful explicit reconcile.");
  await until(() => fixture.state().status === "running" && connects === 5);

  fixture.manager.beginClose();
  lostCallbacks.at(-1)!("Generated control loss during shutdown.");
  await delay(ciTime(100));
  assert.equal(connects, 5, "no reconcile is attempted while the controller is closing");
  assert.equal(fixture.state().status, "unconfirmed");
});

test("a console that ended with its broker closes its record once, without another connection", timeout, async (t) => {
  const broker = await generatedBroker(t), fixture = managerFixture(broker, { attempts: 5, shellPid: broker.pid });
  let connects = 0;
  t.mock.method(TerminalChannel, "connect", async () => { connects++; throw Object.assign(new Error("Generated refused endpoint."), { code: "ECONNREFUSED" }); });
  t.mock.method(console, "error", () => {});
  await broker.stop();
  await fixture.manager.reconcileOwner(fixture.owner.id);
  await until(() => fixture.ownerState().cleanup === "removed" || fixture.ownerState().status === "acknowledged");
  assert.equal(fixture.state().status, "closed");
  assert.match(fixture.state().diagnostic!, /ended/);
  assert.equal(connects, 1, "nothing can answer for an exited broker");
  await assert.rejects(fixture.manager.reconcileOwner(fixture.owner.id), { code: "terminal_owner_closed" });
  fixture.manager.beginClose();
});

test("a console that may outlive its broker stays for the user to inspect", timeout, async (t) => {
  const shell = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  t.after(async () => { const exited = once(shell, "exit"); shell.kill("SIGKILL"); await exited; });
  const broker = await generatedBroker(t), fixture = managerFixture(broker, { attempts: 2, shellPid: shell.pid! });
  let connects = 0;
  t.mock.method(TerminalChannel, "connect", async () => { connects++; throw Object.assign(new Error("Generated refused endpoint."), { code: "ECONNREFUSED" }); });
  const errors = t.mock.method(console, "error", () => {});
  await broker.stop();
  await fixture.manager.reconcileOwner(fixture.owner.id);
  await until(() => errors.mock.calls.some((call) => String(call.arguments[0]).includes("stopped after 2 attempts")));
  assert.deepEqual([fixture.ownerState().status, fixture.state().status, connects, fixture.ownerSaves()], ["unconfirmed", "unconfirmed", 1, 1]);
  fixture.manager.beginClose();
});
