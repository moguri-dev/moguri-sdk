import { spawn } from "node:child_process";
import { MoguriError } from "../../../packages/protocol/src/index.ts";
import { ownChild, signalTree } from "./process-tree.ts";
import { terminalEnvironment, terminalShell } from "./terminal-shell.ts";
import { bashFromInput, findGitBash } from "./windows-programs.ts";

export const CLEANUP_TIMEOUT_MS = 5 * 60_000;
const TAIL_BYTES = 2000;

/** Runs the project's user-configured cleanup script in the session's own root before the session is removed. Rejects with the output tail on failure. */
export async function runProjectCleanup(script: { name: string; command: string }, root: string, timeoutMs = CLEANUP_TIMEOUT_MS, shell = terminalShell()): Promise<void> {
  let tail = "";
  const keep = (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-TAIL_BYTES); };
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    const bash = findGitBash(), launch = bash?.bash === shell ? bashFromInput(bash, script.command, { login: true }) : null;
    const child = ownChild(spawn(shell, launch?.args ?? ["-lc", script.command], { cwd: root, stdio: ["pipe", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGTERM", windowsHide: true,
      ...(launch ? { env: terminalEnvironment(root, shell) } : {}) }));
    child.stdin.on("error", (error: NodeJS.ErrnoException) => { if (!["EPIPE", "EOF"].includes(error.code ?? "")) console.error("Cleanup script input failed:", error.code); });
    child.stdin.end(launch?.input);
    // Windows ends only the shell on a timeout, and what it started would keep its output open.
    child.once("exit", () => { if (process.platform === "win32" && child.pid) signalTree(child.pid, "SIGKILL"); });
    child.stdout.on("data", keep); child.stderr.on("data", keep);
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (outcome.code === 0) return;
  const reason = outcome.error ? outcome.error.message : outcome.signal ? `stopped by ${outcome.signal} after ${Math.round(timeoutMs / 1000)}s or less` : `exit ${outcome.code}`;
  throw new MoguriError("cleanup_failed", `The project's cleanup script "${script.name}" failed (${reason}), so the session was kept. Fix the script, or remove the session with skipCleanup.${tail.trim() ? `\n${tail.trim()}` : ""}`, 409);
}
