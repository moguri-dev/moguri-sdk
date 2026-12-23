// The Windows half of D08, run against an independently installed package: the real service process, started the way a client starts
// it, with its data key in the real Windows Credential Manager. Only the model is scripted. docs/platform-support.md says how to run it.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureProvider } from "../fixture.ts";
import { eventually, sessionDriver } from "./local-runtime-driver.mjs";
import { accountsWithAccess, processesWith } from "./windows-processes.mjs";
import { requireGitBash } from "../../apps/service/src/windows-programs.ts";

const installed = process.argv[2];
if (!installed) throw new Error("Provide the independently installed package root.");
if (process.platform !== "win32") throw new Error("This qualification runs on Windows only.");
const { MoguriSdk, PROTOCOL_VERSION } = await import(pathToFileURL(join(installed, "dist/sdk/index.mjs")).href);
const { ensureConnection, restartMoguriService, stopMoguriService } = await import(pathToFileURL(join(installed, "dist/sdk/node.mjs")).href);
const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-windows-session-"))), stateDir = join(root, "state");
const project = join(root, "project"), seconds = String(100_000 + Math.floor(Math.random() * 800_000));
await mkdir(project);

// Background jobs, some whose parent is gone or that ignore hangups, and the foreground command: all must stop. Programs of Git for
// Windows do not show their arguments to Windows, so the waiting one is a copy on PATH that carries the ID in its name.
const wait = `generated-${seconds}`, programs = join(root, "programs"), tree = `(${wait} 9999 &); (nohup ${wait} 9999 >/dev/null 2>&1 &); ${wait} 9999 & nohup ${wait} 9999 >/dev/null 2>&1 & ${wait} 9999`;
await mkdir(programs);
await copyFile(join(dirname(requireGitBash().bash), "sleep.exe"), join(programs, `${wait}.exe`));
process.env.PATH = `${process.env.PATH}${delimiter}${programs}`;
const model = await fixtureProvider({ exposeModels: true, respond: (request) => {
  const index = request.messages.findLastIndex((message) => message.role === "user");
  const prompt = JSON.stringify(request.messages[index]?.content ?? ""), tools = request.messages.slice(index + 1).filter((message) => message.role === "tool").length;
  if (prompt.includes("generated edit")) {
    if (tools === 0) return { tool: { name: "write_file", args: { path: "generated.txt", text: "Generated Windows edit.\n", expectedDigest: "absent" } } };
    if (tools === 1) return { tool: { name: "run_command", args: { command: "uname -s > generated-host.txt && cat generated.txt >> generated-host.txt", timeoutMs: 20_000 } } };
    return { text: "Generated edit and command finished." };
  }
  if (prompt.includes("generated long command") && tools === 0) return { tool: { name: "run_command", args: { command: tree, timeoutMs: 300_000 } } };
  return { text: "Generated reply after the restart." };
} });
let sdk, started = false;
const { asked, approve, current, settled, send } = sessionDriver(() => sdk);
try {
  let connection = await ensureConnection({ stateDir });
  started = true;
  const firstPid = connection.pid;
  assert.notEqual(firstPid, process.pid); assert.equal(connection.protocolVersion, PROTOCOL_VERSION);
  assert.ok((await processesWith("dist\\service.mjs")).includes(firstPid), "the installed service entry runs, not this checkout's source");
  for (const path of [stateDir, join(stateDir, "connection.json")]) {
    const accounts = await accountsWithAccess(path);
    assert.ok(accounts.length > 0 && accounts.every((account) => !/Users|Everyone|Authenticated|Guests/i.test(account)), `only this user, SYSTEM and Administrators reach ${path}: ${accounts.join(", ")}`);
  }
  sdk = await new MoguriSdk(connection).ready();
  const capability = (env) => sdk.getState().snapshot.capabilities.find((value) => value.env === env);
  assert.deepEqual(capability("Local"), { env: "Local", ready: true, reason: "Runs directly on this computer. Shell commands are not sandboxed." });
  assert.equal(capability("Sandbox").ready, false); assert.match(capability("Sandbox").reason, /Sandbox is unsupported on this host: .*There is no Windows port yet\. Sandbox chats never fall back to Local\./);

  const settings = sdk.settings.get();
  const endpoint = { id: "generated-windows", name: "Generated scripted model", enabled: true, baseUrl: `${model.baseUrl}/v1`, auth: "none",
    models: [{ id: model.modelId, name: "Generated scripted model", contextWindow: model.contextWindow, maxTokens: 4096, imageInput: false }] };
  await sdk.settings.update({ ...settings.values, localModels: [endpoint] }, settings.revision);
  let local;
  await eventually(async () => Boolean(local = sdk.getState().snapshot.provider.models.find((candidate) => candidate.source === "local")), 20_000, "the scripted model");
  const added = await sdk.projects.add(project), created = await sdk.sessions.create(added.id, "Generated Windows session"), id = created.id;
  await sdk.sessions.configure(id, { ...current(id).controls, env: "Local", modelId: local.id, autonomy: "Manual" });

  // An edit and a command. Manual asks before the command runs, and the user allows it.
  await send(id, "Please make the generated edit.");
  assert.equal((await settled(id)).status, "completed");
  assert.deepEqual(asked, ["run_command"], "the command waited for an approval");
  assert.equal(await readFile(join(project, "generated.txt"), "utf8"), "Generated Windows edit.\n");
  assert.match(await readFile(join(project, "generated-host.txt"), "utf8"), /^MINGW64_NT-\S+\nGenerated Windows edit\.\n$/, "the command ran in Bash from Git for Windows");

  // Stopping a running turn leaves no descendant, including the ones that detached.
  await send(id, "Please run the generated long command.");
  await eventually(async () => {
    await approve(id);
    const running = (await processesWith(seconds)).length;
    if (running < 5 && !current(id).turnId) throw new Error(`The generated command tree ended early: ${JSON.stringify(model.requests.at(-1)?.messages.at(-1))}`);
    return running >= 5;
  }, 60_000, "the generated command tree");
  await sdk.command({ type: "session.stop", sessionId: id });
  assert.notEqual((await settled(id)).status, "completed");
  assert.deepEqual(await processesWith(seconds), [], "no descendant of the stopped command survives");

  // A terminal runs input, resizes and belongs to an owner that outlives the service.
  const marker = join(project, "generated-terminal"), lines = async () => { try { return await readFile(marker, "utf8"); } catch (error) { if (error.code === "ENOENT") return ""; throw error; } };
  const opened = await sdk.terminal.open(id), before = await sdk.terminal.read(opened.id);
  assert.equal(before.terminal.status, "running"); assert.ok(before.terminal.pid > 0);
  await sdk.terminal.resize(opened.id, 101, 31);
  await sdk.terminal.input(opened.id, `printf '%s %s\\n' "$(uname -o)" "$(tput cols)x$(tput lines)" >> generated-terminal\r`);
  await eventually(async () => (await lines()) === "Msys 101x31\n", 30_000, "the terminal input to run at its new size");

  // Features with no Windows port say so.
  assert.match((await sdk.application.updates.status()).update.diagnostic ?? "", /Updates are unsupported on this host: .*There is no Windows port yet/);
  assert.equal((await sdk.application.disk.status()).disk.supported, false);
  await assert.rejects(sdk.application.disk.configure(8, sdk.settings.get().revision), /Virtual disks are unsupported on this host: .*Nothing was created\./);
  const stainless = await sdk.stainless.status();
  assert.equal(stainless.supported, false); assert.match(stainless.diagnostic ?? "", /macOS only/);
  await assert.rejects(sdk.sessions.configure(id, { ...current(id).controls, env: "Sandbox" }), /Sandbox is unsupported on this host/);
  assert.equal(current(id).controls.env, "Local");

  // Restart: the data key comes back from Credential Manager, the session and terminal are still there, and the session continues.
  const requestsBefore = model.requests.length;
  sdk.disconnect(); sdk = undefined;
  connection = await restartMoguriService({ stateDir, explicitStateDir: true });
  assert.notEqual(connection.pid, firstPid);
  sdk = await new MoguriSdk(connection).ready();
  assert.equal(current(id).title, "Generated Windows session"); assert.equal(current(id).controls.modelId, local.id);
  const after = await sdk.terminal.read(opened.id);
  assert.equal(after.terminal.pid, before.terminal.pid); assert.equal(after.terminal.status, "running");
  await sdk.terminal.input(opened.id, "echo reconnected >> generated-terminal\r");
  await eventually(async () => (await lines()) === "Msys 101x31\nreconnected\n", 30_000, "the reconnected terminal to run input");
  await eventually(async () => sdk.getState().snapshot.provider.models.some((candidate) => candidate.id === local.id), 20_000, "the scripted model after the restart");
  // The stopped turn left its workspace waiting for an explicit resume, and that wait survived the restart too.
  await assert.rejects(send(id, "Please continue after the generated restart."), { code: "workspace_unconfirmed" });
  await sdk.command({ type: "session.resume", sessionId: id });
  await sdk.command({ type: "message.send", sessionId: id, expectedRevision: current(id).draft.revision, delivery: "queue" });
  assert.equal((await settled(id)).status, "completed");
  assert.equal(model.requests.length, requestsBefore + 1);
  assert.ok(JSON.stringify(model.requests.at(-1)).includes("Please make the generated edit."), "the resumed turn carries the earlier conversation");
  await sdk.terminal.close(opened.id);
  await eventually(async () => !(await processesWith("terminal-broker.mjs")).length, 30_000, "the terminal owner to exit after its last terminal closed");
} finally {
  sdk?.disconnect();
  try { if (started) await stopMoguriService(stateDir); }
  finally {
    for (const pid of await processesWith(seconds)) process.kill(pid, "SIGKILL");
    await model.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}
assert.deepEqual(await processesWith(installed), [], "nothing of the installed service is left running");
console.log("Windows Local runtime qualification passed.");
