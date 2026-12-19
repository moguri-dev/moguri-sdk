import { ACP_AGENT_SPECS, ACP_HARNESSES, type AcpHarness, type AgentHarness, type ModelProvider, type PlanSubscription, type PlanSubscriptionId, type PlanWindow } from "../../../packages/protocol/src/index.ts";
import type { AcpAgentProvider } from "./acp-agent.ts";
import type { ClaudeAgentProvider } from "./claude-agent.ts";
import type { CodexAgentProvider, CodexAgentReadiness } from "./codex-agent.ts";
import type { PlanReport } from "./harness-limits.ts";

/** An explicit refresh within this time of the last one keeps the values it already has. */
export const PLAN_REFRESH_INTERVAL_MS = 60_000;
interface Observed { plan: string | null; windows: Map<string, PlanWindow>; report?: { text: string; observedAt: string }; error: string | null }
export interface PlanUsageHost {
  providers: () => readonly ModelProvider[];
  claude: ClaudeAgentProvider; codex: CodexAgentProvider; acp: Record<AcpHarness, AcpAgentProvider>;
  now: () => number; changed: () => void;
}
const sources = {
  claude: "Claude Code reports its limits while Claude Agent works in Moguri, with a percentage only when it sends one.",
  codex: "Read from your Codex CLI (account/rateLimits/read).",
  antigravity: "Your Antigravity CLI's own /usage report. It has no structured values, so Moguri shows the text and doesn't estimate a percentage.",
  gemini: "Gemini CLI doesn't report plan limits to other apps.",
  copilot: "GitHub Copilot doesn't report its allowance through the sign-in Moguri uses. See github.com/settings/copilot.",
  chatgpt: "Sign in with ChatGPT doesn't report limits to Moguri. Codex Agent shows them for the account your Codex CLI uses.",
} as const;

/** D104. What each signed-in subscription reported about its own limits. Memory only: nothing is stored, estimated or read from another tool's credentials. */
export class PlanUsage {
  private readonly observed = new Map<PlanSubscriptionId, Observed>();
  private refreshing?: Promise<void>;
  private reading?: Promise<void>;
  private refreshedAt = -Infinity;
  private codexReadiness: CodexAgentReadiness | null = null;
  private readonly abort = new AbortController();
  constructor(private readonly host: PlanUsageHost) {}
  private entry(id: PlanSubscriptionId): Observed {
    let value = this.observed.get(id);
    if (!value) this.observed.set(id, value = { plan: null, windows: new Map(), error: null });
    return value;
  }
  /** Windows a harness reported. A full read replaces what was known; a report during a turn updates only the windows it names. */
  record(id: AgentHarness, report: PlanReport, full = false): void {
    const entry = this.entry(id), observedAt = new Date(this.host.now()).toISOString();
    if (full) { entry.windows.clear(); entry.error = null; }
    if (report.plan) entry.plan = report.plan;
    for (const { resetsAt, ...window } of report.windows) {
      // A sparse update leaves out what did not change. A reset time that has passed belongs to the previous window.
      const before = entry.windows.get(window.id), known = before?.resetsAt && Date.parse(before.resetsAt) > this.host.now() ? before.resetsAt : null;
      entry.windows.set(window.id, { ...window, model: before?.model ?? window.model, minutes: window.minutes ?? before?.minutes ?? null,
        resetsAt: resetsAt === null ? known : new Date(resetsAt).toISOString(), observedAt });
    }
    this.host.changed();
  }
  /** Reads Codex once when it becomes ready, so its limits show without a click. Call it whenever provider state changes. */
  providerChanged(): void {
    const { readiness } = this.host.codex;
    if (!readiness || readiness === this.codexReadiness) return;
    this.codexReadiness = readiness;
    // Another sign-in may be a different plan, so its limits start unknown.
    this.observed.delete("codex-agent");
    if (readiness.authMethod === "chatgpt") this.reading = this.readCodex();
  }
  private async readCodex(): Promise<void> {
    const readiness = this.host.codex.readiness;
    try {
      const report = await this.host.codex.planUsage(this.abort.signal);
      if (!this.abort.signal.aborted && this.host.codex.readiness === readiness) this.record("codex-agent", report, true);
    } catch (error) { this.failed("codex-agent", "Codex limits", error); }
  }
  private async readAntigravity(): Promise<void> {
    const provider = this.host.acp["antigravity-agent"], readiness = provider.readiness;
    try {
      const text = await provider.planReport(this.abort.signal);
      if (this.abort.signal.aborted || provider.readiness !== readiness) return;
      const entry = this.entry("antigravity-agent");
      entry.report = { text, observedAt: new Date(this.host.now()).toISOString() }; entry.error = null;
      this.host.changed();
    } catch (error) { this.failed("antigravity-agent", "Antigravity usage", error); }
  }
  private failed(id: PlanSubscriptionId, label: string, error: unknown): void {
    if (this.abort.signal.aborted) return;
    const message = error instanceof Error ? error.message : "The read failed.";
    console.error(`${label} could not be read: ${message}`);
    this.entry(id).error = message.slice(0, 500);
    this.host.changed();
  }
  /** One read of every agent that can answer without a model call. Concurrent and repeated requests share it. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (this.host.now() - this.refreshedAt < PLAN_REFRESH_INTERVAL_MS) return Promise.resolve();
    this.refreshedAt = this.host.now();
    const readable = new Set(this.snapshot().filter((value) => value.refreshable).map((value) => value.id));
    return this.refreshing = Promise.all([readable.has("codex-agent") && this.readCodex(), readable.has("antigravity-agent") && this.readAntigravity()])
      .then(() => undefined).finally(() => { this.refreshing = undefined; });
  }
  /** Signed-in subscriptions only. An API key or cloud account has no plan limit and is left out. */
  snapshot(): PlanSubscription[] {
    const connected = new Set(this.host.providers().filter((provider) => provider.enabled && provider.status === "connected").map((provider) => provider.id));
    const { claude, codex } = this.host, result: PlanSubscription[] = [];
    const add = (id: PlanSubscriptionId, name: string, source: string, refreshable = false, plan: string | null = null) => {
      const entry = this.observed.get(id);
      result.push({ id, name, plan: entry?.plan ?? plan, source, windows: [...entry?.windows.values() ?? []], ...(entry?.report ? { report: entry.report } : {}),
        refreshable, error: entry?.error ?? null });
    };
    // A reported limit proves a subscription even when the sign-in status does not name one.
    if (connected.has("claude-agent") && claude.readiness && (["claude.ai", "oauth_token"].includes(claude.readiness.authMethod) || this.observed.get("claude-agent")?.windows.size)) add("claude-agent", "Claude", sources.claude, false, claude.readiness.plan);
    if (connected.has("codex-agent") && codex.readiness?.authMethod === "chatgpt") add("codex-agent", "Codex", sources.codex, true);
    for (const id of ACP_HARNESSES) if (connected.has(id)) add(id, ACP_AGENT_SPECS[id].name.replace(/ Agent$/, ""), id === "antigravity-agent" ? sources.antigravity : sources.gemini, id === "antigravity-agent");
    if (connected.has("github-copilot")) add("github-copilot", "GitHub Copilot", sources.copilot);
    if (connected.has("chatgpt")) add("chatgpt", "ChatGPT", sources.chatgpt);
    return result;
  }
  async close(): Promise<void> { this.abort.abort(); await Promise.all([this.refreshing, this.reading]); }
}
