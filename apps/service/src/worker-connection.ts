import { EventEmitter } from "node:events";
import { fork } from "node:child_process";
import { hostSessionVariables } from "../../../packages/client/src/host-environment.ts";
import { ownChild, signalTree } from "./process-tree.ts";
import type { ParentMessage } from "./worker-protocol.ts";
import { sourceLoader } from "./source-loader.ts";

export interface WorkerFrame { executionId: string; sequence: number; digest: string; env?: "Sandbox" }
export type WorkerConnectionEvents = {
  message: [unknown, WorkerFrame?]; error: [Error]; exit: [number | null, NodeJS.Signals | null]; stderr: [string];
};
export interface WorkerConnection {
  readonly events: EventEmitter<WorkerConnectionEvents>;
  readonly connected: boolean;
  readonly roleReleased?: boolean;
  send(message: ParentMessage, callback?: (error: Error | null) => void): void;
  kill(signal: NodeJS.Signals): void;
  acknowledge?(sequence: number): void;
}
export function localWorker(path: string, turnId: string): WorkerConnection {
  const child = ownChild(fork(path, [], {
    execPath: process.execPath, execArgv: sourceLoader(path),
    stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
    env: { ...hostSessionVariables(), PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}), MOGURI_TURN_ID: turnId },
  }));
  const events = new EventEmitter<WorkerConnectionEvents>();
  child.on("message", (value: unknown) => events.emit("message", value));
  child.on("error", (error) => events.emit("error", error));
  child.on("exit", (code, signal) => events.emit("exit", code, signal));
  child.stderr?.on("data", (data: Buffer) => events.emit("stderr", data.toString()));
  return {
    events, get connected() { return child.connected; },
    send(message, callback) { child.send(message, (error) => callback?.(error ?? null)); },
    kill(signal) {
      child.kill(signal);
      // Windows ends a process without telling it, so the worker cannot stop its own programs first.
      if (process.platform === "win32" && child.pid) signalTree(child.pid, signal);
    },
  };
}
