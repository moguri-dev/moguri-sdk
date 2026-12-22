// The Linux half of D08, run against an independently installed package: the real service process, started the way a client starts
// it, with its data key in a real Secret Service keyring. Only the model is scripted. docs/platform-support.md says how to run it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fixtureProvider } from "../fixture.ts";
// CI stretches harness deadlines on slower shared runners (#1); product latency budgets are never scaled.
const ciTime = (milliseconds) => milliseconds * Math.max(1, Number(process.env.MOGURI_TEST_TIME_SCALE) || 1);

const [installed, mode] = process.argv.slice(2);
if (!installed || !["session", "no-keyring"].includes(mode)) throw new Error("Provide the independently installed package root and a mode: session or no-keyring.");
if (process.platform !== "linux") throw new Error("This qualification runs on Linux only.");
const { MoguriSdk, PROTOCOL_VERSION } = await import(pathToFileURL(join(installed, "dist/sdk/index.mjs")).href);
const { ensureConnection, restartMoguriService, stopMoguriService } = await import(pathToFileURL(join(installed, "dist/sdk/node.mjs")).href);
const run = promisify(execFile), owner = "owner@generated.invalid";
const root = await mkdtemp(join(tmpdir(), `moguri-generated-linux-${mode}-`)), stateDir = join(root, "state");

async function eventually(check, timeout, what) {
  for (const deadline = Date.now() + ciTime(timeout); !(await check());) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function noKeyring() {
  // What a headless box, a container or an SSH login looks like: no session bus at all.
  delete process.env.DBUS_SESSION_BUS_ADDRESS; process.env.XDG_RUNTIME_DIR = join(root, "no-runtime");
  await assert.rejects(ensureConnection({ stateDir }), (error) => {
    assert.match(error.message, /Moguri service exited with code 1 before becoming ready: .*could not use a Secret Service keyring on this Linux host/);
    assert.match(error.message, /dbus-run-session/); assert.match(error.message, /gnome-keyring-daemon --unlock/); assert.match(error.message, /Nothing was stored in plain text\./);
    return true;
  });
  assert.equal((await readdir(stateDir)).includes("connection.json"), false, "a refused start publishes no connection");
}

async function session() {
  const project = join(root, "project"), client = join(root, "phone-client"), seconds = 100_000 + Math.floor(Math.random() * 800_000);
  await mkdir(project); await mkdir(client);
  await writeFile(join(client, "index.html"), "<!doctype html><title>Generated phone client</title>");
  const sleepers = async () => (await run("ps", ["-eo", "pid=,args="])).stdout.split("\n").map((line) => line.trim())
    .filter((line) => line.endsWith(`sleep ${seconds}`) && !line.includes("sh -c")).map((line) => Number(line.split(/\s+/)[0]));
  // A grandchild in the command's group, a child in its own session, a double-forked daemon and a nohup child: all must stop.
  const tree = `(sleep ${seconds} &) ; setsid sleep ${seconds} & (setsid sh -c 'sleep ${seconds} &' &) ; nohup setsid sleep ${seconds} >/dev/null 2>&1 & sleep ${seconds}`;
  const model = await fixtureProvider({ exposeModels: true, respond: (request) => {
    const index = request.messages.findLastIndex((message) => message.role === "user");
    const prompt = JSON.stringify(request.messages[index]?.content ?? ""), tools = request.messages.slice(index + 1).filter((message) => message.role === "tool").length;
    if (prompt.includes("generated edit")) {
      if (tools === 0) return { tool: { name: "write_file", args: { path: "generated.txt", text: "Generated Linux edit.\n", expectedDigest: "absent" } } };
      if (tools === 1) return { tool: { name: "run_command", args: { command: "uname -s > generated-host.txt && cat generated.txt >> generated-host.txt", timeoutMs: 10_000 } } };
      return { text: "Generated edit and command finished." };
    }
    if (prompt.includes("generated long command") && tools === 0) return { tool: { name: "run_command", args: { command: tree, timeoutMs: 120_000 } } };
    return { text: "Generated reply after the restart." };
  } });
  process.env.MOGURI_PHONE_CLIENT_DIR = client;
  let sdk, started = false;
  const approvals = [], asked = [];
  const approve = async (id) => {
    const approval = current(id).pendingApproval;
    if (!approval || approvals.includes(approval.id)) return;
    approvals.push(approval.id); asked.push(approval.call.name);
    await sdk.command({ type: "approval.respond", sessionId: id, approvalId: approval.id, allow: true });
  };
  const current = (id) => sdk.sessions.get(id);
  const settled = async (id) => {
    await eventually(async () => {
      await approve(id);
      const value = current(id);
      return !value.turnId && ["completed", "stopped", "partial", "failed"].includes(value.status);
    }, 60_000, "the turn to settle");
    return current(id);
  };
  const send = async (id, text) => {
    await sdk.command({ type: "draft.save", sessionId: id, expectedRevision: current(id).draft.revision, text, attachments: [] });
    await eventually(async () => current(id).draft.text === text, 10_000, "the saved draft");
    await sdk.command({ type: "message.send", sessionId: id, expectedRevision: current(id).draft.revision, delivery: "queue" });
  };
  try {
    let connection = await ensureConnection({ stateDir });
    started = true;
    const firstPid = connection.pid;
    assert.notEqual(firstPid, process.pid); assert.equal(connection.protocolVersion, PROTOCOL_VERSION);
    assert.match((await run("ps", ["-o", "args=", "-p", String(firstPid)])).stdout, /dist\/service\.mjs/, "the installed service entry runs, not this checkout's source");
    sdk = await new MoguriSdk(connection).ready();
    const capabilities = sdk.getState().snapshot.capabilities;
    assert.deepEqual(capabilities.find((capability) => capability.env === "Local"), { env: "Local", ready: true, reason: "Runs directly on this computer. Shell commands are not sandboxed." });
    const sandbox = capabilities.find((capability) => capability.env === "Sandbox");
    assert.equal(sandbox.ready, false); assert.match(sandbox.reason, /Sandbox is unsupported on this host: .*There is no Linux port yet\. Sandbox chats never fall back to Local\./);

    const settings = sdk.settings.get();
    const endpoint = { id: "generated-linux", name: "Generated scripted model", enabled: true, baseUrl: `${model.baseUrl}/v1`, auth: "none",
      models: [{ id: model.modelId, name: "Generated scripted model", contextWindow: model.contextWindow, maxTokens: 4096, imageInput: false }] };
    await sdk.settings.update({ ...settings.values, localModels: [endpoint] }, settings.revision);
    let local;
    await eventually(async () => Boolean(local = sdk.getState().snapshot.provider.models.find((candidate) => candidate.source === "local")), 20_000, "the scripted model");
    const added = await sdk.projects.add(project), created = await sdk.sessions.create(added.id, "Generated Linux session"), id = created.id;
    await sdk.sessions.configure(id, { ...current(id).controls, env: "Local", modelId: local.id, autonomy: "Manual" });

    // An edit and a command. Manual asks before the command runs, and the user allows it.
    await send(id, "Please make the generated edit.");
    assert.equal((await settled(id)).status, "completed");
    assert.deepEqual(asked, ["run_command"], "the command waited for an approval");
    assert.equal(await readFile(join(project, "generated.txt"), "utf8"), "Generated Linux edit.\n");
    assert.equal(await readFile(join(project, "generated-host.txt"), "utf8"), "Linux\nGenerated Linux edit.\n");

    // Stopping a running turn leaves no descendant, including the ones that left the command's process group.
    await send(id, "Please run the generated long command.");
    await eventually(async () => {
      await approve(id);
      return (await sleepers()).length === 5;
    }, 30_000, "the generated command tree");
    await sdk.command({ type: "session.stop", sessionId: id });
    assert.notEqual((await settled(id)).status, "completed");
    assert.deepEqual(await sleepers(), [], "no descendant of the stopped command survives");

    // A terminal runs input and belongs to an owner that outlives the service.
    const opened = await sdk.terminal.open(id), marker = join(project, "generated-terminal-once");
    const before = await sdk.terminal.read(opened.id);
    await sdk.terminal.input(opened.id, `printf 'GENERATED_ONCE\\n' >> '${marker}'\n`);
    await eventually(async () => {
      try { return (await readFile(marker, "utf8")) === "GENERATED_ONCE\n"; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    }, 10_000, "the terminal input to run");

    // A phone reaches the same Linux host through the gateway that Tailscale Serve fronts.
    const port = await freePort();
    await sdk.application.phone.configure({ enabled: true, port, allowedLogins: [owner] }, (await sdk.application.phone.status()).gateway.revision);
    const gateway = (await sdk.application.phone.status()).gateway;
    assert.ok(gateway.listening, gateway.diagnostic ?? "the phone gateway should listen");
    assert.equal(gateway.serveCommand, `tailscale serve --bg --https=443 http://127.0.0.1:${port}`);
    const origin = `http://127.0.0.1:${port}`, identity = { "Tailscale-User-Login": owner };
    assert.match(await (await fetch(`${origin}/`)).text(), /Generated phone client/);
    const { code } = await sdk.application.phone.pair();
    const paired = await fetch(`${origin}/phone/v1/pair`, { method: "POST", headers: { ...identity, "Content-Type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Generated Android phone", protocolVersion: PROTOCOL_VERSION }) });
    assert.equal(paired.status, 200);
    const device = await paired.json();
    const seen = await (await fetch(`${origin}/phone/v1/snapshot`, { headers: { ...identity, Authorization: `Bearer ${device.token}`, "X-Moguri-Profile": device.profileId } })).json();
    assert.ok(seen.sessions.some((value) => value.id === id));
    assert.equal(seen.capabilities.find((capability) => capability.env === "Local")?.ready, true);

    // Features with no Linux port, or that need the packaged app, say so.
    assert.match((await sdk.application.updates.status()).update.diagnostic ?? "", /only in the packaged Linux app/);
    assert.equal((await sdk.application.disk.status()).disk.supported, false);
    await assert.rejects(sdk.application.disk.configure(8, sdk.settings.get().revision), /Virtual disks are unsupported on this host: .*hdiutil.*Nothing was created\./);
    const stainless = await sdk.stainless.status();
    assert.equal(stainless.supported, false); assert.match(stainless.diagnostic ?? "", /macOS only/);
    await assert.rejects(sdk.sessions.configure(id, { ...current(id).controls, env: "Sandbox" }), /Sandbox is unsupported on this host/);
    assert.equal(current(id).controls.env, "Local");

    // Restart: the data key comes back from the keyring, the session and terminal are still there, and the session continues.
    const requestsBefore = model.requests.length;
    sdk.disconnect(); sdk = undefined;
    connection = await restartMoguriService({ stateDir, explicitStateDir: true });
    assert.notEqual(connection.pid, firstPid);
    sdk = await new MoguriSdk(connection).ready();
    assert.equal(current(id).title, "Generated Linux session"); assert.equal(current(id).controls.modelId, local.id);
    const after = await sdk.terminal.read(opened.id);
    assert.equal(after.terminal.pid, before.terminal.pid); assert.equal(after.terminal.status, "running");
    assert.equal((await sdk.application.phone.status()).gateway.devices.length, 1);
    await eventually(async () => sdk.getState().snapshot.provider.models.some((candidate) => candidate.id === local.id), 20_000, "the scripted model after the restart");
    // The stopped turn left its workspace waiting for an explicit resume, and that wait survived the restart too.
    await assert.rejects(send(id, "Please continue after the generated restart."), { code: "workspace_unconfirmed" });
    await sdk.command({ type: "session.resume", sessionId: id });
    await sdk.command({ type: "message.send", sessionId: id, expectedRevision: current(id).draft.revision, delivery: "queue" });
    assert.equal((await settled(id)).status, "completed");
    assert.equal(model.requests.length, requestsBefore + 1);
    assert.ok(JSON.stringify(model.requests.at(-1)).includes("Please make the generated edit."), "the resumed turn carries the earlier conversation");
    await sdk.terminal.close(opened.id);
  } finally {
    sdk?.disconnect();
    try { if (started) await stopMoguriService(stateDir); }
    finally {
      for (const pid of await sleepers()) process.kill(pid, "SIGKILL");
      await model.close();
    }
  }
}

try { await (mode === "session" ? session() : noKeyring()); }
finally { await rm(root, { recursive: true, force: true }); }
console.log(`Linux Local runtime qualification passed: ${mode}.`);
