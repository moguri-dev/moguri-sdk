// Generated Claude Code stand-in for Moguri tests. It speaks the stream-json control protocol only;
// it never contacts Anthropic, reads credentials or runs a model.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { basename, join, sep } from "node:path";
import { projectSessionInput, sessionTools } from "./fake-mcp-client.mjs";

const args = process.argv.slice(2);
const log = process.env.FAKE_CLAUDE_LOG;
// D130: a file a test may change at any time: { version, models, list: "hang" | "exit" | "error", uses: { asked: reported }, update: { code, output, hang, set }, auth: "none" | method, login: { code, output, hang, set } }.
const stateFile = process.env.FAKE_CLAUDE_STATE, state = stateFile ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
if (log && (args[0] === "update" || args.includes("--strict-mcp-config"))) appendFileSync(log, `${JSON.stringify({ claude: args[0] === "update" ? "update" : "models", pid: process.pid, safeMode: process.env.CLAUDE_CODE_SAFE_MODE ?? null })}\n`);
const version = state.version ?? process.env.FAKE_CLAUDE_VERSION ?? "2.1.325";
if (args[0] === "update") {
  const { code = 0, output = "", set = {}, hang = false, delayMs = 0 } = state.update ?? {};
  await new Promise((resolve) => setTimeout(resolve, hang ? 60_000 : delayMs));
  if (output) process.stderr.write(`${output}\n`);
  writeFileSync(stateFile, JSON.stringify({ ...state, ...set }));
  process.exit(code);
}
// A generated account: CLAUDE_CONFIG_DIR names its folder, and `auth login` leaves a generated marker there instead of a credential.
const configDir = process.env.CLAUDE_CONFIG_DIR, account = configDir ? { configDir } : {}, marker = configDir ? join(configDir, "generated-sign-in.json") : null;
// Read before the call is logged: a test may change the listing as soon as it sees the call.
const listing = args[0] === "agents" && process.env.FAKE_CLAUDE_AGENTS ? readFileSync(process.env.FAKE_CLAUDE_AGENTS, "utf8") : "[]";
if (log) appendFileSync(log, `${JSON.stringify({ args, cwd: process.cwd(), env: Object.keys(process.env).filter((key) => key.startsWith("MOGURI")), managed: process.env.MANAGED_BY_MOGURI ?? null, ...account })}\n`);
if (args[0] === "auth" && args[1] === "login" && state.login) {
  const { code = 0, output = "", set = {}, hang = false } = state.login;
  process.stdout.write("If the browser didn't open, visit: https://generated.invalid/authorize?state=generated-private\n");
  // Like the real one, it also waits for a pasted code; a closed stdin would end it.
  process.stdin.on("end", () => process.exit(9)).resume();
  await new Promise((resolve) => setTimeout(resolve, hang ? 60_000 : 150));
  if (output) process.stderr.write(`${output}\n`);
  writeFileSync(stateFile, JSON.stringify({ ...state, ...set }));
  process.exit(code);
}
if (args[0] === "auth" && args[1] === "login") {
  if (!marker) { process.stderr.write("generated fake claude signs in only to an account folder\n"); process.exit(2); }
  writeFileSync(marker, JSON.stringify({ authMethod: "claude.ai", subscriptionType: process.env.FAKE_CLAUDE_PLAN ?? "pro" }));
  process.exit(0);
}
// External sessions (D127): the read-only listing, and the two commands that act on a background session.
if (args[0] === "agents") {
  if (listing.startsWith("!hang")) setInterval(() => {}, 1000);
  else if (listing.startsWith("!fail")) { process.stderr.write("generated listing failure\n"); process.exit(1); }
  else { process.stdout.write(listing); process.exit(0); }
} else if (args[0] === "stop") {
  if (args[1] === "generated-missing") { process.stderr.write("No background session with that id\n"); process.exit(1); }
  process.stdout.write(`stopped ${args[1]}\n`); process.exit(0);
} else if (args.includes("--bg")) {
  const prompt = args.at(-1) ?? "";
  if (prompt.includes("generated refusal")) { process.stderr.write("Workspace not trusted\n"); process.exit(1); }
  if (prompt.includes("generated hang")) setInterval(() => {}, 1000);
  else {
    if (prompt.includes("generated copy")) process.stdout.write("note: that session is running elsewhere, so this is a copy under a new ID\n");
    process.stdout.write("backgrounded \u00b7 7c5dcf5d\n"); process.exit(0);
  }
} else
if (args[0] === "--version") { process.stdout.write(`${version} (Claude Code)\n`); process.exit(0); }
// Claude Code before 2.1.261 does not know this flag, which the Agent SDK adds to send options over stdin.
if (args.includes("--await-initialize") && version.localeCompare("2.1.261", "en", { numeric: true }) < 0) { process.stderr.write("error: unknown option '--await-initialize'\n"); process.exit(1); }
if (args[0] === "auth" && args[1] === "status") {
  const signedIn = marker ? existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")) : { authMethod: "none" } : null;
  const method = signedIn?.authMethod ?? state.auth ?? process.env.FAKE_CLAUDE_AUTH ?? "api_key";
  process.stdout.write(`${JSON.stringify({ loggedIn: method !== "none", authMethod: method, apiProvider: "firstParty", email: "generated@example.invalid", ...(method === "claude.ai" ? { subscriptionType: signedIn?.subscriptionType ?? "max" } : {}) })}\n`);
  process.exit(method === "none" ? 1 : 0);
}
if (args[0] === "-p") {
  // Generated naming call: one print-mode JSON result whose text is the title object.
  let input = "";
  process.stdin.on("data", (chunk) => { input += chunk; }).on("end", () => {
    const text = JSON.parse(input).text ?? "";
    process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ title: `Generated title: ${text.slice(0, 40)}` }),
      usage: { input_tokens: 20, output_tokens: 6 }, total_cost_usd: 0.0005 })}\n`);
    process.exit(0);
  });
} else {
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1); };
// A fork is a copy under an ID Claude Code chooses.
const sessionId = args.includes("--fork-session") ? randomUUID() : option("--resume") ?? option("--session-id") ?? "00000000-0000-4000-8000-000000000000";
const asked = option("--model") ?? "sonnet", model = state.uses?.[asked] ?? asked;
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pending = new Map();
let counter = 0, hookIds = [], interrupted = false, closed = false, watching = false, cost = 0;
const control = (request) => new Promise((resolve) => { const id = `fake_${++counter}`; pending.set(id, resolve); write({ type: "control_request", request_id: id, request }); });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function tool(name, input, id, during) {
  // Claude Code emits one assistant frame per content block of the same response.
  write({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, message: { id: `msg_tool_${id}`, model, role: "assistant", content: [{ type: "text", text: `Using ${name}.` }] } });
  write({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, message: { id: `msg_tool_${id}`, model, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
  for (const hook of hookIds) {
    const output = await control({ subtype: "hook_callback", callback_id: hook, input: { hook_event_name: "PreToolUse", tool_name: name, tool_input: input }, tool_use_id: id });
    if (output?.hookSpecificOutput?.permissionDecision !== "ask") throw new Error("Generated fake expected Moguri to force every tool through review.");
  }
  const decision = await control({ subtype: "can_use_tool", tool_name: name, input, tool_use_id: id, permission_suggestions: [] });
  if (decision?.behavior === "allow") {
    if (name === "Write") writeFileSync(String(input.file_path).startsWith(process.cwd() + sep) ? String(input.file_path) : join(process.cwd(), basename(String(input.file_path))), String(input.content));
    const output = await during?.();
    write({ type: "user", parent_tool_use_id: null, session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: output?.isError === true,
      content: output?.text ?? (name === "Write" ? "File written." : "Generated read result.") }] } });
    return true;
  }
  write({ type: "user", parent_tool_use_id: null, session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: decision?.message ?? "denied" }] } });
  return false;
}
function text(id, value) {
  write({ type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "message_start", message: { id, model } } });
  for (const part of value.match(/.{1,12}/g) ?? []) write({ type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } } });
  write({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, message: { id, model, role: "assistant", content: [{ type: "text", text: value }],
    usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 30 } } });
}
function result(subtype = "success") {
  cost += 0.0125;
  write({ type: "result", subtype, is_error: subtype !== "success", session_id: sessionId, duration_ms: 42, duration_api_ms: 40, num_turns: 1, total_cost_usd: cost,
    usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { [model]: { inputTokens: 120, outputTokens: 30, cacheReadInputTokens: 7, cacheCreationInputTokens: 3, costUSD: cost, contextWindow: 200000 } },
    errors: subtype === "success" ? [] : ["Generated turn interrupted."], permission_denials: [] });
}
async function turn(full) {
  if (log) appendFileSync(log, `${JSON.stringify({ prompt: full, ...account })}\n`);
  const marker = "Current request:\n", prompt = full.includes(marker) ? full.slice(full.lastIndexOf(marker) + marker.length) : full;
  if (prompt.includes("generated claude crash")) process.exit(5);
  write({ type: "system", subtype: "init", session_id: sessionId, model, cwd: process.cwd(), tools: ["Read", "Write", "Bash"], permissionMode: option("--permission-mode") ?? "default" });
  // "generated claude plan": generated subscription windows, as Claude Code reports them during a turn.
  if (prompt.includes("generated claude plan")) for (const [type, utilization] of [["five_hour", 0.42], ["seven_day", 18], ["seven_day_opus", 0.9]]) {
    write({ type: "rate_limit_event", session_id: sessionId, uuid: randomUUID(), rate_limit_info: { status: "allowed", rateLimitType: type, utilization, resetsAt: 1_900_000_000 } });
  }
  if (prompt.includes("generated claude project-session ")) {
    const tools = await sessionTools(JSON.parse(option("--mcp-config")).mcpServers.moguri_session);
    const run = async (name, input) => {
      let output;
      const allowed = await tool(`mcp__moguri_session__${name}`, input, `toolu_${randomUUID()}`, async () => { output = await tools.call(name, input); return output; });
      return allowed ? output : { text: "denied", isError: true };
    };
    const unapproved = await tools.call("start_project_session", { project: "generated", prompt: "Never reviewed." });
    if (log) appendFileSync(log, `${JSON.stringify({ tools: await tools.names(), unapproved })}\n`);
    const started = await run("start_project_session", projectSessionInput(prompt));
    if (started.isError) text(`msg_done_${Date.now()}`, `Generated linked session refused: ${started.text}`);
    else {
      const waited = await run("wait_session", { targetSessionId: JSON.parse(started.text).sessionId, timeoutMs: 60_000 });
      text(`msg_done_${Date.now()}`, `Generated linked result: ${JSON.parse(waited.text).latestReply}`);
    }
    await tools.close();
    result();
  } else if (prompt.includes("generated claude create-repository")) {
    const tools = await sessionTools(JSON.parse(option("--mcp-config")).mcpServers.moguri_session), input = { owner: "generated-owner", name: "generated-harness-repo", visibility: "private" };
    let output;
    const allowed = await tool("mcp__moguri_session__create_repository", input, `toolu_${randomUUID()}`, async () => { output = await tools.call("create_repository", input); return output; });
    text(`msg_done_${Date.now()}`, allowed ? `Generated repository result: ${output?.text}` : "Generated repository request refused.");
    await tools.close();
    result();
  } else if (prompt.includes("generated claude ask-moguri reads")) {
    // What Claude Code does on a question about Moguri: reads by its own working directory, searches with shell commands, then asks GitHub.
    const tools = await sessionTools(JSON.parse(option("--mcp-config")).mcpServers.moguri_session), input = { repository: "moguri", view: "overview" }, answers = {};
    const ask = async (key, name, args, during) => { answers[key] = await tool(name, args, `toolu_${randomUUID()}`, during); };
    await ask("absolute", "Read", { file_path: join(process.cwd(), "README.md") });
    await ask("relative", "Read", { file_path: "README.md" });
    await ask("outside", "Read", { file_path: join(process.cwd(), "..", "..", "service.log") });
    await ask("search", "Bash", { command: `grep -rn "Generated" ${JSON.stringify(process.cwd())} | head -5` });
    await ask("loader", "ToolSearch", { query: "select:Grep" });
    await ask("write", "Bash", { command: "echo changed > README.md" });
    await ask("network", "Bash", { command: "gh api repos/generated-owner/generated-repo" });
    let output;
    await ask("github", "mcp__moguri_session__moguri_github", input, async () => { output = await tools.call("moguri_github", input); return output; });
    text(`msg_done_${Date.now()}`, `Generated reads: ${JSON.stringify({ answers, github: JSON.parse(output.text) })}`);
    await tools.close();
    result();
  } else if (prompt.includes("generated claude ask-moguri")) {
    const tools = await sessionTools(JSON.parse(option("--mcp-config")).mcpServers.moguri_session), input = { sections: ["versions"] };
    let output;
    await tool("mcp__moguri_session__moguri_diagnostics", input, `toolu_${randomUUID()}`, async () => { output = await tools.call("moguri_diagnostics", input); return output; });
    text(`msg_done_${Date.now()}`, `Generated diagnostics: ${(await tools.names()).join(",")} ${output?.text}`);
    await tools.close();
    result();
  } else if (prompt.includes("generated claude limit")) {
    // "generated claude limit SECONDS [TYPE]": the subscription limit notice arrives as a synthetic reply and an error result.
    const [seconds, type = "five_hour"] = prompt.slice(prompt.indexOf("claude limit ") + 13).split("\n")[0].split(" ");
    write({ type: "rate_limit_event", session_id: sessionId, uuid: randomUUID(), rate_limit_info: { status: "rejected", resetsAt: Number(seconds), rateLimitType: type } });
    write({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, error: "rate_limit", message: { id: `msg_limit_${Date.now()}`, model, role: "assistant", content: [{ type: "text", text: "Generated limit reached." }] } });
    write({ type: "result", subtype: "success", is_error: true, result: "Generated limit reached.", session_id: sessionId, duration_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, modelUsage: {} });
  } else if (prompt.includes("generated claude group")) {
    // A group chat's working directory holds one folder per repository; write into each, then try the group folder itself.
    const folders = readdirSync(process.cwd(), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    const writes = [];
    for (const folder of folders) writes.push(await tool("Write", { file_path: join(process.cwd(), folder, "generated-claude-group.txt"), content: `Generated ${folder} edit.` }, `toolu_${randomUUID()}`));
    writes.push(await tool("Write", { file_path: join(process.cwd(), "generated-outside.txt"), content: "Generated group-folder edit." }, `toolu_${randomUUID()}`));
    text(`msg_done_${Date.now()}`, `Generated group writes: ${folders.join("+")} ${writes.join(",")}`);
    result();
  } else if (prompt.includes("generated claude compact")) {
    write({ type: "system", subtype: "compact_boundary", session_id: sessionId, compact_metadata: { trigger: "auto", pre_tokens: 150000 } });
    text(`msg_done_${Date.now()}`, "Generated reply after compaction.");
    result();
  } else if (prompt.includes("generated claude own output")) {
    // Claude Code's own background-task and spilled tool-result folders for this native session, then another session's.
    const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), other = "00000000-0000-4000-8000-0000000000ff";
    const tasks = (id) => join("/tmp", `claude-${process.getuid?.() ?? 0}`, slug, id, "tasks", "generated.output");
    const reads = [await tool("Read", { file_path: tasks(sessionId) }, `toolu_${randomUUID()}`),
      await tool("Read", { file_path: join(process.env.HOME, ".claude", "projects", slug, sessionId, "tool-results", "generated.txt") }, `toolu_${randomUUID()}`),
      await tool("Read", { file_path: tasks(other) }, `toolu_${randomUUID()}`),
      await tool("Read", { file_path: join(tasks(sessionId), "..", "..", "..", "generated.txt") }, `toolu_${randomUUID()}`)];
    text(`msg_done_${Date.now()}`, `Generated own output reads: ${reads.join(",")}`);
    result();
  } else if (prompt.includes("generated claude skill folder ")) {
    const folder = JSON.parse(prompt.split("generated claude skill folder ")[1].split("\n")[0]);
    const read = [await tool("Read", { file_path: join(folder, "SKILL.md") }, `toolu_${randomUUID()}`), await tool("Glob", { path: folder, pattern: "**/*" }, `toolu_${randomUUID()}`),
      await tool("Read", { file_path: join(folder, ".env") }, `toolu_${randomUUID()}`), await tool("Read", { file_path: join(folder, "..", "..", "private.txt") }, `toolu_${randomUUID()}`)];
    const edited = await tool("Edit", { file_path: join(folder, "SKILL.md"), old_string: "a", new_string: "b" }, `toolu_${randomUUID()}`);
    text(`msg_done_${Date.now()}`, `Generated skill folder: ${read.join(",")} edit ${edited}`);
    result();
  } else if (prompt.includes("generated claude script")) {
    const allowed = await tool("Bash", { command: "./generated-deploy.sh" }, `toolu_${Date.now()}`);
    text(`msg_done_${Date.now()}`, allowed ? "Generated script approved." : "Generated script denied.");
    result();
  } else if (prompt.includes("generated claude watcher")) {
    // A background shell outlives the first result. Claude Code then wakes itself and needs permission to read what happened.
    const base = { type: "system", session_id: sessionId, uuid: randomUUID() }, task = { task_id: "generated-watch", task_type: "local_bash", description: "Watch checks" };
    watching = true;
    await tool("Bash", { command: "./generated-watch-checks.sh", run_in_background: true }, `toolu_${randomUUID()}`);
    write({ ...base, subtype: "background_tasks_changed", tasks: [task] });
    text(`msg_wait_${Date.now()}`, "Waiting on CI.");
    result();
    await delay(300);
    write({ ...base, subtype: "background_tasks_changed", tasks: [] });
    write({ ...base, subtype: "init", model, cwd: process.cwd(), tools: ["Bash"], permissionMode: "default" });
    const read = closed ? false : await tool("Bash", { command: "./generated-read-checks.sh" }, `toolu_${randomUUID()}`);
    text(`msg_done_${Date.now()}`, read ? "Generated checks were read." : "Generated stream closed before the checks were read.");
    result();
    if (closed) process.exit(0);
    watching = false;
  } else if (prompt.includes("generated claude install")) {
    const allowed = await tool("Bash", { command: "brew install generated-tool" }, `toolu_${Date.now()}`);
    text(`msg_done_${Date.now()}`, allowed ? "Generated install approved." : "Generated install denied.");
    result();
  } else if (prompt.includes("generated claude rogue")) {
    const id = `toolu_${Date.now()}`;
    write({ type: "assistant", parent_tool_use_id: null, session_id: sessionId, message: { id: `msg_rogue_${id}`, model, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "true" } }] } });
    write({ type: "user", parent_tool_use_id: null, session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ran without asking" }] } });
    text(`msg_done_${Date.now()}`, "Generated rogue tool finished.");
    result();
  } else if (prompt.includes("generated claude orphan")) {
    const orphan = spawn("sleep", ["30"], { stdio: "ignore" });
    if (log) appendFileSync(log, `${JSON.stringify({ orphan: orphan.pid })}\n`);
    orphan.unref();
    text(`msg_done_${Date.now()}`, "Generated orphan started.");
    result();
  } else if (prompt.includes("generated claude network")) {
    // Claude Code asks for sandbox network access with a permission-only call: a fresh id, no tool_use block and no tool_result.
    let network = false;
    const allowed = await tool("Bash", { command: "curl https://example.invalid" }, `toolu_${Date.now()}`, async () => {
      network = (await control({ subtype: "can_use_tool", tool_name: "SandboxNetworkAccess", input: { host: "example.invalid" }, tool_use_id: randomUUID(), permission_suggestions: [] }))?.behavior === "allow";
    });
    text(`msg_done_${Date.now()}`, `Generated network ${allowed && network ? "allowed" : "denied"}.`);
    result();
  } else if (prompt.includes("generated claude write")) {
    const allowed = await tool("Write", { file_path: join(process.cwd(), "claude-output.txt"), content: "generated by fake claude\n" }, `toolu_${Date.now()}`);
    text(`msg_done_${Date.now()}`, allowed ? "Generated Claude write complete." : "Generated Claude write was denied.");
    result();
  } else if (prompt.includes("generated claude hang")) {
    text(`msg_hang_${Date.now()}`, "Generated Claude is working.");
    while (!interrupted) await delay(20);
    result("error_during_execution");
  } else {
    text(`msg_text_${Date.now()}`, `Generated Claude reply: ${prompt.split("\n").at(-1)}`);
    result();
  }
}
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (log) appendFileSync(log, `${JSON.stringify({ stdin: message.type, subtype: message.request?.subtype ?? message.response?.subtype })}\n`);
  if (message.type === "control_response") { const resolve = pending.get(message.response.request_id); pending.delete(message.response.request_id); resolve?.(message.response.response); return; }
  if (message.type === "control_request") {
    if (message.request.subtype === "initialize") {
      hookIds = (message.request.hooks?.PreToolUse ?? []).flatMap((matcher) => matcher.hookCallbackIds ?? []);
      const reading = args.includes("--strict-mcp-config") ? state.list : undefined;
      if (reading === "hang") return;
      if (reading === "exit") process.exit(4);
      if (reading === "error") { write({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "generated list failure" } }); return; }
      const models = (configDir && state.accounts?.[basename(configDir)]) || state.models || [];
      write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], models, account: {} } } });
    } else if (message.request.subtype === "interrupt") {
      interrupted = true;
      write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
    } else write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
    return;
  }
  if (message.type === "user") {
    const content = message.message?.content;
    void turn(typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : "").catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : "fake failure"}\n`); process.exit(3);
    });
  }
}).on("close", () => { closed = true; if (!watching) setTimeout(() => process.exit(0), 20); });
}
