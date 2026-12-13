import { createServer, type ServerResponse } from "node:http";
import type { PhoneGatewayOptions } from "../apps/service/src/phone-gateway.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import type { PreparedModel, ProviderAdapter } from "../apps/service/src/provider.ts";
import { startService } from "../apps/service/src/server.ts";
import { envelope } from "../apps/service/src/controller.ts";
import { isRecord, MoguriError, type ProviderState, type Session } from "../packages/protocol/src/index.ts";
import { runProgram } from "../apps/service/src/program.ts";
import type { TaskProgressInput } from "../packages/protocol/src/progress.ts";
import type { PlatformOptions } from "../apps/service/src/platform.ts";
import { hdiutilDriver, type VirtualDiskOptions } from "../apps/service/src/virtual-disk.ts";
import type { GithubAction, LinearWorkflowInput } from "../packages/protocol/src/index.ts";
import { kupoThinkingMinimumOutput, qualifiedKupoThinking, supportedThinking } from "../apps/service/src/model-controls.ts";
import { legacyCandidateJournal } from "./fixtures/legacy-candidate-journal.ts";
import { legacySessionControlsJournal } from "./fixtures/legacy-session-controls-journal.ts";
import { legacyCheckpointJournal } from "./fixtures/legacy-checkpoint-journal.ts";
import type { MoguriSdk } from "../packages/sdk/src/index.ts";
import { ciTime } from "./fixtures/time-scale.ts";
export const GENERATED_RETENTION_KEY = Buffer.alloc(32, 0x67);
export async function admitGeneratedSkill(sdk: MoguriSdk, sessionId: string, skillId: string, expectedDigest: string) {
  const { inspection } = await sdk.skills.inspect(sessionId, skillId, expectedDigest);
  const admitted = await sdk.skills.admit({ sessionId, skillId, expectedDigest, expectedInspectionDigest: inspection.digest,
    publisher: { kind: "unverified-local", acknowledge: "publisher-not-verified" }, access: "read-only", paths: ["."], validHours: 24 });
  return { inspection, admitted };
}
export function generatedNodeSupervision(service: Awaited<ReturnType<typeof startService>>): () => void {
  if (process.platform !== "linux") return () => {};
  const snapshots = new Map<typeof service.controller, typeof service.controller.snapshot>();
  const qualify = (controller: typeof service.controller) => {
    if (snapshots.has(controller)) return controller;
    const snapshot = controller.snapshot; snapshots.set(controller, snapshot);
    controller.snapshot = () => {
      const value = snapshot.call(controller);
      return { ...value, capabilities: value.capabilities.map((capability) => capability.env === "Local" ?
        { ...capability, ready: true, reason: "Generated Node-primitives fixture, not Linux release qualification." } : capability) };
    };
    return controller;
  };
  qualify(service.controller);
  const control = service.profiles.control;
  service.profiles.control = async (...args) => qualify(await control.apply(service.profiles, args));
  return () => {
    service.profiles.control = control;
    for (const [controller, snapshot] of snapshots) controller.snapshot = snapshot;
  };
}
export async function reviewNativeTools(fixture: { service: Awaited<ReturnType<typeof startService>> } | MoguriSdk, names = ["read_file", "write_file"]) {
  const current = "service" in fixture ? fixture.service.controller.snapshot().settings : fixture.settings.get();
  if (!current) throw new Error("Connect the generated profile before configuring its explicit strict review rules.");
  const command = { type: "settings.update" as const, expectedRevision: current.revision, acknowledgePromptRisk: false,
    settings: { ...current.values, permissions: { ...current.values.permissions,
      tools: [...current.values.permissions.tools, ...names.map((tool) => ({ id: `generated-review-${tool}`, tool, pathPrefix: "", decision: "ask" as const }))] } } };
  return "service" in fixture ? fixture.service.controller.dispatch(envelope(command)) : fixture.command(command);
}

export async function automaticHome(sdk: MoguriSdk, title: string) {
  const created = await sdk.sessions.create(null, title);
  await sdk.sessions.autonomy(created.id!, "Autopilot"); return created.id!;
}
export async function homeCommand(sdk: MoguriSdk, sessionId: string, command: string, timeoutMs = 5000) {
  const tool = (await sdk.tools.catalog(sessionId, "run_command")).tools.find((tool) => tool.name === "run_command");
  if (!tool) throw new Error("Generated Home command is missing its actual scoped schema.");
  return sdk.tools.execute(sessionId, tool.name, { command, timeoutMs }, tool.schemaDigest);
}

// Tests never read the developer's own global agent configuration (~/.claude, ~/.codex, ...).
process.env.MOGURI_AGENT_CONFIG_HOME ??= "";
// Generous by default: only a condition that is late waits longer. MOGURI_TEST_TIME_SCALE stretches it on slower CI runners.
export async function waitFor<T>(read: () => T | null | undefined | false, timeout = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ciTime(timeout);
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Generated fixture condition did not settle before the deadline.");
}
export interface GeneratedProviderOptions {
  httpFailure?: { status: number; message: string; remaining?: number; afterRequests?: number };
  modelId?: string;
  respond?: (request: Record<string, unknown>, index: number) => { text?: string; tool?: { name: string; args: Record<string, unknown> } | { name: string; args: Record<string, unknown> }[]; hold?: boolean; delayMs?: number };
  issueCreation?: { service: "github"; input: Extract<GithubAction, { kind: "github.issue.create" }> } | { service: "linear"; input: Extract<LinearWorkflowInput, { action: "issue.create" }> };
  stateSql?: boolean;
  stateSqlStatements?: { sql: string; parameters?: (string | number | boolean | null)[] }[];
  coordinationChildId?: string;
  reasoning?: boolean; exposeModels?: boolean; imageInput?: boolean; omitUsage?: boolean; maxOutputTokens?: number;
  modelMetadata?: Record<string, unknown>; incompleteStream?: boolean;
  thinkingLevelMap?: PreparedModel["model"]["thinkingLevelMap"];
  reasoningText?: string; reasoningOnToolCalls?: boolean; splitToolArguments?: boolean;
  toolCall?: { name: string; args: Record<string, unknown> };
  toolCallId?: string;
  toolCalls?: { name: string; args: Record<string, unknown> }[];
  toolBatches?: { name: string; args: Record<string, unknown> }[][];
  agentTerminalRead?: boolean;
  contextWindow?: number; supportedContextWindows?: number[];
  readPaste?: { offset?: number; limit?: number; search?: string };
  documentTool?: { name: "read_document" | "search_document"; arguments: Record<string, unknown> };
  toolInput?: boolean;
  taskProgress?: TaskProgressInput; progressDelayMs?: number;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details?: { cached_tokens: number; cache_write_tokens?: number } };
  questionRecommendation?: { choiceIndex: number; reason: string }; questionChoices?: string[]; toolAdvice?: string; replyText?: string; holdAfterTool?: boolean; responseMode?: "text" | "auto"; redirectTo?: string;
  finishReason?: "stop" | "length";
  stream?: { chunks: string[]; delayMs: number };
  mcpCall?: { serverId: string; tool: string; arguments: Record<string, unknown>; schemaDigest: string };
}
export async function fixtureProvider(options: GeneratedProviderOptions = {}) {
  const base = githubCopilotProvider().getModels().find((model) => model.api === "openai-completions")!;
  const apiModelId = options.modelId ?? base.id;
  const requests: Record<string, unknown>[] = [];
  const held = new Set<ServerResponse>();
  const headers: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === "GET" && options.exposeModels && request.url?.endsWith("/models")) { response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ ...options.modelMetadata, id: apiModelId }] })); return; }
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!isRecord(body) || !Array.isArray(body.messages)) throw new Error("Invalid generated provider request.");
      requests.push(body);
      headers.push(request.headers.authorization);
      if (options.redirectTo) { response.writeHead(307, { Location: options.redirectTo }).end(); return; }
      const messages = body.messages.filter(isRecord);
      const userIndex = messages.findLastIndex((message) => message.role === "user");
      const prompt = String(messages[userIndex]?.content ?? "");
      const toolMessages = messages.slice(userIndex + 1).filter((message) => message.role === "tool");
      if (options.httpFailure && (options.httpFailure.remaining ?? Infinity) > 0 && requests.length > (options.httpFailure.afterRequests ?? 0)) {
        if (options.httpFailure.remaining !== undefined) options.httpFailure.remaining--;
        response.writeHead(options.httpFailure.status, { "Content-Type": "application/json" }).end(JSON.stringify({
          error: { message: `${options.httpFailure.status} ${options.httpFailure.message}`, type: "generated_upstream_error" },
        })); return;
      }
      if (prompt.includes("generated provider failure")) { response.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "Generated unavailable provider", type: "authentication_error" } })); return; }
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const chunk = (delta: unknown, finish_reason: string | null = null) => response.write(`data: ${JSON.stringify({
        id: "generated-response", object: "chat.completion.chunk", model: apiModelId,
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      const finish = (tool?: { name: string; args: Record<string, unknown> } | { name: string; args: Record<string, unknown> }[], text = options.replyText ?? "Generated Copilot response. The requested fixture operation is complete.") => {
        if (options.reasoningText && (!tool || options.reasoningOnToolCalls)) chunk({ role: "assistant", reasoning_content: options.reasoningText });
        if (tool) { if (options.toolAdvice) chunk({ role: "assistant", content: options.toolAdvice }); const tools = Array.isArray(tool) ? tool : [tool];
          const argumentsText = tools.map((item) => JSON.stringify(item.args));
          chunk({ role: "assistant", tool_calls: tools.map((item, index) => ({ index, id: options.toolCallId ?? `generated-call-${requests.length}${tools.length > 1 ? `-${index}` : ""}`, type: "function", function: { name: item.name, arguments: options.splitToolArguments ? argumentsText[index]!.slice(0, Math.floor(argumentsText[index]!.length / 2)) : argumentsText[index] } })) });
          if (options.splitToolArguments) chunk({ tool_calls: tools.map((_item, index) => ({ index, function: { arguments: argumentsText[index]!.slice(Math.floor(argumentsText[index]!.length / 2)) } })) }); }
        else {
          chunk({ role: "assistant", content: text });
        }
        if (!options.incompleteStream) chunk({}, options.finishReason ?? (tool ? "tool_calls" : "stop"));
        if (!options.omitUsage) response.write(`data: ${JSON.stringify({ choices: [], usage: options.usage ?? { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 } })}\n\n`);
        response.end("data: [DONE]\n\n");
      };
      if (options.respond) {
        const result = options.respond(body, requests.length);
        if (result.delayMs) await new Promise((resolve) => setTimeout(resolve, result.delayMs));
        if (result.hold) { chunk({ role: "assistant", content: result.text ?? "Generated owned request held." }); held.add(response); response.on("close", () => held.delete(response)); }
        else finish(result.tool, result.text);
      } else if (options.stream) {
        for (const text of options.stream.chunks) {
          if (response.destroyed) return;
          chunk({ role: "assistant", content: text });
          await new Promise((resolve) => setTimeout(resolve, options.stream!.delayMs));
        }
        if (!response.destroyed) finish(undefined, "");
      } else if (prompt.includes("generated slow") || options.holdAfterTool && messages.some((message) => message.role === "tool")) {
        chunk({ role: "assistant", content: "Generated work in progress." });
        held.add(response);
        response.on("close", () => held.delete(response));
      } else       if (options.coordinationChildId && messages.some((message) => message.role === "user" && String(message.content).includes("generated coordinate parent"))) {
        const count = messages.filter((message) => message.role === "tool").length;
        if (!count) finish({ name: "session_control", args: { action: "dispatch", targetSessionId: options.coordinationChildId, text: "Generated delegated child result." } });
        else if (count === 1) finish({ name: "wait_session", args: { targetSessionId: options.coordinationChildId, timeoutMs: 5000 } });
        else finish(undefined, "Generated coordinated parent result.");
      } else if (options.issueCreation && toolMessages.length < 2) {
        if (!toolMessages.length) finish({ name: "create_issue", args: { ...options.issueCreation, action: "preview" } });
        else {
          const review: unknown = JSON.parse(String(toolMessages[0]!.content));
          if (!isRecord(review) || typeof review.digest !== "string") throw new Error("Generated issue fixture requires an actual successful preview digest.");
          finish({ name: "create_issue", args: { ...options.issueCreation, action: "create", expectedDigest: review.digest,
            ...(options.issueCreation.service === "github" ? { confirmations: review.confirmations } : {}) } });
        }
      } else if (options.stateSql && prompt.includes("generated state sql") && toolMessages.length === 0) {
        finish({ name: "query_state", args: { sql: "SELECT * FROM todos" } });
      } else if (options.stateSql && prompt.includes("generated state sql") && toolMessages.length === 1) {
        const source = JSON.parse(String(toolMessages[0]!.content));
        finish({ name: "mutate_state", args: { expectedDigest: source.sourceDigest, planTitle: "Generated SQL task plan", statements: options.stateSqlStatements ?? [
          { sql: "INSERT INTO todos(id,text,status) VALUES (1,'Generated first step','done'),(2,'Generated second step','pending')" },
          { sql: "INSERT INTO memories(id,title,text) VALUES ('generated-note','Generated note','Generated retained observation.')" },
        ] } });
      } else if (options.toolBatches && toolMessages.length < options.toolBatches.length) {
        finish(options.toolBatches[toolMessages.length]);
      } else if (options.toolCalls && toolMessages.length < options.toolCalls.length) {
        finish(options.toolCalls[toolMessages.length]);
      } else if (options.toolCall && toolMessages.length === 0) {
        finish(options.toolCall);
      } else if (options.agentTerminalRead && toolMessages.length === 1) {
        finish({ name: "read_agent_terminal", args: { action: "list" } });
      } else if (options.agentTerminalRead && toolMessages.length === 2) {
        const listed: unknown = JSON.parse(String(toolMessages.at(-1)!.content));
        const first = isRecord(listed) && Array.isArray(listed.commands) ? listed.commands[0] : null;
        if (!isRecord(first) || typeof first.id !== "string") throw new Error("Generated agent command list has no exact command ID.");
        finish({ name: "read_agent_terminal", args: { action: "read", commandId: first.id } });
      } else if (options.documentTool && /"attachmentId":"[^"]+"/.test(prompt) && toolMessages.length === 0) {
        finish({ name: options.documentTool.name, args: { attachmentId: prompt.match(/"attachmentId":"([^"]+)"/)![1]!, ...options.documentTool.arguments } });
      } else if (options.taskProgress && prompt.includes("generated task progress") && toolMessages.length === 0) {
        if (options.progressDelayMs) await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, options.progressDelayMs);
          response.once("close", () => { clearTimeout(timer); resolve(); });
        });
        if (!response.destroyed) finish({ name: "task_progress", args: { ...options.taskProgress } });
      } else if (options.readPaste && /moguri-attachment\/[a-f0-9-]+\.txt/.test(prompt) && toolMessages.length === 0) {
        finish({ name: "read_file", args: { path: prompt.match(/moguri-attachment\/[a-f0-9-]+\.txt/)![0], ...options.readPaste } });
      } else if (options.responseMode === "text" && !prompt.includes("generated delayed")) {
        finish();
      } else if (prompt.includes("generated structured question") && toolMessages.length === 0) {
        finish({ name: "ask_user", args: { question: "Choose a generated fixture approach?", choices: options.questionChoices ?? ["Generated first choice", "Generated second choice"], allowFreeform: !prompt.includes("choices only"), ...(options.questionRecommendation ? { recommendation: options.questionRecommendation } : {}) } });
      } else if (prompt.includes("generated batched questions") && toolMessages.length === 0) {
        finish({ name: "ask_user", args: { questions: [
          { question: "Choose a generated summary scope?", choices: ["Generated page summary", "Generated search summary"], allowFreeform: false },
          { question: "Choose a generated model?", choices: ["Generated small model", "Generated large model"], allowFreeform: true },
          { question: "Where should the generated change land?", choices: [], allowFreeform: true },
        ] } });
      } else if (prompt.includes("generated delayed")) {
        const timer = setTimeout(() => finish(), 600);
        response.on("close", () => clearTimeout(timer));
      } else if (prompt.includes("generated repo config proposal") && toolMessages.length === 0) {
        finish({ name: "moguri_config", args: { action: "propose", proposal: { target: "repo-instructions", section: "AGENTS.md", value: "Generated cancelled instruction advice.", reason: "Generated source-lookup cancellation." } } });
      } else if (prompt.includes("generated config proposal") && toolMessages.length === 0) {
        finish({ name: "moguri_config", args: { action: "propose", proposal: { target: "global", section: "instructions", value: "Use generated headless checks instead of opening a browser.", reason: "Generated model advice for explicit review." } } });
      } else if (prompt.includes("generated config read") && toolMessages.length === 0) {
        finish({ name: "moguri_config", args: { action: "read", target: "global", section: "notifications" } });
      } else if (prompt.includes("generated config apply") && toolMessages.length === 0) {
        finish({ name: "moguri_config", args: { action: "apply", target: "global", section: "instructions", value: "Generated unauthorized setting." } });
      } else if (prompt.includes("generated echo credential")) {
        finish(undefined, `Generated untrusted echo ${request.headers.authorization?.replace(/^Bearer /i, "") ?? "none"}`);
      } else if (prompt.includes("generated question")) {
        finish(undefined, "Which generated option would you prefer?");
      } else if (prompt.includes("generated memory search") && toolMessages.length === 0) {
        finish({ name: "memory_search", args: { query: "generated remote knowledge" } });
      } else if (prompt.includes("generated mcp call") && options.mcpCall && toolMessages.length === 0) {
        finish({ name: "mcp_gateway", args: { action: "call", ...options.mcpCall } });
      } else if (prompt.includes("generated failing command") && toolMessages.length === 0) {
        finish({ name: "run_command", args: { command: "printf 'Generated command failure\\n' >&2; exit 7", timeoutMs: 2000 } });
      } else if (prompt.includes("generated command") && toolMessages.length === 0) {
        finish({ name: "run_command", args: { command: "sleep 30 & printf 'GENERATED_CHILD=%s\\n' \"$!\"; wait", timeoutMs: 30_000 } });
      } else if (prompt.includes("generated forbidden write") && toolMessages.length === 0) {
        finish({ name: "write_file", args: { path: "forbidden.txt", text: "generated forbidden mutation", expectedDigest: "absent" } });
      } else if (prompt.includes("generated write") && toolMessages.length === 1) {
        const text = String(toolMessages[0]!.content);
        const file: unknown = text.startsWith("{") ? JSON.parse(text) : null;
        if (isRecord(file) && typeof file.digest === "string") finish({ name: "write_file", args: { path: "fixture.txt", text: "generated replacement\n", expectedDigest: file.digest } });
        else finish();
      } else if (prompt.includes("generated propose skill") && toolMessages.length === 0) {
        finish({ name: "propose_skill", args: { name: "generated-style", content: "---\nname: generated-style\ndescription: Generated style guidance\n---\nPrefer small typed functions.\n" } });
      } else if ((prompt.includes("generated tool") || prompt.includes("generated write")) && toolMessages.length === 0) {
        finish({ name: "read_file", args: { path: "fixture.txt" } });
      } else finish();
    })().catch(() => { if (!response.headersSent) response.writeHead(500); response.end("Generated provider fixture failed."); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture bind failed.");
  const model = { ...base, id: apiModelId, ...(options.contextWindow ? { contextWindow: options.contextWindow } : {}), ...(options.supportedContextWindows ? { supportedContextWindows: options.supportedContextWindows } : {}), ...(options.maxOutputTokens ? { maxTokens: options.maxOutputTokens } : {}), ...(options.imageInput ? { input: ["text", "image"] as ("text" | "image")[] } : {}), ...(options.reasoning ? { reasoning: true, compat: { ...base.compat, supportsReasoningEffort: true } } : {}), ...(options.thinkingLevelMap ? { thinkingLevelMap: options.thinkingLevelMap } : {}), name: "Generated Copilot model", baseUrl: `http://127.0.0.1:${address.port}` };
  const catalog = [{ id: model.id, name: model.name, contextWindow: model.contextWindow, ...(model.supportedContextWindows ? { supportedContextWindows: model.supportedContextWindows } : {}), maxTokens: model.maxTokens, imageInput: options.imageInput ?? false, ...(options.toolInput !== undefined ? { toolInput: options.toolInput } : {}), thinkingLevels: supportedThinking(model), kupoThinkingLevels: qualifiedKupoThinking(model), kupoThinkingMinimumOutput: kupoThinkingMinimumOutput(model) }];
  class FixtureProvider implements ProviderAdapter {
    state: ProviderState = { status: "connected", models: catalog, login: null, diagnostic: null };
    onChange = () => {};
    async refresh() { this.onChange(); }
    login() {
      this.state = { status: "connecting", models: [], login: { code: "TEST-0000", url: "https://github.com/login/device", expiresAt: Date.now() + 60_000 }, diagnostic: null };
      this.onChange();
    }
    authorize() { this.state = { status: "connected", models: catalog, login: null, diagnostic: null }; this.onChange(); }
    async cancel() { if (this.state.status === "connecting") { this.state = { status: "disconnected", models: [], login: null, diagnostic: "Generated sign-in cancelled." }; this.onChange(); } }
    async logout() { this.state = { status: "disconnected", models: [], login: null, diagnostic: null }; this.onChange(); }
    async prepare(modelId: string, signal: AbortSignal): Promise<PreparedModel> {
      signal.throwIfAborted();
      if (modelId !== model.id || this.state.status !== "connected") throw new Error("Generated model unavailable.");
      return { model, auth: { apiKey: "generated-test-only", baseUrl: model.baseUrl } };
    }
  }
  return {
    provider: new FixtureProvider(), modelId: model.id, requests, headers, baseUrl: model.baseUrl, contextWindow: model.contextWindow,
    close: async () => {
      for (const response of held) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export async function setupFixture(options: GeneratedProviderOptions & { workerPath?: string; platform?: PlatformOptions; legacyCandidateJournal?: boolean; legacySessionControlsJournal?: boolean; legacyTurnCheckpointJournal?: boolean; nodePrimitives?: boolean; virtualDisk?: VirtualDiskOptions; phone?: PhoneGatewayOptions } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "moguri-generated-"));
  const project = join(directory, "project"), home = join(directory, "home");
  const resources: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const failures: unknown[] = [];
    for (const release of [...resources].reverse()) {
      try { await release(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, `Generated fixture cleanup is unconfirmed; retained ${directory}.`);
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  })();
  try {
    await Promise.all([mkdir(project), mkdir(home)]);
    await writeFile(join(project, "fixture.txt"), "generated original\n");
    const fixture = await fixtureProvider(options);
    resources.push(fixture.close);
    const terminalSecrets = new Map<string, string>(), telemetrySecrets = new Map<string, string>();
    const terminalSlot = (id: string) => { if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(id)) throw new Error("Generated terminal credential must fit the explicit production secret-backend namespace."); return id; };
    const terminalVault = { read: async (id: string) => terminalSecrets.get(terminalSlot(id)) ?? null, write: async (id: string, value: string) => { terminalSecrets.set(terminalSlot(id), value); }, remove: async (id: string) => { terminalSecrets.delete(terminalSlot(id)); } };
    const program = options.platform?.terminal?.executable ? {} : { executable: process.execPath,
      args: ["-e", "process.stdin.resume();process.stdout.write('GENERATED_TERMINAL_READY\\n');"] };
    const platform: PlatformOptions = { ...options.platform, integrations: { ...options.platform?.integrations, program: options.platform?.integrations?.program ?? (async (executable, args, request) => {
      if (executable === "gh") throw new MoguriError("program_unavailable", "Generated fixture forbids personal GitHub authentication.");
      return runProgram(executable, args, request);
    }) }, github: { ...options.platform?.github, runProgram: options.platform?.github?.runProgram ?? (async (executable, args, request) => {
      if (executable === "gh") throw new MoguriError("program_unavailable", "Generated fixture has no GitHub account. Personal authentication is forbidden.");
      return runProgram(executable, args, request);
    }) }, terminal: { ...program, defaultRoot: home, ...options.platform?.terminal, vault: options.platform?.terminal?.vault ?? terminalVault },
      telemetry: { vault: options.platform?.telemetry?.vault ?? { read: async (id: string) => telemetrySecrets.get(id) ?? null,
        write: async (id: string, value: string) => { telemetrySecrets.set(id, value); }, remove: async (id: string) => { telemetrySecrets.delete(id); } } } };
    // A generated virtual disk stays mounted after the service stops (by design), so the fixture unmounts it before removing its folder.
    resources.push(async () => {
      const mount = join(directory, "state", "virtual-disk", "volume");
      if (!hdiutilDriver.mounted(mount)) return;
      await hdiutilDriver.detach(mount, AbortSignal.timeout(120_000)).catch(() => runProgram("/usr/bin/hdiutil", ["detach", "-force", mount], { cwd: "/", signal: AbortSignal.timeout(60_000), label: "Generated virtual disk cleanup" }));
    });
    const service = await startService({ stateDir: join(directory, "state"), provider: fixture.provider, workerPath: options.workerPath, platform, retentionKey: GENERATED_RETENTION_KEY, virtualDisk: options.virtualDisk,
      // Generated services never bind the fixed phone gateway port.
      phone: options.phone ?? { port: 0 } });
    let restoreControlsJournal = () => {}, restoreJournal = () => {}, restoreSnapshot = () => {}, restoreCheckpoints = () => {};
    resources.push(async () => {
      try { await service.close(); } finally { restoreJournal(); restoreControlsJournal(); restoreCheckpoints(); restoreSnapshot(); }
    });
    // Generated Node fixtures are not Linux product supervision or release qualification.
    if (options.nodePrimitives !== false) restoreSnapshot = generatedNodeSupervision(service);
    if (options.legacyTurnCheckpointJournal || options.legacyCandidateJournal || options.legacySessionControlsJournal) restoreCheckpoints = legacyCheckpointJournal(service.store);
    restoreControlsJournal = options.legacySessionControlsJournal ? legacySessionControlsJournal(service.store) : () => {};
    restoreJournal = options.legacyCandidateJournal ? legacyCandidateJournal(service.store) : () => {};
    const projectResult = await service.controller.dispatch(envelope({ type: "project.add", path: project }));
    const sessionResult = await service.controller.dispatch(envelope({ type: "session.create", projectId: projectResult.id!, title: "New session" }));
    const sessionId = sessionResult.id!;
    const session = () => {
      const value = service.controller.snapshot().sessions.find((session) => session.id === sessionId)!;
      if (!value?.projectId) throw new Error("The generated bound fixture session is missing.");
      return { ...value, projectId: value.projectId };
    };
    const configure = async () => service.controller.dispatch(envelope({
      type: "session.configure", sessionId, expectedRevision: session().revision, controls: { ...session().controls, modelId: fixture.modelId },
    }));
    const send = async (text: string, delivery: "queue" | "steer" | "interrupt" = "queue") => {
      await service.controller.dispatch(envelope({ type: "draft.save", sessionId, expectedRevision: session().draft.revision, text, attachments: session().draft.attachments }));
      return service.controller.dispatch(envelope({ type: "message.send", sessionId, expectedRevision: session().draft.revision, delivery }));
    };
    return {
      ...fixture, directory, project, home: options.platform?.terminal?.defaultRoot ?? home, service, sessionId, session, configure, send, retentionKey: GENERATED_RETENTION_KEY, terminalVault: options.platform?.terminal?.vault ?? terminalVault,
      endLegacyCheckpointJournal: () => { restoreCheckpoints(); restoreCheckpoints = () => {}; },
      approve: async (allow = true) => {
        const approval = await waitFor(() => session().pendingApproval);
        return service.controller.dispatch(envelope({ type: "approval.respond", sessionId, approvalId: approval.id, allow }));
      },
      // Whole turns, including real SSH round trips, can outlast the default deadline on shared CI runners.
      terminal: async () => waitFor<Session>(() => { const current = session(); return !current.turnId && ["completed", "stopped", "partial", "failed"].includes(current.status) ? current : false; }, 30_000),
      close,
    };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Generated fixture setup and owned cleanup both failed."); }
    throw error;
  }
}
