import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Value } from "typebox/value";
import { AgentApprovalReplySchema, type AgentApprovalReply, type ClaudeWorkerStart } from "./agent-harness-protocol.ts";
import { failPending, HarnessProcess, request, send, serveWorker, type Outcome } from "./agent-worker-runtime.ts";
import { CLAUDE_HOOK_ID, CLAUDE_PERMISSION_PROMPTS, ClaudeStreamNormalizer, claudeFlagSettings, claudeMcpServers, claudePinned, claudeStreamArgs, claudeTitleArgs, claudeTitleResult, claudeUserMessage, preToolUseAsk } from "./claude-agent-stream.ts";
import { ClaudeTurnInput } from "./claude-turn-input.ts";
import { HarnessSessionServer, runSessionTool, stopSessionTools, type SessionToolCommand } from "./harness-session-server.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { hostProgram } from "./windows-programs.ts";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const approvalRequests = new Set<string>();
const claude = new HarnessProcess("Claude Code");
let stopRequested = false;
let interrupt: (() => Promise<void>) | undefined;
const escalations: ReturnType<typeof setTimeout>[] = [];
let approvals: Promise<unknown> = Promise.resolve();
function approve(normalizer: ClaudeStreamNormalizer, name: string, input: Json, toolUseId: string): Promise<AgentApprovalReply> {
  const decide = async (): Promise<AgentApprovalReply> => {
    if (stopRequested) return { allow: false, message: "The Moguri turn is stopping. No tool was approved." };
    const requestId = randomUUID(), callId = toolUseId.slice(0, 256) || randomUUID();
    approvalRequests.add(requestId);
    const reply = await request({ kind: "agent.approval", requestId, stepId: normalizer.stepFor(toolUseId),
      call: { id: callId, name: name.slice(0, 256), arguments: input } }).finally(() => approvalRequests.delete(requestId));
    const decision: AgentApprovalReply = reply.error || !Value.Check(AgentApprovalReplySchema, reply.value) ?
      { allow: false, message: reply.error ?? "Moguri did not authorize this tool call." } : reply.value;
    const prompt = CLAUDE_PERMISSION_PROMPTS.get(name);
    if (prompt) send({ kind: "agent.tool_result", callId, isError: !decision.allow,
      text: decision.allow ? `Moguri allowed ${prompt(input)}. Its effects belong to the command that asked for it.` : decision.message });
    return decision;
  };
  const next = approvals.then(decide, decide);
  approvals = next.catch(() => {});
  return next;
}
const permission = (decision: AgentApprovalReply, input: Json) => decision.allow ? { behavior: "allow" as const, updatedInput: input } :
  { behavior: "deny" as const, message: decision.message, interrupt: stopRequested };

async function runStreamJson(start: ClaudeWorkerStart, normalizer: ClaudeStreamNormalizer, tools: SessionToolCommand | null): Promise<void> {
  const proc = claude.spawn(start.executable, claudeStreamArgs(start, tools), start.root, start.environment);
  const write = (value: unknown) => { if (proc.stdin?.writable) proc.stdin.write(`${JSON.stringify(value)}\n`); };
  const controls = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let counter = 0;
  const control = (body: Json) => new Promise<unknown>((resolve, reject) => {
    const id = `moguri_${++counter}`; controls.set(id, { resolve, reject });
    write({ type: "control_request", request_id: id, request: body });
  });
  interrupt = async () => { await control({ subtype: "interrupt" }); };
  const finished = Promise.withResolvers<void>();
  const input = new ClaudeTurnInput(finished.resolve);
  const exit = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  proc.once("error", (error) => finished.reject(error));
  const answer = async (message: Json) => {
    const body = isObject(message.request) ? message.request : {}, id = message.request_id;
    let response: Json;
    try {
      if (body.subtype === "can_use_tool" && typeof body.tool_name === "string") {
        const input = isObject(body.input) ? body.input : {};
        response = permission(await approve(normalizer, body.tool_name, input, typeof body.tool_use_id === "string" ? body.tool_use_id : randomUUID()), input);
      } else if (body.subtype === "hook_callback" && body.callback_id === CLAUDE_HOOK_ID) response = preToolUseAsk();
      else throw new Error(`Moguri does not serve the ${String(body.subtype)} control request.`);
      write({ type: "control_response", response: { subtype: "success", request_id: id, response } });
    } catch (error) {
      write({ type: "control_response", response: { subtype: "error", request_id: id, error: error instanceof Error ? error.message : "Control request failed." } });
    }
  };
  createInterface({ input: proc.stdout! }).on("line", (line) => {
    if (!line.trim()) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { console.error("Claude Code emitted a non-JSON stream line; it was ignored."); return; }
    if (!isObject(message)) return;
    if (message.type === "control_response" && isObject(message.response) && typeof message.response.request_id === "string") {
      const waiter = controls.get(message.response.request_id);
      controls.delete(message.response.request_id);
      if (message.response.subtype === "error") waiter?.reject(new Error(typeof message.response.error === "string" ? message.response.error : "Claude Code rejected a control request."));
      else waiter?.resolve(message.response.response);
      return;
    }
    if (message.type === "control_request") { void answer(message); return; }
    if (message.type === "control_cancel_request" || message.type === "keep_alive") return;
    try { normalizer.handle(message); } catch (error) { finished.reject(error); return; }
    input.handle(message);
  });
  await Promise.race([control({ subtype: "initialize", hooks: { PreToolUse: [{ matcher: null, hookCallbackIds: [CLAUDE_HOOK_ID] }] } }),
    exit.then(() => { throw new Error("Claude Code exited during initialization."); })]);
  write(claudeUserMessage(start));
  try { await Promise.race([finished.promise, exit]); } finally { input.clear(); }
  proc.stdin?.end();
  for (const waiter of controls.values()) waiter.reject(new Error("Claude Code stream ended."));
}

async function runSdk(start: ClaudeWorkerStart, normalizer: ClaudeStreamNormalizer, tools: SessionToolCommand | null): Promise<void> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const input = Promise.withResolvers<void>(), turn = new ClaudeTurnInput(input.resolve);
  async function* prompt() { yield claudeUserMessage(start) as never; await input.promise; }
  const settings = claudeFlagSettings(start);
  const session = query({ prompt: prompt(), options: {
    // Delivery over stdin needs Claude Code 2.1.326 (servers) or 2.1.327 (settings), and Moguri supports older installs. Neither value holds a secret.
    mcpServersDelivery: "argv", settingsDelivery: "argv", ...(settings ? { settings } : {}),
    pathToClaudeCodeExecutable: start.executable, cwd: start.root, env: start.environment, model: start.model,
    permissionMode: start.readOnly ? "plan" : "default", settingSources: ["user", "project", "local"], disallowedTools: ["AskUserQuestion"],
    includePartialMessages: true, systemPrompt: { type: "preset", preset: "claude_code", append: start.appendSystemPrompt },
    ...(tools ? { mcpServers: claudeMcpServers(tools) } : {}), ...(start.extraRoots?.length ? { additionalDirectories: start.extraRoots } : {}),
    ...(start.forkFrom ? { resume: start.forkFrom, forkSession: true } : start.resume ? { resume: start.nativeSessionId } : { sessionId: start.nativeSessionId }),
    canUseTool: async (name, value, options) => permission(await approve(normalizer, name, value, options.toolUseID), value),
    hooks: { PreToolUse: [{ hooks: [async () => preToolUseAsk()] }] },
    spawnClaudeCodeProcess: (options) => claude.spawn(options.command, options.args, options.cwd ?? start.root, options.env) as never,
    stderr: (data) => { claude.stderrTail = (claude.stderrTail + data).slice(-4096); },
  } });
  interrupt = async () => { await session.interrupt(); };
  try {
    for await (const message of session) {
      normalizer.handle(message);
      turn.handle(message);
    }
  } finally { turn.clear(); input.resolve(); }
}

let titleProcess: ChildProcess | undefined;
/** How long the first turn waits for its chat title before starting work; a slower title still applies when it arrives. */
const TITLE_FIRST_WAIT_MS = 20_000;
/** The chat title from one separate tool-less call of the same model. Failures only log; the chat keeps its factory title. */
function nameChat(start: ClaudeWorkerStart): Promise<void> {
  if (!start.title) return Promise.resolve();
  const title = start.title;
  return new Promise<void>((resolve) => {
    let output = "", stderr = "";
    const program = hostProgram(start.executable, claudeTitleArgs({ ...start, title }));
    const child = spawn(program.command, program.args, { cwd: start.root, env: start.environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, windowsVerbatimArguments: program.windowsVerbatimArguments });
    titleProcess = child;
    const timer = setTimeout(() => child.kill("SIGTERM"), 60_000);
    child.stdout?.on("data", (chunk: Buffer) => { if (output.length < 256 * 1024) output += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-1024); });
    child.once("error", (error) => { clearTimeout(timer); console.error(`Claude Code chat naming could not start (${error.message}); the factory title was kept.`); resolve(); });
    child.once("close", (code) => {
      clearTimeout(timer); titleProcess = undefined;
      const result = code === 0 && !stopRequested ? claudeTitleResult(output) : null;
      if (result) send({ kind: "agent.title", ...result });
      else if (!stopRequested) console.error(`Claude Code chat naming returned no valid title (exit ${code ?? "signal"}); the factory title was kept.${stderr.trim() ? ` stderr: ${stderr.trim()}` : ""}`);
      resolve();
    });
    child.stdin?.end(title.prompt);
  });
}
async function run(start: ClaudeWorkerStart): Promise<void> {
  const normalizer = new ClaudeStreamNormalizer(start.nativeSessionId, send, start.forkFrom, claudePinned(start.model));
  let outcome: Outcome = "failed", diagnostic: string | null = null;
  // The chat is renamed before Claude Code starts on the request; a slow naming call keeps running alongside the turn.
  const naming = nameChat(start);
  let waited: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([naming, new Promise((resolve) => { waited = setTimeout(resolve, TITLE_FIRST_WAIT_MS); })]);
  clearTimeout(waited);
  // Claude Code asks for approval itself before it calls the tool, so each call consumes that exact grant.
  const tools = await HarnessSessionServer.open(start, (tool, input) => runSessionTool(tool, input));
  try {
    if (stopRequested) throw new Error("Stopped before Claude Code started.");
    if (start.transport === "sdk") await runSdk(start, normalizer, tools?.command ?? null);
    else await runStreamJson(start, normalizer, tools?.command ?? null);
    const result = normalizer.result;
    if (result) {
      if (normalizer.limit && !stopRequested) send({ kind: "agent.limit", ...normalizer.limit });
      send({ kind: "agent.result", ...result, outcome: stopRequested && result.outcome !== "completed" ? "stopped" : result.outcome });
      outcome = stopRequested && result.outcome !== "completed" ? "stopped" : result.outcome; diagnostic = result.diagnostic;
    } else {
      outcome = stopRequested ? "stopped" : "failed";
      diagnostic = stopRequested ? "Stopped before Claude Code reported a result." :
        `Claude Code ended without a result (exit ${claude.child?.exitCode ?? claude.child?.signalCode ?? "unknown"}). Run \`claude\` in a terminal to check its configuration; nothing was retried.`;
    }
  } catch (error) {
    outcome = stopRequested ? "stopped" : normalizer.initialized ? "partial" : "failed";
    diagnostic = error instanceof Error ? error.message.slice(0, 2000) : "Claude Agent worker failed.";
  }
  await Promise.race([naming, new Promise((resolve) => setTimeout(resolve, 15_000))]);
  titleProcess?.kill("SIGTERM");
  await tools?.close();
  await claude.finish(outcome, diagnostic, escalations);
}
function stop(): void {
  if (stopRequested) return;
  stopRequested = true; send({ kind: "ack" });
  titleProcess?.kill("SIGTERM");
  failPending(approvalRequests, "The Moguri turn is stopping. No tool was approved.");
  stopSessionTools();
  void interrupt?.().catch(() => {});
  escalations.push(setTimeout(() => claude.signal("SIGTERM"), 2500), setTimeout(() => claude.signal("SIGKILL"), 3500));
}
serveWorker(claude, (message) => {
  if (message.kind !== "claude.start") return false;
  void run(message); return true;
}, stop);
