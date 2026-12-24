import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesDigest } from "../apps/service/src/files.ts";
import { sourceRoot } from "../apps/service/src/repository-source.ts";
import { executeReviewedScript, macShellInput } from "../apps/service/src/script-execution.ts";
import { executeTool } from "../apps/service/src/tools.ts";
import { SCRIPT_REVIEW_MAX_BYTES, type ScriptExecution } from "../packages/protocol/src/script-reviews.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { groupExists, stopGroup } from "../apps/service/src/process-tree.ts";
import { waitFor } from "./fixture.ts";
import { existsSync } from "node:fs";
import { ciTime } from "./fixtures/time-scale.ts";

test("reviewed source executes immutable in-memory bytes without a temporary script or raw code in argv", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reviewed-execution-")));
  try {
    const rootDigest = bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root))));
    for (const [interpreter, path, text] of [
      ["sh", "generated.sh", "printf 'GENERATED_SHELL_RESULT\\n'"],
      ["bash", "generated.bash", "printf 'GENERATED_SHELL_RESULT\\n'"],
      ["node-module", "generated.mjs", "import {writeFileSync} from 'node:fs'; writeFileSync('generated-result.txt','GENERATED_MODULE_RESULT'); console.log(import.meta.url);"],
      ["node-commonjs", "generated.cjs", "console.log('GENERATED_COMMONJS_RESULT', __filename);"],
      ["node-module", "generated.mts", "const value: string = 'GENERATED_TYPESCRIPT_RESULT'; console.log(value);"],
    ] as const) {
      const execution: ScriptExecution = { reviewId: "generated-review", path, rootDigest, interpreter, args: [], text, digest: bytesDigest(Buffer.from(text)) };
      let pid = 0;
      const result = await executeReviewedScript(root, execution, new AbortController().signal, (value) => { pid = value; });
      assert.equal(result.outcome, "completed", result.text); assert.equal(result.isError, false);
      assert.ok(pid > 1);
      assert.ok(result.rawText?.includes(interpreter === "sh" || interpreter === "bash" ? "GENERATED_SHELL_RESULT" :
        interpreter === "node-commonjs" ? "GENERATED_COMMONJS_RESULT" : path.endsWith(".mts") ? "GENERATED_TYPESCRIPT_RESULT" : "generated.mjs"));
      await assert.rejects(() => readFile(join(root, path)), { code: "ENOENT" });
    }
    assert.equal(await readFile(join(root, "generated-result.txt"), "utf8"), "GENERATED_MODULE_RESULT");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reviewed script dispatch rejects changed source and root identities before starting a process", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reviewed-binding-")));
  try {
    const text = "printf GENERATED_MUST_NOT_START", rootDigest = bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root))));
    const execution: ScriptExecution = { reviewId: "generated-review", path: "generated.sh", rootDigest, interpreter: "sh", args: [], text, digest: bytesDigest(Buffer.from(text)) };
    for (const changed of [{ ...execution, text: text + "\n" }, { ...execution, rootDigest: "0".repeat(64) }]) {
      await assert.rejects(() => executeReviewedScript(root, changed, new AbortController().signal, () => assert.fail("Unbound script must not spawn.")), /source|root|digest/i);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a generated native grant binds distinct private-stage and guest roots without treating their inodes as interchangeable", async () => {
  const stage = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-script-private-")));
  const guest = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-script-guest-")));
  try {
    const rootDigest = bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(stage))));
    const guestRootDigest = bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(guest))));
    const text = "printf GENERATED_NATIVE_BOUND_SOURCE";
    const execution: ScriptExecution = { reviewId: "generated-native-review", path: "generated.sh", rootDigest,
      interpreter: "sh", args: [], text, digest: bytesDigest(Buffer.from(text)),
      native: { version: 1, executionId: "generated-execution", workspaceId: "generated-workspace", rootDigest, guestRootDigest } };
    // Generated root identities are not an actual guest or permission to run on the host.
    await assert.rejects(() => executeReviewedScript(guest, execution, new AbortController().signal,
      () => assert.fail("A generated grant must not become a Local native-process fallback.")), { code: "script_native_boundary" });
    const call = { id: "generated-native-call", name: "run_script", arguments: { path: execution.path, reviewId: "generated-native-review",
      expectedDigest: execution.digest, expectedRevision: 1 } };
    await assert.rejects(() => executeTool(guest, call, new AbortController().signal, () => {}, () => assert.fail("A Native grant cannot run as Local."), undefined,
      { mode: "agent", env: "Local", folders: { denied: [], readOnly: [] }, scriptExecution: execution }), /authority|exact|admitted/i);
    const { native: _native, ...local } = execution;
    await assert.rejects(() => executeTool(stage, call, new AbortController().signal, () => {}, () => assert.fail("A Local grant cannot run as Sandbox."), undefined,
      { mode: "agent", env: "Sandbox", folders: { denied: [], readOnly: [] }, scriptExecution: local }), /authority|exact|admitted/i);
    for (const native of [{ ...execution.native!, guestRootDigest: rootDigest }, { ...execution.native!, rootDigest: guestRootDigest }]) {
      await assert.rejects(() => executeReviewedScript(guest, { ...execution, native }, new AbortController().signal,
        () => assert.fail("A changed native root grant must not spawn.")), /root|binding|digest/i);
    }
    await assert.rejects(() => readFile(join(stage, "generated.sh")), { code: "ENOENT" });
    await assert.rejects(() => readFile(join(guest, "generated.sh")), { code: "ENOENT" });
  } finally { await rm(stage, { recursive: true, force: true }); await rm(guest, { recursive: true, force: true }); }
});

test("reviewed shell input preserves exact positional arguments, filename and the selected Bash mode", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reviewed-arguments-")));
  try {
    for (const interpreter of ["sh", "bash"] as const) {
      const path = "sh", text = `printf '%s\\n' "$0" "$1" "$2"\nif IFS= read -r value; then exit 23; fi\n${interpreter === "bash" ? "if [[ -o posix ]]; then exit 19; fi" : ""}`;
      const execution: ScriptExecution = { reviewId: "generated-shell-arguments", path, rootDigest: bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root)))),
        interpreter, args: ["--generated-argument", "Generated argument with spaces"], text, digest: bytesDigest(Buffer.from(text)) };
      const result = await executeReviewedScript(root, execution, new AbortController().signal, () => {});
      assert.equal(result.outcome, "completed", result.text);
      assert.equal(JSON.parse(result.text).stdout, `${join(root, path)}\n--generated-argument\nGenerated argument with spaces\n`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a reviewed shell script runs to its last line at every admitted size", { timeout: ciTime(60_000) }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reviewed-size-")));
  try {
    const rootDigest = bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root))));
    for (const interpreter of ["sh", "bash"] as const) for (const bytes of [60 * 1024, 70 * 1024, SCRIPT_REVIEW_MAX_BYTES]) {
      const start = "#!/bin/sh\nprintf 'GENERATED_FIRST '\n", end = "\nprintf 'GENERATED_LAST é'\n", line = `# ${"x".repeat(61)}\n`;
      const fill = bytes - Buffer.byteLength(start + end), text = start + line.repeat(Math.floor(fill / line.length)) + "#".repeat(fill % line.length) + end;
      assert.equal(Buffer.byteLength(text), bytes);
      const execution: ScriptExecution = { reviewId: "generated-long-review", path: "generated.sh", rootDigest, interpreter, args: [], text, digest: bytesDigest(Buffer.from(text)) };
      const result = await executeReviewedScript(root, execution, new AbortController().signal, () => {});
      assert.equal(result.outcome, "completed", result.text);
      assert.equal(JSON.parse(result.text).stdout, "GENERATED_FIRST GENERATED_LAST é", `${interpreter} with ${bytes} bytes`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a macOS shell waits for late script text and refuses incomplete text", { skip: process.platform !== "darwin" && "Only macOS's shell uses this input." }, async () => {
  const text = "#!/bin/sh\nprintf 'GENERATED_RAN:%s:%s' \"$1\" \"${moguri_source-unset}\"\n";
  const run = async (sent: string) => {
    const child = spawn("/bin/sh", ["-c", macShellInput(Buffer.byteLength(text)), "generated.sh", "one"], { stdio: ["ignore", "pipe", "pipe", "pipe"], env: { LC_ALL: "C" } });
    const closed = once(child, "close"), output = child.stdout!.setEncoding("utf8").toArray(), errors = child.stderr!.setEncoding("utf8").toArray();
    await sleep(200); (child.stdio[3] as Writable).end(sent);
    return { exitCode: (await closed)[0], output: (await output).join(""), errors: (await errors).join("") };
  };
  assert.deepEqual(await run(text), { exitCode: 0, output: "GENERATED_RAN:one:unset", errors: "" });
  const cut = await run(text.slice(0, -2));
  assert.equal(cut.exitCode, 1); assert.equal(cut.output, ""); assert.match(cut.errors, /did not arrive completely/);
});

test("cancellation stops a busy untrusted script outside the sentinel event loop and remains partial", { timeout: ciTime(10_000) }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reviewed-stop-"))), abort = new AbortController();
  let group = 0;
  try {
    const text = "import {writeFileSync} from 'node:fs'; writeFileSync('generated-started.txt','Generated started'); while(true){}";
    const execution: ScriptExecution = { reviewId: "generated-busy-review", path: "generated.mjs", rootDigest: bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root)))),
      interpreter: "node-module", args: [], text, digest: bytesDigest(Buffer.from(text)) };
    const pending = executeReviewedScript(root, execution, abort.signal, (pid) => { group = pid; });
    await waitFor(() => existsSync(join(root, "generated-started.txt")));
    abort.abort();
    const result = await pending;
    assert.equal(result.outcome, "partial"); assert.equal(result.isError, true);
    assert.ok(group > 1); assert.equal(groupExists(group), false);
  } finally { abort.abort(); if (group > 1 && groupExists(group)) await stopGroup(group); await rm(root, { recursive: true, force: true }); }
});

test("actual parent SIGKILL closes the private control pipe and stops the generated busy script group without replay", { timeout: ciTime(12_000) }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-script-parent-loss-")));
  let group = 0, parent: ReturnType<typeof spawn> | undefined;
  try {
    const text = "import {writeFileSync} from 'node:fs'; writeFileSync('generated-started.txt','Generated started'); while(true){}";
    const execution: ScriptExecution = { reviewId: "generated-parent-review", path: "generated.mjs", rootDigest: bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root)))),
      interpreter: "node-module", args: [], text, digest: bytesDigest(Buffer.from(text)) };
    const descriptor = join(root, "generated-execution.json"); await writeFile(descriptor, JSON.stringify(execution));
    parent = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/script-execution-parent.ts", import.meta.url)), root, descriptor],
      { stdio: ["ignore", "pipe", "pipe"] });
    let output = "", stderr = "";
    parent.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); const match = output.match(/"generatedGroup":([0-9]+)/); if (match) group = Number(match[1]); });
    parent.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    await waitFor(() => {
      if (parent!.exitCode !== null || parent!.signalCode !== null) throw new Error(`Generated script parent exited before dispatch: ${stderr}`);
      return group > 1;
    });

    await waitFor(() => existsSync(join(root, "generated-started.txt")));
    const ended = new Promise((resolve) => parent!.once("exit", resolve));
    parent.kill("SIGKILL"); await ended;
    await waitFor(() => !groupExists(group), 5000);
    assert.equal(stderr, "");
  } finally { if (parent?.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL"); if (group > 1 && groupExists(group)) await stopGroup(group); await rm(root, { recursive: true, force: true }); }
});

test("cancellation drains the actual reviewed shell pipeline and its original owned group without treating it as success", { timeout: ciTime(10_000) }, async () => {
  for (const interpreter of ["sh", "bash"] as const) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "moguri-generated-reviewed-shell-stop-"))), abort = new AbortController();
    let group = 0;
    try {
      const text = "printf GENERATED_STARTED > generated-started.txt\nwhile :; do :; done";
      const execution: ScriptExecution = { reviewId: "generated-shell-stop", path: "generated.sh", rootDigest: bytesDigest(Buffer.from(JSON.stringify(await sourceRoot(root)))),
        interpreter, args: [], text, digest: bytesDigest(Buffer.from(text)) };
      const pending = executeReviewedScript(root, execution, abort.signal, (pid) => { group = pid; });
      await waitFor(() => existsSync(join(root, "generated-started.txt")));
      abort.abort();
      const result = await pending;
      assert.equal(result.outcome, "partial"); assert.equal(result.isError, true);
      assert.ok(group > 1); assert.equal(groupExists(group), false);
      await assert.rejects(() => readFile(join(root, execution.path)), { code: "ENOENT" });
    } finally { abort.abort(); if (group > 1 && groupExists(group)) await stopGroup(group); await rm(root, { recursive: true, force: true }); }
  }
});
