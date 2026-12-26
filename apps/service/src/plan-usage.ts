import { ACP_AGENT_SPECS, ACP_HARNESSES, DEFAULT_ACCOUNT_ID, type AcpHarness, type AgentHarness, type ModelProvider, type PlanSubscription, type PlanSubscriptionId, type PlanWindow } from "../../../packages/protocol/src/index.ts";
import type { AcpAgentProvider } from "./acp-agent.ts";
import type { ClaudeAgentProvider } from "./claude-agent.ts";
import type { CodexAgentProvider, CodexAgentReadiness } from "./codex-agent.ts";
import type { PlanReport } from "./harness-limits.ts";

/** An explicit refresh within this time of the last one keeps the values it already has. */
export const PLAN_REFRESH_INTERVAL_MS = 60_000;
/** D128: how often accounts other than the active one are read without being asked. Never a model call. */
export const PLAN_ACCOUNT_REFRESH_MS = 30 * 60_000;
interface Observed { plan: string | null; windows: Map<string, PlanWindow>; report?: { text: string; observedAt: string }; error: string | null; checkedAt: string | null; readBy: "turn" | "refresh" | null }
/** D128: the profile's accounts of a harness. Without it every harness has its default account only. */
export interface PlanUsageAccounts {
  active(harness: AgentHarness): string;
  list(harness: AgentHarness): { id: string; label: string; plan: string | null }[];
  /** True when an account that is not the active one is signed in with a subscription. */
  subscription(harness: AgentHarness, accountId: string): boolean;
  codexUsage(accountId: string, signal: AbortSignal): Promise<PlanReport>;
}
export interface PlanUsageHost {
  providers: () => readonly ModelProvider[];
  claude: ClaudeAgentProvider; codex: CodexAgentProvider; acp: Record<AcpHarness, AcpAgentProvider>;
  accounts?: PlanUsageAccounts;
  now: () => number; changed: () => void;
}
const sources = {
  claude: "Claude Code reports its limits while Claude Agent works in Moguri, with a percentage only when it sends one.",
  claudeOther: "Claude Code reports its limits only while Claude Agent works on this account in Moguri.",
  codex: "Read from your Codex CLI (account/rateLimits/read).",
  antigravity: "Your Antigravity CLI's own /usage report. It has no structured values, so Moguri shows the text and doesn't estimate a percentage.",
  gemini: "Gemini CLI doesn't report plan limits to other apps.",
  copilot: "GitHub Copilot doesn't report its allowance through the sign-in Moguri uses. See github.com/settings/copilot.",
  chatgpt: "Sign in with ChatGPT doesn't report limits to Moguri. Codex Agent shows them for the account your Codex CLI uses.",
} as const;
const key = (id: PlanSubscriptionId, accountId: string) => `${id}/${accountId}`;

/** D104. What each signed-in subscription reported about its own limits. Memory only: nothing is stored, estimated or read from another tool's credentials. */
export class PlanUsage {
  private readonly observed = new Map<string, Observed>();
  private refreshing?: Promise<void>;
  private reading?: Promise<void>;
  private refreshedAt = -Infinity;
  private othersReadAt = -Infinity;
  private timer?: NodeJS.Timeout;
  private codexReadiness: CodexAgentReadiness | null = null;
  private readonly abort = new AbortController();
  constructor(private readonly host: PlanUsageHost) {}
  private active(id: AgentHarness): string { return this.host.accounts?.active(id) ?? DEFAULT_ACCOUNT_ID; }
  private entry(id: PlanSubscriptionId, accountId: string): Observed {
    let value = this.observed.get(key(id, accountId));
    if (!value) this.observed.set(key(id, accountId), value = { plan: null, windows: new Map(), error: null, checkedAt: null, readBy: null });
    return value;
  }
  /**
   * Windows a harness reported for one of its accounts (the active one unless named). A full read replaces what was known; a report
   * during a turn updates only the windows it names.
   */
  record(id: AgentHarness, report: PlanReport, full = false, accountId = this.active(id)): void {
    const entry = this.entry(id, accountId), observedAt = new Date(this.host.now()).toISOString();
    if (full) { entry.windows.clear(); entry.error = null; }
    if (report.plan) entry.plan = report.plan;
    for (const { resetsAt, ...window } of report.windows) {
      // A sparse update leaves out what did not change. A reset time that has passed belongs to the previous window.
      const before = entry.windows.get(window.id), known = before?.resetsAt && Date.parse(before.resetsAt) > this.host.now() ? before.resetsAt : null;
      entry.windows.set(window.id, { ...window, model: before?.model ?? window.model, minutes: window.minutes ?? before?.minutes ?? null,
        resetsAt: resetsAt === null ? known : new Date(resetsAt).toISOString(), observedAt });
    }
    entry.checkedAt = observedAt; entry.readBy = full ? "refresh" : "turn";
    this.host.changed();
  }
  /** The plan name an account's harness reported with its limits. */
  plan(id: AgentHarness, accountId: string): string | null { return this.observed.get(key(id, accountId))?.plan ?? null; }
  /** Reads Codex once when it becomes ready, so its limits show without a click. Call it whenever provider state changes. */
  providerChanged(): void {
    const { readiness } = this.host.codex;
    if (!readiness || readiness === this.codexReadiness) return;
    this.codexReadiness = readiness;
    // Another sign-in may be a different plan, so the active account's limits start unknown.
    this.observed.delete(key("codex-agent", this.active("codex-agent")));
    if (readiness.authMethod === "chatgpt") this.reading = this.readCodex();
  }
  private async readCodex(accountId = this.active("codex-agent")): Promise<void> {
    const readiness = this.host.codex.readiness, active = accountId === this.active("codex-agent");
    try {
      const report = await (active ? this.host.codex.planUsage(this.abort.signal) : this.host.accounts!.codexUsage(accountId, this.abort.signal));
      if (!this.abort.signal.aborted && (!active || this.host.codex.readiness === readiness)) this.record("codex-agent", report, true, accountId);
    } catch (error) { this.failed("codex-agent", accountId, "Codex limits", error); }
  }
  private async readAntigravity(): Promise<void> {
    const provider = this.host.acp["antigravity-agent"], readiness = provider.readiness;
    try {
      const text = await provider.planReport(this.abort.signal);
      if (this.abort.signal.aborted || provider.readiness !== readiness) return;
      const entry = this.entry("antigravity-agent", DEFAULT_ACCOUNT_ID), observedAt = new Date(this.host.now()).toISOString();
      entry.report = { text, observedAt }; entry.error = null; entry.checkedAt = observedAt; entry.readBy = "refresh";
      this.host.changed();
    } catch (error) { this.failed("antigravity-agent", DEFAULT_ACCOUNT_ID, "Antigravity usage", error); }
  }
  private failed(id: PlanSubscriptionId, accountId: string, label: string, error: unknown): void {
    if (this.abort.signal.aborted) return;
    const message = error instanceof Error ? error.message : "The read failed.";
    console.error(`${label} could not be read: ${message}`);
    this.entry(id, accountId).error = message.slice(0, 500);
    this.host.changed();
  }
  /** Codex accounts other than the active one that can answer without a model call. */
  private otherCodexAccounts(): string[] {
    const accounts = this.host.accounts;
    if (!accounts || !this.host.providers().some((provider) => provider.id === "codex-agent" && provider.enabled)) return [];
    return accounts.list("codex-agent").map((account) => account.id).filter((id) => id !== accounts.active("codex-agent") && accounts.subscription("codex-agent", id));
  }
  private readOthers(): Promise<void[]> {
    this.othersReadAt = this.host.now();
    return Promise.all(this.otherCodexAccounts().map((id) => this.readCodex(id)));
  }
  /** One read of every agent and account that can answer without a model call. Concurrent and repeated requests share it. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (this.host.now() - this.refreshedAt < PLAN_REFRESH_INTERVAL_MS) return Promise.resolve();
    this.refreshedAt = this.host.now();
    const readable = new Set(this.snapshot().filter((value) => value.refreshable).map((value) => value.id));
    return this.refreshing = Promise.all([readable.has("codex-agent") && this.readCodex(), readable.has("antigravity-agent") && this.readAntigravity(), this.readOthers()])
      .then(() => undefined).finally(() => { this.refreshing = undefined; });
  }
  /** D128: reads the accounts that are not active on a bounded schedule, so their usage is not older than half an hour. */
  schedule(intervalMs = PLAN_ACCOUNT_REFRESH_MS): void {
    if (this.timer || this.abort.signal.aborted) return;
    this.timer = setInterval(() => {
      if (this.refreshing || this.host.now() - this.othersReadAt < intervalMs || !this.otherCodexAccounts().length) return;
      this.refreshing = this.readOthers().then(() => undefined).finally(() => { this.refreshing = undefined; });
    }, Math.min(intervalMs, 60_000));
    this.timer.unref();
  }
  private subscription(id: PlanSubscriptionId, name: string, source: string, refreshable: boolean, plan: string | null, account?: { id: string; label: string }): PlanSubscription {
    const entry = this.observed.get(key(id, account?.id ?? DEFAULT_ACCOUNT_ID));
    return { id, name, plan: entry?.plan ?? plan, source, windows: [...entry?.windows.values() ?? []], ...(entry?.report ? { report: entry.report } : {}),
      refreshable, error: entry?.error ?? null,
      ...(account ? { accountId: account.id, accountLabel: account.label, checkedAt: entry?.checkedAt ?? null, readBy: entry?.readBy ?? null } : {}) };
  }
  private account(id: AgentHarness, accountId = this.active(id)): { id: string; label: string; plan: string | null } {
    return this.host.accounts?.list(id).find((account) => account.id === accountId) ?? { id: accountId, label: "Default", plan: null };
  }
  /** Signed-in subscriptions only, each as its active account. An API key or cloud account has no plan limit and is left out. */
  snapshot(): PlanSubscription[] {
    const connected = new Set(this.host.providers().filter((provider) => provider.enabled && provider.status === "connected").map((provider) => provider.id));
    const { claude, codex } = this.host, result: PlanSubscription[] = [];
    const add = (id: PlanSubscriptionId, name: string, source: string, refreshable = false, plan: string | null = null) => {
      result.push(this.subscription(id, name, source, refreshable, plan, id === "chatgpt" ? undefined : id === "github-copilot" ? { id: DEFAULT_ACCOUNT_ID, label: "Default" } : this.account(id)));
    };
    // A reported limit proves a subscription even when the sign-in status does not name one.
    if (connected.has("claude-agent") && claude.readiness && (["claude.ai", "oauth_token"].includes(claude.readiness.authMethod) || this.observed.get(key("claude-agent", this.active("claude-agent")))?.windows.size)) add("claude-agent", "Claude", sources.claude, false, claude.readiness.plan);
    if (connected.has("codex-agent") && codex.readiness?.authMethod === "chatgpt") add("codex-agent", "Codex", sources.codex, true);
    for (const id of ACP_HARNESSES) if (connected.has(id)) add(id, ACP_AGENT_SPECS[id].name.replace(/ Agent$/, ""), id === "antigravity-agent" ? sources.antigravity : sources.gemini, id === "antigravity-agent");
    if (connected.has("github-copilot")) add("github-copilot", "GitHub Copilot", sources.copilot);
    if (connected.has("chatgpt")) add("chatgpt", "ChatGPT", sources.chatgpt);
    return result;
  }
  /**
   * D128: `snapshot()` plus every other signed-in account of Claude and Codex, each with its own values, source and freshness.
   * An account that reported nothing yet is listed without values rather than with another account's.
   */
  accountSnapshot(): PlanSubscription[] {
    const result = this.snapshot(), accounts = this.host.accounts;
    if (!accounts) return result;
    const enabled = new Set(this.host.providers().filter((provider) => provider.enabled).map((provider) => provider.id));
    for (const [id, name] of [["claude-agent", "Claude"], ["codex-agent", "Codex"]] as const) {
      if (!enabled.has(id)) continue;
      for (const account of accounts.list(id)) {
        if (account.id === accounts.active(id) || !accounts.subscription(id, account.id) && !this.observed.get(key(id, account.id))?.windows.size) continue;
        result.push(this.subscription(id, name, id === "claude-agent" ? sources.claudeOther : sources.codex, id === "codex-agent", account.plan, account));
      }
    }
    return result;
  }
  async close(): Promise<void> { this.abort.abort(); clearInterval(this.timer); await Promise.all([this.refreshing, this.reading]); }
}
