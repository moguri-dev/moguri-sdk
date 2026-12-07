import { spawn } from "node:child_process";
import { MoguriError } from "../../../packages/protocol/src/index.ts";
import { terminalShell } from "./terminal-shell.ts";

export const CLEANUP_TIMEOUT_MS = 5 * 60_000;
const TAIL_BYTES = 2000;

/** Runs the project's user-configured cleanup script in the session's own root before the session is removed. Rejects with the output tail on failure. */
export async function runProjectCleanup(script: { name: string; command: string }, root: string, timeoutMs = CLEANUP_TIMEOUT_MS, shell = terminalShell()): Promise<void> {
  let tail = "";
  const keep = (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-TAIL_BYTES); };
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    const child = spawn(shell, ["-lc", script.command], { cwd: root, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGTERM" });
    child.stdout.on("data", keep); child.stderr.on("data", keep);
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (outcome.code === 0) return;
  const reason = outcome.error ? outcome.error.message : outcome.signal ? `stopped by ${outcome.signal} after ${Math.round(timeoutMs / 1000)}s or less` : `exit ${outcome.code}`;
  throw new MoguriError("cleanup_failed", `The project's cleanup script "${script.name}" failed (${reason}), so the session was kept. Fix the script, or remove the session with skipCleanup.${tail.trim() ? `\n${tail.trim()}` : ""}`, 409);
}
