import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connectMoguri, readConnection, ServiceProtocolMismatch } from "../packages/sdk/src/node.ts";
import { ClientError, MoguriSdk, PROTOCOL_VERSION } from "../packages/sdk/src/index.ts";

const review = (observedProtocol: number, canRestart: boolean) =>
  ({ stateDir: "/generated/state", pid: 4242, observedProtocol, requiredProtocol: PROTOCOL_VERSION, fingerprint: "0".repeat(64), canRestart });

test("a service protocol mismatch names both versions and what an SDK app can do about it", () => {
  const newer = new ServiceProtocolMismatch(review(PROTOCOL_VERSION + 1, false)).message;
  assert.match(newer, new RegExp(`protocol ${PROTOCOL_VERSION + 1}; this app requires ${PROTOCOL_VERSION}\\b`));
  assert.match(newer, /update @moguri-dev\/sdk in this app/); assert.match(newer, /its own stateDir/); assert.match(newer, /No service or state was replaced/);
  const older = new ServiceProtocolMismatch(review(PROTOCOL_VERSION - 1, true)).message;
  assert.match(older, new RegExp(`protocol ${PROTOCOL_VERSION - 1}; this app requires ${PROTOCOL_VERSION}\\b`));
  assert.match(older, /confirmUpgrade/); assert.match(older, /restartMoguriService/); assert.match(older, /Do not delete state/);
  const ancient = new ServiceProtocolMismatch(review(22, false)).message;
  assert.match(ancient, /protocol 22\b/); assert.match(ancient, /quit the app or process that started it/); assert.match(ancient, /No PID was signalled/);
});

test("reading a connection file of another protocol points to the calls that review and restart the service", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-version-"));
  try {
    await writeFile(join(directory, "connection.json"), JSON.stringify({ protocolVersion: PROTOCOL_VERSION - 1, baseUrl: "http://127.0.0.1:9",
      wsUrl: "ws://127.0.0.1:9/v1/events", token: "generated-private-version-token", pid: process.pid }), { mode: 0o600 });
    await assert.rejects(() => readConnection(directory), (error: Error) => {
      assert.match(error.message, new RegExp(`protocol ${PROTOCOL_VERSION - 1} does not match this client's ${PROTOCOL_VERSION}\\b`));
      assert.match(error.message, /connectMoguri/); assert.match(error.message, /do not delete state/);
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a snapshot of another protocol is refused with both versions and the fix, not a bare incompatibility", async () => {
  for (const [served, expected] of [[PROTOCOL_VERSION + 1, new RegExp(`protocol ${PROTOCOL_VERSION + 1}\\b[^]*protocol ${PROTOCOL_VERSION}\\b[^]*same @moguri-dev\\/sdk release`)],
    [PROTOCOL_VERSION, /snapshot[^]*not valid[^]*same @moguri-dev\/sdk release/]] as const) {
    const server = createServer((_request, response) => { response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ protocolVersion: served, seq: 0 })); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address(); assert.ok(address && typeof address !== "string");
    const sdk = new MoguriSdk({ protocolVersion: PROTOCOL_VERSION, baseUrl: `http://127.0.0.1:${address.port}`, wsUrl: `ws://127.0.0.1:${address.port}/v1/events`,
      token: "generated-private-version-token", pid: process.pid });
    try {
      await assert.rejects(() => sdk.connect(), (error: unknown) => {
        assert.ok(error instanceof ClientError); assert.equal(error.code, "protocol_incompatible"); assert.match(error.message, expected);
        return true;
      });
    } finally { sdk.disconnect(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  }
});

test("connecting without autoStart to a directory no service owns says so and how to start one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-unowned-"));
  try {
    await assert.rejects(() => connectMoguri({ stateDir: directory, autoStart: false }), (error: Error & { code?: string }) => {
      assert.match(error.message, /No Moguri service is running for /); assert.ok(error.message.includes(directory));
      assert.match(error.message, /createRuntime\(\{ stateDir \}\)/); assert.match(error.message, /autoStart: false/);
      assert.equal(error.code, "ENOENT");
      return true;
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
