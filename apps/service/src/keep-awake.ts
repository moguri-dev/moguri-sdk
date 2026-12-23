import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { requestSystemAwake } from "../../../packages/client/src/windows-native.ts";
import type { PowerStatus, Snapshot } from "../../../packages/protocol/src/index.ts";

export interface PowerLease { stop(): Promise<void> }
export interface PowerDriver { start(exited: (diagnostic: string) => void): Promise<PowerLease> }
type PowerLauncher = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

const NOT_AWAKE = "Nothing is keeping this computer awake.";
const findInhibit = (): string | null => {
  for (const path of ["/usr/bin/systemd-inhibit", "/bin/systemd-inhibit"]) {
    try { accessSync(path, constants.X_OK); return path; } catch { /* Try the next standard location. */ }
  }
  return null;
};
/** Prints "held" once logind granted the lock, then holds it for as long as the owning service lives. */
const HOLD_WHILE_ALIVE = 'echo held; while kill -0 "$1" 2>/dev/null; do sleep 5; done';

export class NativePowerDriver implements PowerDriver {
  constructor(private readonly platform: NodeJS.Platform = process.platform, private readonly launch: PowerLauncher = spawn,
    private readonly inhibitPath: () => string | null = findInhibit) {}
  start(exited: (diagnostic: string) => void): Promise<PowerLease> {
    switch (this.platform) {
      case "darwin": return this.hold("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } }, false, exited);
      case "linux": {
        // D08. A logind idle lock, the counterpart of `caffeinate -i`. It is granted to any user, including one with no local session.
        const inhibit = this.inhibitPath();
        if (!inhibit) return Promise.reject(new Error(`Keeping this computer awake needs systemd-inhibit (systemd-logind), which was not found. ${NOT_AWAKE}`));
        return this.hold(inhibit, ["--what=idle", "--who=Moguri", "--why=Agents are working", "--mode=block", "/bin/sh", "-c", HOLD_WHILE_ALIVE, "sh", String(process.pid)],
          { stdio: ["ignore", "pipe", "pipe"], env: { PATH: "/usr/bin:/bin" }, detached: true }, true, exited);
      }
      // D08. A power request held by this process itself, so Windows drops it if the service ends for any reason.
      case "win32": return Promise.resolve().then(() => { const release = requestSystemAwake("Moguri agents are working"); return { stop: () => Promise.resolve(release()) }; });
      default: return Promise.reject(new Error(`Keeping the computer awake is supported on macOS, Linux and Windows only, not on ${this.platform}. ${NOT_AWAKE}`));
    }
  }
  /** `acknowledged` helpers print "held" once they own the lock and run in their own process group, which is stopped as a whole. */
  private hold(command: string, args: string[], options: SpawnOptions, acknowledged: boolean, exited: (diagnostic: string) => void): Promise<PowerLease> {
    return new Promise((resolve, reject) => {
      const child = this.launch(command, args, options);
      let closed = false, stopping = false, held = false, refusal = "", stopTask: Promise<void> | undefined;
      const signal = (name: NodeJS.Signals) => {
        if (!acknowledged || !child.pid) { child.kill(name); return; }
        try { process.kill(-child.pid, name); }
        catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
      };
      child.once("error", reject);
      child.once("close", (code, exitSignal) => {
        closed = true;
        if (acknowledged && !held) { reject(new Error(`systemd-inhibit did not take the idle lock (${refusal.trim() || `status ${code}`}). ${NOT_AWAKE}`)); return; }
        if (!stopping) exited(`The owned idle-sleep helper exited with ${exitSignal ? `signal ${exitSignal}` : `status ${code}`}.`);
      });
      const stop = async () => {
        if (closed) return;
        stopping = true;
        await new Promise<void>((done, failed) => {
          let hard: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
          const clear = () => { clearTimeout(hard); clearTimeout(deadline); child.removeListener("close", close); child.removeListener("error", error); };
          const close = () => { clear(); done(); };
          const error = (value: Error) => { clear(); failed(value); };
          child.once("close", close); child.once("error", error);
          signal("SIGTERM");
          hard = setTimeout(() => { if (!closed) signal("SIGKILL"); }, 1000);
          deadline = setTimeout(() => { clear(); failed(new Error("The original idle-sleep helper did not acknowledge shutdown. Its exact handle was retained for inspection/retry.")); }, 3000);
        });
      };
      const lease = (): PowerLease => ({ stop: () => stopTask ??= stop().catch((error: unknown) => { stopTask = undefined; throw error; }) });
      if (!acknowledged) { child.once("spawn", () => resolve(lease())); return; }
      child.stderr?.on("data", (chunk: Buffer) => { refusal = (refusal + chunk.toString("utf8")).slice(-500); });
      child.stdout?.on("data", (chunk: Buffer) => { if (!held && chunk.toString("utf8").includes("held")) { held = true; resolve(lease()); } });
    });
  }
}

export class KeepAwake {
  private lease?: PowerLease;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private wanted = false;
  private closed = false;
  private generation = 0;
  private failure: string | null = null;
  private preference = "";
  private owner: symbol | undefined;
  private latestFinish = 0;
  private workingBefore = false;
  private current: PowerStatus = { enabled: false, status: "idle", until: null, diagnostic: null };
  constructor(private readonly snapshot: () => Snapshot, private readonly driver: PowerDriver = new NativePowerDriver(), private readonly now = Date.now) {}
  status(): PowerStatus { return { ...this.current }; }
  private fail(error: unknown): void {
    this.failure = error instanceof Error ? error.message : "Idle-sleep prevention failed. Inspect the original helper before retrying.";
    console.error("Moguri idle-sleep prevention:", this.failure);
  }
  update(): void {
    const snapshot = this.snapshot(), policy = snapshot.settings.values.lifecycle ?? { keepAwake: false, tailMinutes: 5 };
    const preference = JSON.stringify(policy);
    if (preference !== this.preference) { this.preference = preference; if (!this.lease && !this.stopping) this.failure = null; }
    if (!policy.keepAwake && !this.lease && !this.starting && !this.stopping) {
      this.wanted = false;
      this.workingBefore = false;
      this.current = { enabled: false, status: this.failure ? "failed" : "idle", until: null, diagnostic: this.failure };
      return;
    }
    const working = snapshot.sessions.some((session) => Boolean(session.turnId)) ||
      snapshot.jobs.some((job) => Boolean(job.sessionId) && ["running", "waiting_input"].includes(job.status));
    const finished = snapshot.sessions.reduce((latest, session) => {
      const time = Date.parse(session.finishedAt ?? "");
      return Number.isFinite(time) ? Math.max(latest, time) : latest;
    }, 0);
    this.latestFinish = Math.max(this.latestFinish, finished, this.workingBefore && !working ? this.now() : 0);
    this.workingBefore = working;
    const until = this.latestFinish + policy.tailMinutes * 60_000;
    const wanted = !this.closed && policy.keepAwake && (working || until > this.now());
    if (wanted !== this.wanted) { this.wanted = wanted; this.generation++; }
    this.current = { enabled: policy.keepAwake, status: this.failure ? "failed" : this.stopping ? "stopping" :
      !wanted ? "idle" : !this.lease ? "starting" : working ? "working" : "tail",
      until: wanted && !working ? new Date(until).toISOString() : null, diagnostic: this.failure };
    if (!wanted && this.lease && !this.stopping && !this.failure) {
      const lease = this.lease;
      this.stopping = lease.stop().then(() => { if (this.lease === lease) this.lease = undefined; })
        .catch((error: unknown) => this.fail(error)).finally(() => { this.stopping = undefined; this.update(); });
    } else if (wanted && !this.lease && !this.starting && !this.stopping && !this.failure) {
      const generation = this.generation, owner = Symbol("owned idle-sleep helper");
      this.owner = owner;
      this.starting = Promise.resolve().then(() => {
        if (!this.wanted || this.closed || generation !== this.generation) return null;
        return this.driver.start((diagnostic) => {
        if (this.owner !== owner) return;
        this.owner = undefined; this.lease = undefined;
        if (this.wanted && !this.closed) this.fail(new Error(diagnostic));
        this.update();
        });
      }).then(async (lease) => {
        if (!lease) return;
        if (this.owner !== owner) { await lease.stop(); return; }
        this.lease = lease;
        if (!this.wanted || this.closed || generation !== this.generation) {
          await lease.stop(); if (this.lease === lease) this.lease = undefined;
        }
      }).catch((error: unknown) => this.fail(error)).finally(() => { this.starting = undefined; this.update(); });
    }
  }
  async retry(): Promise<void> {
    if (this.starting || this.stopping) throw new Error("Wait for the current owned idle-sleep transition.");
    if (this.lease) { await this.lease.stop(); this.lease = undefined; }
    this.failure = null; this.generation++; this.update(); await this.starting;
    if (this.failure) throw new Error(this.failure);
  }
  async close(): Promise<void> {
    this.closed = true; this.wanted = false; this.generation++;
    await this.starting; await this.stopping;
    if (this.lease) { await this.lease.stop(); this.lease = undefined; }
    this.update();
  }
}
