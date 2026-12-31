import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { layaProvider, layaRevisions, systemOneProvider, type LayaAdmission, type JevAdmission, type TypedDecisionProvider } from "@moguri-dev/decision";
import { MoguriError, type ModelInfo } from "../../../packages/protocol/src/index.ts";
import type { DecisionQuestions, DecisionSettings, TypedDecisionProviderId } from "../../../packages/protocol/src/decisions.ts";
import type { SecretVault } from "./gateway.ts";
import type { ParentMessage, WorkerRequest } from "./worker-protocol.ts";
import type { WorkerConnection, WorkerConnectionEvents } from "./worker-connection.ts";

export const JEV_URL = "https://api.typesafe.ai";
export interface TypedDecisionOptions { fetch?: typeof fetch; vault?: SecretVault }

/** Keys and calls of the decision services that are not chat models: Jev and a Laya server the user runs (D149). */
export class TypedDecisions {
  constructor(private readonly vault: SecretVault, private readonly fetch?: typeof globalThis.fetch) {}
  /** A Laya key belongs to one address, so changing the address never sends it somewhere else. */
  private id(provider: TypedDecisionProviderId, settings: DecisionSettings): string {
    if (provider === "jev") return "decision-jev";
    if (!settings.laya) throw new MoguriError("decision_unavailable", "Enter the address of your Laya server first.", 409);
    return `decision-laya-${createHash("sha256").update(settings.laya.baseUrl).digest("hex").slice(0, 32)}`;
  }
  async key(provider: TypedDecisionProviderId, settings: DecisionSettings, signal: AbortSignal): Promise<string | null> {
    const id = this.id(provider, settings);
    try { return await this.vault.read(id, signal); }
    catch (error) { signal.throwIfAborted(); console.error("Decision key could not be read:", error instanceof Error ? error.name : "unknown"); throw new MoguriError("decision_key", "The saved decision key could not be read. Unlock your keychain and try again.", 503); }
  }
  async store(provider: TypedDecisionProviderId, settings: DecisionSettings, key: string | null): Promise<void> {
    const id = this.id(provider, settings), signal = AbortSignal.timeout(15_000);
    try { if (key) await this.vault.write(id, key, signal); else await this.vault.remove(id, signal); }
    catch (error) { console.error("Decision key could not be changed:", error instanceof Error ? error.name : "unknown"); throw new MoguriError("decision_key", "The decision key could not be changed. Unlock your keychain and try again; it was not saved anywhere else.", 503); }
  }
  /** The key a call needs, read before anything is reserved. */
  async required(provider: TypedDecisionProviderId, settings: DecisionSettings, signal: AbortSignal): Promise<string | null> {
    if (provider === "laya" && !settings.laya?.auth) return null;
    const key = await this.key(provider, settings, signal);
    if (!key) throw new MoguriError("decision_key", provider === "jev" ? "Add your TypeSafe key before using Jev." : "Add the key of your Laya server, or turn its key off.", 401);
    return key;
  }
  provider(admission: JevAdmission | LayaAdmission, key: string | null): TypedDecisionProvider {
    const shared = { ...(key ? { apiKey: key } : {}), ...(this.fetch ? { fetch: this.fetch } : {}) };
    return admission.provider === "jev" ? systemOneProvider({ ...shared, baseUrl: JEV_URL, model: admission.model, expectModel: admission.model, provider: "typesafe" }) :
      layaProvider({ ...shared, baseUrl: admission.baseUrl, checkpoint: admission.checkpoint, revision: admission.revision, windowTokens: admission.windowTokens });
  }
  async revisions(settings: DecisionSettings, signal: AbortSignal): Promise<Record<string, string | null>> {
    if (!settings.laya) throw new MoguriError("decision_unavailable", "Enter the address of your Laya server first.", 409);
    const key = await this.required("laya", settings, signal);
    return layaRevisions({ baseUrl: settings.laya.baseUrl, ...(key ? { apiKey: key } : {}), ...(this.fetch ? { fetch: this.fetch } : {}) }, signal);
  }
}

export const typedDecisionModel = (admission: JevAdmission | LayaAdmission, reserved: { modelId: string; inputTokens: number; outputTokens: number }): ModelInfo & { maxTokens: number; providerId: string; apiModelId: string } => ({
  id: reserved.modelId, name: admission.provider === "jev" ? `Jev ${admission.model.slice(4)}` : `Laya ${admission.checkpoint}`, providerId: admission.provider === "jev" ? "typesafe" : "laya",
  apiModelId: admission.provider === "jev" ? admission.model : admission.checkpoint, environments: ["Local"], contextWindow: reserved.inputTokens, maxTokens: reserved.outputTokens, imageInput: false,
});

/**
 * One typed decision call that speaks the decision worker's messages, so admission, budget, evidence and stop stay one
 * path. The service sends the request itself: there is no model code to isolate. Never retries.
 */
export function typedDecisionConnection(call: { provider(): TypedDecisionProvider; state: string; questions: DecisionQuestions; outputTokens: number; failed(message: string): void }): WorkerConnection {
  const events = new EventEmitter<WorkerConnectionEvents>(), abort = new AbortController(), stepId = randomUUID();
  const waiting = new Map<string, (reply: Extract<ParentMessage, { kind: "reply" }>) => void>();
  let connected = true, started = false;
  const exit = (code: number | null, signal: NodeJS.Signals | null) => { if (connected) { connected = false; waiting.clear(); events.emit("exit", code, signal); } };
  const request = (message: Extract<WorkerRequest, { requestId: string }>) => new Promise<Extract<ParentMessage, { kind: "reply" }>>((resolve) => {
    waiting.set(message.requestId, resolve); events.emit("message", message);
  });
  const run = async () => {
    let outcome: "completed" | "stopped" | "failed" | "partial" = "failed";
    const admitted = await request({ kind: "boundary", requestId: randomUUID(), stepId });
    if (!admitted.error && !admitted.halt) {
      const began = performance.now();
      let text = "", stopReason = "error", input: number | null = null, output: number | null = null, model = "";
      try {
        const provider = call.provider(); model = provider.id;
        const reply = await provider.decide({ state: call.state, questions: call.questions, maxOutputTokens: call.outputTokens, signal: abort.signal });
        abort.signal.throwIfAborted();
        ({ text } = reply); input = reply.usage?.inputTokens ?? null; output = reply.usage?.outputTokens ?? null; stopReason = "stop";
      } catch (error) {
        if (abort.signal.aborted) stopReason = "aborted";
        else call.failed(error instanceof MoguriError ? error.message : "The decision service could not be used. Nothing was retried.");
      }
      const reported = input !== null && output !== null;
      const stored = await request({ kind: "model.complete", requestId: randomUUID(), stepId, usageReported: reported, generationMs: performance.now() - began, message: {
        role: "assistant", api: "system-one", provider: "decision", model, timestamp: Date.now(), stopReason, content: text ? [{ type: "text", text }] : [],
        usage: { input: input ?? 0, output: output ?? 0, cacheRead: 0, cacheWrite: 0, totalTokens: (input ?? 0) + (output ?? 0), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
      outcome = abort.signal.aborted ? "stopped" : stored.error || stopReason !== "stop" || !reported ? "partial" : "completed";
    } else if (abort.signal.aborted) outcome = "stopped";
    await request({ kind: "finished", requestId: randomUUID(), outcome, diagnostic: null });
    exit(0, null);
  };
  return {
    events, get connected() { return connected; },
    send(message, callback) {
      if (message.kind === "start" && !started) {
        started = true;
        void run().catch((error: unknown) => { events.emit("error", error instanceof Error ? error : new Error("Decision call failed.")); exit(1, null); });
      } else if (message.kind === "reply") { const resolve = waiting.get(message.requestId); waiting.delete(message.requestId); resolve?.(message); }
      // An aborted HTTP call does not prove the server stopped working, so a stop is never acknowledged.
      else if (message.kind === "stop") abort.abort();
      callback?.(null);
    },
    kill(signal) { abort.abort(); exit(null, signal); },
  };
}
