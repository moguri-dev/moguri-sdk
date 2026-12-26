import { randomUUID } from "node:crypto";
import { lstat, realpath, rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
  ACCOUNT_HARNESSES, DEFAULT_ACCOUNT_ID, HARNESS_ACCOUNT_SUPPORT, MAX_HARNESS_ACCOUNTS, MoguriError, activeHarnessAccount, emptyHarnessAccounts,
  harnessAccountLabelViolation, supportsSeveralAccounts,
  type AccountHarness, type AgentAuthMethod, type CommandResult, type EventInput, type HarnessAccount, type HarnessAccountChange, type HarnessAccountCommand,
  type HarnessAccountsState, type HarnessAccountsView, type HarnessSignInState, type ModelProvider, type MultiAccountHarness,
} from "../../../packages/protocol/src/index.ts";
import { isUserPrivate, makePrivateDirectory, removeTree } from "../../../packages/client/src/private-files.ts";
import { parseAuthPlan, parseAuthStatus, runClaudeProbe } from "./claude-agent.ts";
import { readCodexAccount, readCodexPlanUsage } from "./codex-agent.ts";
import type { PlanReport } from "./harness-limits.ts";
import type { WorkspaceFinish } from "./session-workspace.ts";

interface Installation { executable: string; environment: Record<string, string>; timeoutMs?: number }
export interface HarnessAccountsHost {
  profileId: string;
  /** The profile's own state folder. Another profile's controller is given another folder and reads only its own events. */
  stateDir: string;
  state(): HarnessAccountsState | undefined;
  /** The providers as the model catalogue lists them: the active account's own status. */
  providers(): readonly Pick<ModelProvider, "id" | "enabled" | "status" | "diagnostic">[];
  installation(harness: MultiAccountHarness): Promise<Installation | null>;
  /** The plan name the active account's harness reported, if any. */
  activePlan(harness: AccountHarness): string | null;
  /** True while a turn that started on this account is still running. */
  running(harness: AccountHarness, accountId: string): boolean;
  /** Probes the harness again after its active account changed. */
  selected(harness: AccountHarness): Promise<void>;
  switchSession(command: Extract<HarnessAccountCommand, { type: "session.limit.switch" }>, finish: WorkspaceFinish): Promise<CommandResult>;
  now(): number;
  changed(): void;
}
interface Reported { signedIn: HarnessSignInState; identity: string | null; authMethod: AgentAuthMethod | null; checkedAt: string | null; diagnostic: string | null }
const SUBSCRIPTIONS: readonly AgentAuthMethod[] = ["claude.ai", "oauth_token", "chatgpt"];
const key = (harness: AccountHarness, id: string) => `${harness}/${id}`;

/**
 * D128. The profile's harness accounts. A managed account is one private directory under `<state>/harness-accounts/<harness>/<id>`; the
 * harness gets its path in the variable it documents and keeps its own sign-in there. Nothing here opens, copies or moves a credential.
 */
export class HarnessAccounts {
  private readonly reported = new Map<string, Reported>();
  private readonly probing = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  constructor(private readonly host: HarnessAccountsHost) {}
  private get state(): HarnessAccountsState { return this.host.state() ?? emptyHarnessAccounts(); }
  private get root(): string { return join(this.host.stateDir, "harness-accounts"); }
  active(harness: AccountHarness): string { return activeHarnessAccount(this.host.state(), harness); }
  /** A managed account's own directory. The default account has none: the harness uses its usual location. */
  directory(harness: MultiAccountHarness, id: string): string {
    if (id === DEFAULT_ACCOUNT_ID || !this.state.accounts.some((account) => account.harness === harness && account.id === id)) {
      throw new MoguriError("harness_account_missing", "This account is not in the connected profile.", 404);
    }
    return join(this.root, harness, id);
  }
  /** The one variable that selects an account, or nothing for the default account. */
  environment(harness: AccountHarness, id = this.active(harness)): Record<string, string> {
    return id === DEFAULT_ACCOUNT_ID || !supportsSeveralAccounts(harness) ? {} : { [HARNESS_ACCOUNT_SUPPORT[harness].variable]: this.directory(harness, id) };
  }
  /**
   * The account's directory, or null when it is gone. Fails unless it is this profile's own private folder, so a replaced or linked
   * path is never handed to a harness or deleted.
   */
  private async owned(harness: MultiAccountHarness, id: string): Promise<string | null> {
    const path = this.directory(harness, id), metadata = await lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!metadata) return null;
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || !isUserPrivate(path, metadata) || await realpath(path) !== join(await realpath(this.root), harness, id)) {
      throw new MoguriError("harness_account_directory", "This account's folder is no longer Moguri's own private folder. Nothing was read, used or deleted.", 409);
    }
    return path;
  }
  private account(harness: AccountHarness, id: string) {
    const account = this.state.accounts.find((entry) => entry.harness === harness && entry.id === id);
    if (!account) throw new MoguriError("harness_account_missing", "This account is not in the connected profile.", 404);
    return account;
  }
  private event(state: HarnessAccountsState, change: HarnessAccountChange): EventInput {
    return { event_type: "harness.accounts_changed", profile_id: this.host.profileId, payload: { state: { ...state, revision: this.state.revision + 1 }, change } };
  }
  private multiple(harness: AccountHarness): MultiAccountHarness {
    if (!supportsSeveralAccounts(harness)) throw new MoguriError("harness_account_single", `${HARNESS_ACCOUNT_SUPPORT[harness].reason} Nothing was changed.`, 409);
    return harness;
  }
  private named(harness: AccountHarness, label: string, except?: string): string {
    const violation = harnessAccountLabelViolation(label);
    if (violation) throw new MoguriError("harness_account_name", violation);
    const taken = [{ id: DEFAULT_ACCOUNT_ID, label: this.defaultLabel(harness) }, ...this.state.accounts.filter((account) => account.harness === harness)];
    if (taken.some((account) => account.id !== except && account.label.toLowerCase() === label.toLowerCase())) throw new MoguriError("harness_account_name", "Another account of this agent already has this name.", 409);
    return label;
  }
  private defaultLabel(harness: AccountHarness): string { return this.state.defaultLabels[harness] ?? "Default"; }
  private revision(expected: number): void {
    if (expected !== this.state.revision) throw new MoguriError("stale_revision", "The accounts changed. Refresh, review them and retry.", 409);
  }
  async execute(command: HarnessAccountCommand, finish: WorkspaceFinish): Promise<CommandResult> {
    switch (command.type) {
      case "session.limit.switch": return this.host.switchSession(command, finish);
      case "harness.account.refresh": await this.refresh(command.harness, true); return finish([]);
      case "harness.account.add": {
        this.revision(command.expectedRevision);
        const harness = this.multiple(command.harness), label = this.named(harness, command.label), state = this.state;
        if (state.accounts.filter((account) => account.harness === harness).length >= MAX_HARNESS_ACCOUNTS - 1) {
          throw new MoguriError("harness_account_limit", `An agent can have ${MAX_HARNESS_ACCOUNTS} accounts in one profile. Remove one first.`, 409);
        }
        const id = `acct-${randomUUID().slice(0, 8)}`, path = join(this.root, harness, id);
        await makePrivateDirectory(join(this.root, harness), { recursive: true });
        await makePrivateDirectory(path);
        let result: CommandResult;
        try {
          result = finish([this.event({ ...state, accounts: [...state.accounts, { id, harness, label, createdAt: new Date(this.host.now()).toISOString() }] },
            { kind: "added", harness, accountId: id })], { id, revision: state.revision + 1 });
        } catch (error) {
          await rmdir(path).catch((cleanup: unknown) => console.error("An unused harness account folder could not be removed:", cleanup instanceof Error ? cleanup.message : cleanup));
          throw error;
        }
        void this.refresh(harness);
        return result;
      }
      case "harness.account.rename": {
        this.revision(command.expectedRevision);
        const state = this.state, label = this.named(command.harness, command.label, command.accountId);
        if (command.accountId !== DEFAULT_ACCOUNT_ID) this.account(command.harness, command.accountId);
        return finish([this.event(command.accountId === DEFAULT_ACCOUNT_ID ? { ...state, defaultLabels: { ...state.defaultLabels, [command.harness]: label } } :
          { ...state, accounts: state.accounts.map((account) => account.harness === command.harness && account.id === command.accountId ? { ...account, label } : account) },
        { kind: "renamed", harness: command.harness, accountId: command.accountId })], { id: command.accountId, revision: state.revision + 1 });
      }
      case "harness.account.remove": {
        this.revision(command.expectedRevision);
        if (command.accountId === DEFAULT_ACCOUNT_ID) throw new MoguriError("harness_account_default", "The default account is the agent's own usual sign-in. Moguri never removes it; sign out with the agent's own command.", 409);
        const harness = this.multiple(command.harness), state = this.state;
        this.account(harness, command.accountId);
        if (command.confirmAccountId !== command.accountId) throw new MoguriError("harness_account_confirmation", "Repeat the exact account ID to remove it. Nothing was deleted.", 409);
        if (this.active(harness) === command.accountId) throw new MoguriError("harness_account_selected", "This account is selected. Select another account first. Nothing was deleted.", 409);
        if (this.host.running(harness, command.accountId)) throw new MoguriError("harness_account_busy", "A running chat is using this account. Stop it or wait for it to finish. Nothing was deleted.", 409);
        const path = await this.owned(harness, command.accountId);
        if (path) await removeTree(path);
        this.reported.delete(key(harness, command.accountId));
        return finish([this.event({ ...state, accounts: state.accounts.filter((account) => !(account.harness === harness && account.id === command.accountId)) },
          { kind: "removed", harness, accountId: command.accountId })], { id: command.accountId, revision: state.revision + 1 });
      }
      case "harness.account.select": {
        this.revision(command.expectedRevision);
        const state = this.state, harness = command.harness;
        if (command.accountId !== DEFAULT_ACCOUNT_ID) {
          const multiple = this.multiple(harness);
          this.account(multiple, command.accountId);
          await this.probe(multiple, command.accountId);
          const reported = this.reported.get(key(harness, command.accountId));
          if (reported?.signedIn !== "signed_in") throw new MoguriError("harness_account_signed_out", `${reported?.diagnostic ?? "This account is not signed in."} Nothing was selected.`, 409);
        }
        if (this.active(harness) === command.accountId) return finish([], { id: command.accountId, revision: state.revision });
        const previous = this.active(harness);
        const result = finish([this.event({ ...state, active: { ...state.active, [harness]: command.accountId } }, { kind: "selected", harness, accountId: command.accountId })],
          { id: command.accountId, revision: state.revision + 1 });
        await this.host.selected(harness);
        if (supportsSeveralAccounts(harness)) void this.probe(harness, previous);
        return result;
      }
    }
  }
  /** Selects an account for `session.limit.switch`, with the same checks as the user's own selection. */
  async select(harness: AccountHarness, accountId: string, finish: WorkspaceFinish): Promise<void> {
    await this.execute({ type: "harness.account.select", harness, accountId, expectedRevision: this.state.revision }, finish);
  }
  private async usable(harness: MultiAccountHarness, id: string): Promise<void> {
    if (id !== DEFAULT_ACCOUNT_ID && !await this.owned(harness, id)) throw new MoguriError("harness_account_directory", "This account's folder is missing. Remove the account and add it again.", 409);
  }
  private signInHint(harness: MultiAccountHarness, id: string): HarnessAccount["signIn"] {
    const support = HARNESS_ACCOUNT_SUPPORT[harness], directory = this.directory(harness, id);
    return { command: support.signIn, variable: support.variable, directory };
  }
  /** Asks one account's harness for its own sign-in state. No session, thread or model call. */
  private probe(harness: MultiAccountHarness, id: string, fresh = false): Promise<void> {
    const name = key(harness, id), running = this.probing.get(name);
    // A read that started before the user's refresh may predate their sign-in, so the refresh reads again after it.
    if (running) return fresh ? running.then(() => this.abort.signal.aborted ? undefined : this.probe(harness, id)) : running;
    const task = this.read(harness, id).then((reported) => {
      if (this.abort.signal.aborted) return;
      this.reported.set(name, { ...reported, checkedAt: new Date(this.host.now()).toISOString() });
    }, (error: unknown) => {
      if (this.abort.signal.aborted) return;
      const message = error instanceof MoguriError ? error.message : "The agent's sign-in status could not be read.";
      console.error(`${HARNESS_ACCOUNT_SUPPORT[harness].name} account status could not be read:`, error instanceof MoguriError ? error.code : error instanceof Error ? error.message : "harness_account_probe");
      this.reported.set(name, { signedIn: "unknown", identity: null, authMethod: null, checkedAt: new Date(this.host.now()).toISOString(), diagnostic: message.slice(0, 500) });
    }).finally(() => { this.probing.delete(name); if (!this.abort.signal.aborted) this.host.changed(); });
    this.probing.set(name, task);
    return task;
  }
  private async read(harness: MultiAccountHarness, id: string): Promise<Omit<Reported, "checkedAt">> {
    const installation = await this.host.installation(harness), support = HARNESS_ACCOUNT_SUPPORT[harness];
    if (!installation) return { signedIn: "unknown", identity: null, authMethod: null, diagnostic: `${support.name}'s own program was not found, so its sign-in could not be read.` };
    await this.usable(harness, id);
    const environment = { ...installation.environment, ...this.environment(harness, id) }, signal = this.abort.signal;
    const signedOut = id === DEFAULT_ACCOUNT_ID ? `Not signed in. Run \`${support.signIn}\` in your own terminal, then refresh.` :
      `Not signed in. Run \`${support.signIn}\` in your own terminal with ${support.variable} set to this account's folder, then refresh. Moguri never collects its credentials.`;
    if (harness === "claude-agent") {
      const status = await runClaudeProbe(installation.executable, ["auth", "status"], environment, signal, installation.timeoutMs);
      const authMethod = parseAuthStatus(status.code, status.stdout);
      return authMethod === "none" ? { signedIn: "signed_out", identity: null, authMethod, diagnostic: signedOut } :
        { signedIn: "signed_in", identity: parseAuthPlan(status.stdout), authMethod, diagnostic: null };
    }
    const account = await readCodexAccount(installation.executable, environment, signal, installation.timeoutMs);
    return account.authMethod === "none" ? { signedIn: "signed_out", identity: null, authMethod: "none", diagnostic: signedOut } :
      { signedIn: "signed_in", identity: account.plan, authMethod: account.authMethod, diagnostic: null };
  }
  /** Every account that is not the active one; the active account is the harness provider's own probe. */
  async refresh(only?: AccountHarness, fresh = false): Promise<void> {
    await Promise.all(ACCOUNT_HARNESSES.flatMap((harness) => {
      if (only && only !== harness || !supportsSeveralAccounts(harness) || !this.host.providers().some((provider) => provider.id === harness && provider.enabled)) return [];
      const managed = this.state.accounts.filter((account) => account.harness === harness);
      if (!managed.length) return [];
      return [DEFAULT_ACCOUNT_ID, ...managed.map((account) => account.id)].filter((id) => id !== this.active(harness)).map((id) => this.probe(harness, id, fresh));
    }));
  }
  /** What the active account's own provider says. */
  private activeReport(harness: AccountHarness): Reported {
    const provider = this.host.providers().find((entry) => entry.id === harness), checkedAt = new Date(this.host.now()).toISOString();
    if (!provider?.enabled) return { signedIn: "unknown", identity: null, authMethod: null, checkedAt: null, diagnostic: `${HARNESS_ACCOUNT_SUPPORT[harness].name} is turned off in this profile.` };
    const signedIn: HarnessSignInState = provider.status === "connected" ? "signed_in" : provider.status === "connecting" ? "checking" : provider.status === "disconnected" ? "signed_out" : "unknown";
    return { signedIn, identity: signedIn === "signed_in" ? this.host.activePlan(harness) : null, authMethod: null, checkedAt: signedIn === "checking" ? null : checkedAt, diagnostic: provider.diagnostic };
  }
  /** True when this account is signed in with a subscription, which is what has plan limits. */
  subscription(harness: AccountHarness, id: string): boolean {
    const reported = this.reported.get(key(harness, id));
    return reported?.signedIn === "signed_in" && reported.authMethod !== null && SUBSCRIPTIONS.includes(reported.authMethod);
  }
  /** Every account of a harness, the default first, with its name and the plan it reported. */
  list(harness: AccountHarness): { id: string; label: string; plan: string | null }[] {
    return [{ id: DEFAULT_ACCOUNT_ID, label: this.defaultLabel(harness) }, ...this.state.accounts.filter((account) => account.harness === harness)]
      .map((account) => ({ id: account.id, label: account.label, plan: this.reported.get(key(harness, account.id))?.identity ?? null }));
  }
  /** D104 for an account other than the active one: its own Codex reads its limits with its own sign-in. */
  async codexUsage(id: string, signal: AbortSignal): Promise<PlanReport> {
    const installation = await this.host.installation("codex-agent");
    if (!installation) throw new MoguriError("codex_agent_unavailable", "Codex was not found, so this account's limits could not be read.", 409);
    await this.usable("codex-agent", id);
    return readCodexPlanUsage(installation.executable, { ...installation.environment, ...this.environment("codex-agent", id) }, signal, installation.timeoutMs);
  }
  view(): HarnessAccountsView {
    const state = this.state, providers = this.host.providers();
    return { revision: state.revision, harnesses: ACCOUNT_HARNESSES.flatMap((harness) => {
      const managed = state.accounts.filter((account) => account.harness === harness);
      if (!managed.length && !providers.some((provider) => provider.id === harness && provider.enabled)) return [];
      const activeId = this.active(harness);
      const account = (id: string, label: string, createdAt: string | null): HarnessAccount => {
        const active = id === activeId, reported: Reported = active ? this.activeReport(harness) : this.reported.get(key(harness, id)) ??
          { signedIn: this.probing.has(key(harness, id)) ? "checking" : "unknown", identity: null, authMethod: null, checkedAt: null, diagnostic: null };
        return { id, harness, label, kind: id === DEFAULT_ACCOUNT_ID ? "default" : "managed", signedIn: reported.signedIn, identity: reported.identity, createdAt, active,
          checkedAt: reported.checkedAt, diagnostic: reported.diagnostic,
          ...(id !== DEFAULT_ACCOUNT_ID && supportsSeveralAccounts(harness) && reported.signedIn !== "signed_in" ? { signIn: this.signInHint(harness, id) } : {}) };
      };
      return [{ harness, ...HARNESS_ACCOUNT_SUPPORT[harness], activeAccountId: activeId,
        accounts: [account(DEFAULT_ACCOUNT_ID, this.defaultLabel(harness), null), ...managed.map((entry) => account(entry.id, entry.label, entry.createdAt))] }];
    }) };
  }
  async close(): Promise<void> { this.abort.abort(); await Promise.allSettled([...this.probing.values()]); }
}
