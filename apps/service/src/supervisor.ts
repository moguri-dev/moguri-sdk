import { spawn } from "node:child_process";
import * as pty from "node-pty";
import { setTimeout as sleep } from "node:timers/promises";
import { MAX_TEXT } from "../../../packages/protocol/src/core.ts";
import { stripVTControlCharacters } from "node:util";
import { performance } from "node:perf_hooks";
import { textFilePage } from "./files.ts";
import { randomUUID } from "node:crypto";
import { COMMAND_MARK, hasSurvivors, OWNED_SPAWN, ownChild, stopGroup, stopMarked } from "./process-tree.ts";
import { bashFromInput, gitBashEnvironment, requireGitBash } from "./windows-programs.ts";

export function commandTail(text: string, maximum = MAX_TEXT): string {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - maximum);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

interface CommandShell { pid: number; onData(listener: (text: string) => void): void; exited: Promise<{ exitCode: number; signal?: number }>; drained(): Promise<void> }
function posixShell(root: string, command: string, environment: Record<string, string>): CommandShell {
  const terminal = pty.spawn("/bin/sh", ["-c", command], { cwd: root, cols: 120, rows: 30,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? root, TERM: "dumb", LANG: "en_US.UTF-8", NO_COLOR: "1", ...environment } });
  return { pid: terminal.pid, onData: (listener) => { terminal.onData(listener); }, exited: new Promise((resolve) => terminal.onExit(resolve)), drained: () => Promise.resolve() };
}
/** Git Bash over pipes. A pseudoconsole would redraw the output as screen updates, so on Windows a command has no terminal. */
async function gitBashShell(root: string, command: string, environment: Record<string, string>): Promise<CommandShell> {
  const bash = requireGitBash(), launch = bashFromInput(bash, `exec 2>&1; ${command}`);
  const child = ownChild(spawn(launch.command, launch.args, { cwd: root, ...OWNED_SPAWN, stdio: ["pipe", "pipe", "pipe"],
    env: { HOME: process.env.HOME ?? root, TERM: "dumb", LANG: "en_US.UTF-8", NO_COLOR: "1", ...environment,
      ...gitBashEnvironment(bash, { ...process.env, ...(environment.PATH ? { PATH: environment.PATH } : {}) }) } }));
  const exited = new Promise<{ exitCode: number }>((resolve) => child.once("exit", (code) => resolve({ exitCode: code ?? 1 }))), closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.stdin.on("error", (error: NodeJS.ErrnoException) => { if (!["EPIPE", "EOF"].includes(error.code ?? "")) console.error("Command input failed:", error.code); });
  child.stdin.end(launch.input);
  return { pid: child.pid!, exited, drained: () => Promise.race([closed, sleep(1000, undefined, { ref: false })]),
    onData: (listener) => { for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", listener); } };
}
export async function runCommand(root: string, command: string, timeoutMs: number, signal: AbortSignal, output: (text: string) => void, started: (pid: number) => void, environment: Record<string, string> = {}) {
  signal.throwIfAborted();
  const beginning = performance.now();
  // Linux can find descendants that left the process group by the mark they inherit; macOS has no equivalent of /proc/<pid>/environ.
  const mark = process.platform === "linux" ? randomUUID() : undefined;
  const marked = { ...environment, ...(mark ? { [COMMAND_MARK]: mark } : {}) };
  const terminal = process.platform === "win32" ? await gitBashShell(root, command, marked) : posixShell(root, command, marked);
  started(terminal.pid);
  let text = "";
  let clipped = false;
  let outputBytes = 0;
  terminal.onData((chunk) => {
    chunk = stripVTControlCharacters(chunk);
    outputBytes += Buffer.byteLength(chunk);
    if (Buffer.byteLength(text + chunk) > MAX_TEXT) clipped = true;
    text = commandTail(text + chunk);
    for (let offset = 0; offset < Buffer.byteLength(chunk);) {
      const page = textFilePage(chunk, { offset, limit: 16384 });
      output(page.text); offset = page.nextOffset ?? Buffer.byteLength(chunk);
    }
  });
  let stopped: Promise<boolean> | undefined;
  let timedOut = false;
  const stop = () => { stopped ??= stopGroup(terminal.pid); };
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  try {
    if (signal.aborted) stop();
    const exit = await terminal.exited;
    const hadBackgroundSurvivors = !stopped && await hasSurvivors(terminal.pid);
    const groupClean = stopped ? await stopped : await stopGroup(terminal.pid);
    await terminal.drained();
    const cancelled = signal.aborted || timedOut;
    // A stopped or timed-out command must leave nothing running. A command that finished keeps the same rule as on macOS: its group.
    const detached = mark && cancelled ? await stopMarked(mark) : { stopped: 0, clean: true };
    const clean = groupClean && detached.clean;
    const observed = { exitCode: exit.exitCode, signal: exit.signal || null, elapsedMs: performance.now() - beginning, outputBytes,
      retainedBytes: Buffer.byteLength(text), outputComplete: !clipped, cleanup: clean ? "known-group-stopped" : "unconfirmed", statisticsBasis: "Observed wall time and normalized UTF-8 output; child CPU/RSS are unavailable." };
    const suffix = `${clipped ? "\n[Output truncated to 128 KiB.]" : ""}${timedOut ? "\n[Command deadline exceeded.]" : ""}`;
    if (!groupClean) return { ...observed, text: text + suffix + `\n[Process group ${terminal.pid} cleanup is unconfirmed.]`, isError: true, outcome: "partial" };
    if (!detached.clean) return { ...observed, text: text + suffix + `\n[Process group ${terminal.pid} stopped, but descendants that left it are still running. Cleanup is unconfirmed.]`, isError: true, outcome: "partial" };
    if (hadBackgroundSurvivors) return { ...observed, cleanupConfirmed: true as const, text: text + suffix + "\n[Background descendants survived their shell and were stopped. Background execution is unsupported.]", isError: true, outcome: "partial" };
    if (cancelled) return {
      text: text + suffix + `\n[Process group ${terminal.pid} stopped.${detached.stopped ? ` ${detached.stopped} descendant${detached.stopped === 1 ? "" : "s"} that left the group ${detached.stopped === 1 ? "was" : "were"} also stopped.` : ""} Detached/reparented descendants cannot be fully verified by this checkpoint's supervisor. Inspect processes before resuming.]`,
      ...observed, isError: true, outcome: "partial",
      cleanupConfirmed: true as const,
    };
    return {
      ...observed, text: text + suffix + `\n[exit=${exit.exitCode}${exit.signal ? ` signal=${exit.signal}` : ""}]`,
      isError: exit.exitCode !== 0 || Boolean(exit.signal),
      outcome: exit.exitCode === 0 && !exit.signal ? "completed" : "failed",
    };
  } finally { clearTimeout(timer); signal.removeEventListener("abort", stop); }
}
