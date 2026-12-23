import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer, connect } from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bytesDigest, readProjectFile, scopedPath, scopedPathSync, writeProjectFile } from "../apps/service/src/files.ts";
import { gitCheckinBytes, gitFileModes } from "../apps/service/src/git-checkin.ts";
import { readWorkspaceGit } from "../apps/service/src/project-git.ts";
import { NativePowerDriver } from "../apps/service/src/keep-awake.ts";
import { isPrivateEndpoint, listenPrivately, localEndpoint } from "../apps/service/src/local-endpoint.ts";
import { keychainEntry } from "../apps/service/src/os-keychain.ts";
import { ownChild, signalTree, stopGroup, OWNED_SPAWN } from "../apps/service/src/process-tree.ts";
import { sourceRoot } from "../apps/service/src/repository-source.ts";
import { RemoteRuntime } from "../apps/service/src/remote.ts";
import { executeReviewedScript } from "../apps/service/src/script-execution.ts";
import { runCommand } from "../apps/service/src/supervisor.ts";
import { bashFromInput, findGitBash, findWindowsProgram, hostProgram, requireGitBash } from "../apps/service/src/windows-programs.ts";
import { isUserPrivate, makePrivateDirectorySync, openNoFollow, openNoFollowSync, removeTree, replaceFile } from "../packages/client/src/private-files.ts";
import { readFileSecurity } from "../packages/client/src/windows-native.ts";
import type { ScriptExecution } from "../packages/protocol/src/script-reviews.ts";
import { ciTime } from "./fixtures/time-scale.ts";
import { eventually } from "./fixtures/local-runtime-driver.mjs";
import { createSshTarget } from "./fixtures/ssh-target.ts";
import { windowsOnly } from "./fixtures/windows.ts";
import { accountsWithAccess, lingeringTree, processesWith } from "./fixtures/windows-processes.mjs";

// What the Windows Local runtime rests on, checked against the real system calls. The rules without system calls are in tests/windows-support.test.ts.
const run = promisify(execFile), icacls = join(process.env.SystemRoot ?? "", "System32", "icacls.exe");
const unique = () => String(100_000 + Math.floor(Math.random() * 800_000));
async function folder(t: TestContext): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-windows-")));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return path;
}
const privateNow = (path: string) => isUserPrivate(path, statSync(path, { bigint: true }));

test("private folders keep other accounts out, and a loosened or replaced one is noticed", windowsOnly, async (t) => {
  const root = await folder(t), state = join(root, "state", "nested");
  makePrivateDirectorySync(state, { recursive: true });
  await writeFile(join(state, "secret"), "generated");
  assert.equal(privateNow(state), true); assert.equal(privateNow(join(state, "secret")), true, "files inside inherit the same access");
  const accounts = await accountsWithAccess(state);
  assert.equal(accounts.length, 3, accounts.join(", ")); assert.ok(accounts.every((account) => !/Users|Everyone|Authenticated/i.test(account)), accounts.join(", "));
  await run(icacls, [join(state, "secret"), "/grant", "*S-1-5-32-545:R"]);
  assert.equal(privateNow(join(state, "secret")), false, "another account may read it now");
  assert.equal(isUserPrivate(join(state, "secret"), statSync(join(state, "secret")), "read"), true);
  await run(icacls, [state, "/grant", "*S-1-1-0:(OI)(CI)(IO)F"]);
  assert.equal(privateNow(state), false, "an entry only new files inherit counts too");
  const before = statSync(root, { bigint: true });
  assert.equal(isUserPrivate(state, before), false, "the checked path is no longer the inspected object");
  assert.throws(() => makePrivateDirectorySync(state), { code: "EEXIST" });
});

test("links and junctions are refused where symbolic links are", windowsOnly, async (t) => {
  const root = await folder(t), outside = await folder(t);
  await mkdir(join(root, "src")); await writeFile(join(root, "src", "file.txt"), "generated"); await writeFile(join(outside, "file.txt"), "outside");
  await symlink(outside, join(root, "junction"), "junction"); await symlink(join(outside, "file.txt"), join(root, "link.txt"), "file");
  await symlink(outside, join(root, "folder-link"), "dir");
  for (const path of ["junction/file.txt", "junction", "link.txt", "folder-link/file.txt", "..\\file.txt", "../file.txt", outside, "src/../../x", "NUL", "src/file.txt:stream", "src/file.txt.", "src /file.txt", ".git /config", "GIT~1/config", ".git::$INDEX_ALLOCATION/config"]) {
    await assert.rejects(scopedPath(root, path, true), (error: unknown) => error instanceof Error && "code" in error && ["path_denied", "ENOENT"].includes(String(error.code)), path);
    assert.throws(() => scopedPathSync(root, path, true), { code: "path_denied" }, path);
  }
  assert.equal(await scopedPath(root, "SRC\\FILE.TXT"), join(root, "src", "file.txt"), "another letter case is the same file");
  assert.equal(await scopedPath(root, "src/file.txt"), join(root, "src", "file.txt"));
  for (const path of [join(root, "link.txt")]) { await assert.rejects(openNoFollow(path), { code: "ELOOP" }); assert.throws(() => openNoFollowSync(path), { code: "ELOOP" }); }
});

test("paths longer than 260 characters work", windowsOnly, async (t) => {
  const root = await folder(t), deep = Array.from({ length: 12 }, () => "generated-long-folder-name").join("\\");
  await mkdir(join(root, deep), { recursive: true });
  assert.ok(join(root, deep).length > 300);
  await writeProjectFile(root, `${deep}\\file.txt`, "generated", "absent");
  const read = await readProjectFile(root, `${deep}\\file.txt`);
  assert.equal(read.text, "generated"); assert.equal(read.path, `${deep.replaceAll("\\", "/")}/file.txt`, "project paths use forward slashes");
  makePrivateDirectorySync(join(root, deep, "private")); assert.equal(privateNow(join(root, deep, "private")), true);
});

test("an edit keeps the access list set on the file and waits out a program that has it open", { ...windowsOnly, timeout: ciTime(30_000) }, async (t) => {
  const root = await folder(t), path = join(root, "file.txt");
  await writeFile(path, "before");
  await run(icacls, [path, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`]);
  const before = readFileSecurity(path);
  await writeProjectFile(root, "file.txt", "after", bytesDigest(Buffer.from("before")));
  assert.equal(await readFile(path, "utf8"), "after"); assert.deepEqual(readFileSecurity(path).entries, before.entries);
  // PowerShell opens it without sharing deletion, as many editors and scanners do, and lets go after a moment.
  await writeFile(join(root, "next"), "replacement");
  const holder = spawn("powershell.exe", ["-NoProfile", "-Command", "$f=[IO.File]::Open($env:GENERATED_FILE,'Open','Read','Read');[Console]::WriteLine('held');Start-Sleep -Milliseconds 600;$f.Close()"],
    { env: { ...process.env, GENERATED_FILE: path }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  await replaceFile(join(root, "next"), path);
  assert.equal(await readFile(path, "utf8"), "replacement");
});

const node = (source: string, ...args: string[]) => spawn(process.execPath, ["-e", source, ...args], { ...OWNED_SPAWN, stdio: ["ignore", "pipe", "ignore"] });
test("stopping an owned process ends its whole tree, also descendants that detached and lost their parent", { ...windowsOnly, timeout: ciTime(60_000) }, async () => {
  const mark = `generated-tree-${unique()}`;
  // The child starts a detached grandchild through a middle process that exits at once.
  const child = ownChild(node(`const {spawn}=require("node:child_process");const idle="setInterval(()=>{},1000)";
    spawn(process.execPath,["-e","require('node:child_process').spawn(process.execPath,['-e','"+idle+"',process.argv[1]],{detached:true,stdio:'ignore'}).unref()",process.argv[1]],{detached:true,stdio:"ignore"}).unref();
    spawn(process.execPath,["-e",idle,process.argv[1]],{stdio:"ignore"});setInterval(()=>{},1000);console.log("ready")`, mark));
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  await eventually(async () => (await processesWith(mark)).length === 3, 20_000, "the generated processes");
  assert.equal(await stopGroup(child.pid!), true);
  assert.deepEqual(await processesWith(mark), []); assert.equal(signalTree(child.pid!, 0), "absent");
});

test("a process that dies takes the trees it owns with it", { ...windowsOnly, timeout: ciTime(60_000) }, async () => {
  const mark = `generated-owner-${unique()}`;
  const owner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import {spawn} from "node:child_process";import {ownChild,OWNED_SPAWN} from "./apps/service/src/process-tree.ts";
    ownChild(spawn(process.execPath,["-e","setInterval(()=>{},1000)","${mark}-child"],{...OWNED_SPAWN,stdio:"ignore"}));console.log("ready");setInterval(()=>{},1000);`], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => owner.stdout.once("data", resolve));
  assert.equal((await processesWith(`,1000) ${mark}-child`)).length, 1);
  owner.kill("SIGKILL");
  await eventually(async () => (await processesWith(`,1000) ${mark}-child`)).length === 0, 20_000, "the generated processes");
});

test("a folder a program is just leaving is removed after a short wait", windowsOnly, async (t) => {
  const used = join(await folder(t), "used"); await mkdir(used);
  const child = spawn(process.execPath, ["-e", "console.log('ready');setTimeout(()=>{},500)"], { cwd: used, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => child.stdout.once("data", resolve));
  await assert.rejects(rm(used, { recursive: true }), { code: "EBUSY" });
  await removeTree(used);
  await assert.rejects(stat(used), { code: "ENOENT" });
});

test("a process ID this service did not start is never signalled", windowsOnly, async () => {
  const child = node("setInterval(()=>{},1000);console.log('ready')");
  await new Promise((resolve) => child.stdout!.once("data", resolve));
  assert.equal(signalTree(child.pid!, "SIGKILL"), "unconfirmed"); assert.equal(child.exitCode, null);
  child.kill(); await new Promise((resolve) => child.once("exit", resolve));
});

test("a command runs in Bash from Git for Windows with its exact text, and stopping it leaves nothing", { ...windowsOnly, timeout: ciTime(90_000) }, async (t) => {
  const root = await folder(t), never = new AbortController().signal, command = (text: string, signal = never, timeout = ciTime(20_000)) => runCommand(root, text, timeout, signal, () => {}, () => {});
  const bash = findGitBash();
  assert.ok(bash); assert.ok(!/system32|windowsapps/i.test(bash.bash));
  const text = `printf '%s\\n' "$(uname -s)" 'a "quoted" \\back\\slash * $HOME %PATH% ^&|<>' "caf\u00e9 \u{1f511}"; echo err >&2; exit 3`;
  const result = await command(text);
  assert.equal(result.exitCode, 3, result.text);
  assert.match(result.text, /MINGW64_NT/); assert.ok(result.text.includes(`a "quoted" \\back\\slash * $HOME %PATH% ^&|<>\ncaf\u00e9 \u{1f511}`), result.text); assert.match(result.text, /err/);
  assert.match((await command("read -r value; echo \"read=$value status=$?\"")).text, /read= status=/, "a command gets no input");
  const long = "x".repeat(60_000);
  assert.match((await command(`value='${long}'; echo "length \${#value}"`)).text, /length 60000/, "longer than a Windows command line");
  const seconds = unique(), abort = new AbortController();
  const running = command(lingeringTree(seconds), abort.signal, ciTime(60_000));
  let live: number[] = [];
  await eventually(async () => (live = await processesWith(seconds)).length >= 5, 30_000, "the generated processes").catch(async (error: unknown) => {
    abort.abort();
    throw new Error(`${live.length} of 5 generated processes ran: ${JSON.stringify(await running)}`, { cause: error });
  });
  abort.abort();
  const stopped = await running;
  assert.equal(stopped.outcome, "partial"); assert.equal(stopped.cleanup, "known-group-stopped"); assert.deepEqual(await processesWith(seconds), []);
});

test("reviewed scripts run their reviewed bytes, name and arguments", { ...windowsOnly, timeout: ciTime(60_000) }, async (t) => {
  const root = await folder(t), rootDigest = bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root)))), args = ["two words", "*", "a\"b", "", "caf\u00e9"];
  for (const [interpreter, path, text] of [
    ["bash", "generated.bash", "read -r input; printf '%s|' \"${0##*[\\\\/]}\" \"$#\" \"$@\" \"$input\"\n"], ["sh", "generated.sh", "read -r input; printf '%s|' \"${0##*[\\\\/]}\" \"$#\" \"$@\" \"$input\"\n"],
    ["python3", "generated.py", "import os,sys\nsys.stdout.reconfigure(encoding='utf-8')\nprint('|'.join([os.path.basename(__file__),str(len(sys.argv)-1),*sys.argv[1:],'']),end='|')\n"],
  ] as const) {
    // A different file waits under the reviewed name. It must not be what runs.
    await writeFile(join(root, path), "echo REPLACED\n");
    const execution: ScriptExecution = { reviewId: "generated-review", path, rootDigest, interpreter, args, text, digest: bytesDigest(Buffer.from(text)) };
    const result = await executeReviewedScript(root, execution, new AbortController().signal, () => {});
    assert.equal(result.outcome, "completed", result.text);
    assert.equal((JSON.parse(result.text) as { stdout: string }).stdout, `${path}|5|two words|*|a"b||caf\u00e9||`);
  }
});

test("programs come from absolute PATH folders only, and batch files refuse arguments cmd.exe would interpret", { ...windowsOnly, timeout: ciTime(30_000) }, async (t) => {
  const root = await folder(t), tools = join(root, "tools"), checkout = join(root, "checkout");
  await mkdir(tools); await mkdir(checkout);
  await writeFile(join(checkout, "git.exe"), "planted"); await writeFile(join(tools, "generated-tool.cmd"), "@echo off\r\necho [%1] [%2]\r\n");
  assert.equal(findWindowsProgram("git.exe", { Path: `.;checkout;${tools}` }), null);
  const env = { ...process.env, PATH: tools }, tool = hostProgram("generated-tool", ["two words", "plain"], env);
  assert.equal((await run(tool.command, tool.args, { windowsHide: true, windowsVerbatimArguments: true })).stdout.trim(), '["two words"] ["plain"]');
  for (const unsafe of ["a\"&calc", "%PATH%", "a|b", "a\nb", "a^b", "!x!"]) assert.throws(() => hostProgram("generated-tool", [unsafe], env), { code: "batch_argument" }, unsafe);
  assert.throws(() => bashFromInput(requireGitBash(), "echo a\0b"), { code: "shell_source" });
});

test("a named pipe admits only this user, and a name that is already taken is refused", { ...windowsOnly, timeout: ciTime(30_000) }, async (t) => {
  const root = await folder(t), endpoint = localEndpoint(root, "generated.sock"), server = createServer((socket) => { socket.on("error", () => {}).end("generated"); });
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  await listenPrivately(server, endpoint);
  assert.equal(await isPrivateEndpoint(endpoint), true);
  const answer = await new Promise<string>((resolve, reject) => { let text = ""; connect(endpoint).on("data", (chunk) => { text += chunk.toString("utf8"); }).on("end", () => resolve(text)).on("error", reject); });
  assert.equal(answer, "generated"); assert.equal(await isPrivateEndpoint(endpoint), true, "the next instance is private too");
  const second = createServer(); await assert.rejects(listenPrivately(second, endpoint), { code: "EADDRINUSE" });
  // A pipe with the default access list, which any account may read.
  const open = createServer(), plain = localEndpoint(root, "plain.sock");
  await new Promise<void>((resolve) => { open.listen(plain, resolve); });
  t.after(() => new Promise<void>((resolve) => { open.close(() => resolve()); }));
  assert.equal(await isPrivateEndpoint(plain), false);
  await assert.rejects(isPrivateEndpoint(localEndpoint(root, "missing.sock")), { code: "ENOENT" });
});

test("Windows Credential Manager keeps short and long values", { ...windowsOnly, timeout: ciTime(30_000) }, async (t) => {
  const service = "dev.moguri.generated.windows-qualification", entry = keychainEntry(service, `entry-${unique()}`);
  t.after(() => entry.deleteCredential().catch(() => {}));
  assert.equal(await entry.getPassword(), null);
  for (const value of ["generated", "x".repeat(1280), `${"y".repeat(1279)}\u{1f511}${"z".repeat(5000)}`]) { await entry.setPassword(value); assert.equal(await entry.getPassword(), value); }
  await entry.deleteCredential(); assert.equal(await entry.getPassword(), null);
  assert.equal((await run("cmdkey.exe", ["/list"])).stdout.includes(service), false, "no part stays behind");
});

test("keeping the computer awake is a system power request that ends with its lease", { ...windowsOnly, timeout: ciTime(30_000) }, async (t) => {
  const requests = async () => (await run(join(process.env.SystemRoot ?? "", "System32", "powercfg.exe"), ["/requests"])).stdout;
  try { await requests(); } catch { t.diagnostic("powercfg needs an elevated account, so only the lease itself was checked."); await (await new NativePowerDriver().start(() => {})).stop(); return; }
  const lease = await new NativePowerDriver().start(() => {});
  assert.match(await requests(), /node\.exe/); await lease.stop(); assert.doesNotMatch(await requests(), /node\.exe/);
});

test("line endings Git converts do not make edits, diffs or commits look different", { ...windowsOnly, timeout: ciTime(60_000) }, async (t) => {
  const root = await folder(t), git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }), signal = new AbortController().signal;
  git("init", "--quiet"); git("config", "core.autocrlf", "true"); git("config", "user.name", "Generated"); git("config", "user.email", "generated@example.invalid");
  await writeFile(join(root, "text.txt"), "one\r\ntwo\r\n"); await writeFile(join(root, "tool.sh"), "echo generated\r\n"); await writeFile(join(root, "data.bin"), Buffer.from([0, 13, 10, 1]));
  git("add", "."); git("update-index", "--chmod=+x", "tool.sh"); git("commit", "--quiet", "--no-gpg-sign", "-m", "Generated files");
  assert.equal(git("cat-file", "-s", "HEAD:text.txt").trim(), "8", "Git stored LF");
  assert.equal((await readWorkspaceGit(root, { deniedFolders: [] }, true, signal)).status, "", "an untouched CRLF file is clean");
  const before = await readProjectFile(root, "text.txt");
  await writeProjectFile(root, "text.txt", before.text.replace("two", "three"), before.digest);
  const changed = await readWorkspaceGit(root, { deniedFolders: [] }, true, signal);
  assert.equal(changed.status, " M text.txt"); assert.deepEqual(changed.diff.split("\n").filter((line) => /^[-+][^-+]/.test(line)).map((line) => line.trimEnd()), ["-two", "+three"]);
  const files = await Promise.all(["text.txt", "data.bin"].map(async (path) => ({ path, bytes: await readFile(join(root, path)) })));
  assert.deepEqual((await gitCheckinBytes(root, files, signal)).map(String), ["one\nthree\n", String(files[1]!.bytes)]);
  assert.deepEqual([...await gitFileModes(root, [{ path: "tool.sh", mode: 0o666 }, { path: "text.txt", mode: 0o666 }, { path: "new.txt", mode: 0o666 }], signal)],
    [["tool.sh", "100755"], ["text.txt", "100644"], ["new.txt", "100644"]]);
});

test("Remote reaches a pinned host through the OpenSSH client of Windows and refuses another key", { ...windowsOnly, timeout: ciTime(60_000) }, async (t) => {
  const root = join(await folder(t), "private");
  makePrivateDirectorySync(root);
  const worker = join(root, "worker.mjs"), peer = join(root, "peer.mjs");
  await writeFile(worker, "generated worker");
  // A Remote host is a Mac or Linux computer, so this peer only answers the probe. The connection, its framing and its checks are the real ones.
  await writeFile(peer, `import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", (line) => {
  const { protocol, workerDigest, root } = JSON.parse(line);
  process.stdout.write(JSON.stringify({ kind: "probe", info: { protocol, workerDigest, root, nodeVersion: process.version, platform: "generated" } }) + "\\n");
});`);
  const ssh = await createSshTarget(root, peer);
  t.after(() => ssh.close());
  const remote = new RemoteRuntime(root, () => ssh.target, worker), wrong = new RemoteRuntime(root, () => ({ ...ssh.target, hostKey: ssh.incorrectHostKey }), worker);
  t.after(() => Promise.all([remote.close(), wrong.close()]));
  const readiness = await remote.probe();
  assert.equal(readiness.ready, true, `${readiness.diagnostic} ${ssh.diagnostic}`); assert.equal(readiness.platform, "generated");
  await assert.rejects(wrong.probe(), /host-key verification failed/);
});
