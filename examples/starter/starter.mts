// A minimal Moguri agent in one file: it embeds a private Moguri runtime, opens a Git repository, streams a model's answer,
// asks you before any file is written, shows the proposed diff, and lets Ctrl+C cancel the running turn.
// Copy this folder into your own project and change it. It uses only supported @moguri-dev/sdk exports.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { Approval, LocalEndpoint, UserQuestion } from "@moguri-dev/sdk";
import { connectMoguri, createRuntime } from "@moguri-dev/sdk/node";
import { DEMO_FILE, DEMO_PROMPTS, startDemoModel } from "./demo-model.mts";

const USAGE = `Usage:
  node starter.mts --demo
  node starter.mts --base-url <url> --model <id> [--context-window <tokens>] [--repo <path>]

Options:
  --demo                     Use the bundled scripted model in a disposable repository. Needs no account, key or network.
  --base-url <url>           An OpenAI-compatible endpoint, for example http://127.0.0.1:11434/v1
  --model <id>               The model to use at that endpoint
  --context-window <tokens>  The context the endpoint gives that model (default 32768, minimum 8192)
  --repo <path>              Work in this Git repository. Without it the starter makes a disposable one.
  -h, --help                 Show this help

While a turn runs, Ctrl+C cancels it. At a prompt, Ctrl+C or an empty line exits.`;

function usageError(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}
function options() {
  try {
    return parseArgs({ options: {
      demo: { type: "boolean", default: false }, "base-url": { type: "string" }, model: { type: "string" },
      "context-window": { type: "string", default: "32768" }, repo: { type: "string" }, help: { type: "boolean", short: "h", default: false },
    } }).values;
  } catch (error) { return usageError(error instanceof Error ? error.message : String(error)); }
}
const args = options();
if (args.help) { console.log(USAGE); process.exit(0); }
if (args.demo ? args["base-url"] || args.model || args.repo : !args["base-url"] || !args.model) {
  usageError(args.demo ? "--demo uses its own model and repository; drop the other options." : "Pass --demo, or both --base-url and --model.");
}
const contextWindow = Number(args["context-window"]);
if (!Number.isSafeInteger(contextWindow) || contextWindow < 8192) usageError("--context-window must be a whole number of at least 8192.");
try { execFileSync("git", ["--version"], { stdio: "ignore" }); }
catch { console.error("Moguri sessions work in Git repositories, and git was not found on PATH. Install Git, then run the starter again."); process.exit(1); }

// Everything the starter creates lives in one private folder that is removed on exit.
const work = await realpath(await mkdtemp(join(tmpdir(), "moguri-starter-")));
const stateDir = join(work, "state");
const cleanup: (() => Promise<unknown> | void)[] = [() => rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })];

async function disposableRepository(): Promise<string> {
  const repo = join(work, "repo");
  const git = (...command: string[]) => execFileSync("git", command, { cwd: repo, stdio: "ignore" });
  await mkdir(repo);
  await writeFile(join(repo, DEMO_FILE), "Hello from the Moguri starter.\n");
  git("init", "--quiet", "--initial-branch=main");
  git("add", ".");
  git("-c", "user.name=Moguri starter", "-c", "user.email=starter@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Start");
  return repo;
}

// Ctrl+C cancels the turn while one runs and leaves otherwise. `interrupt` is replaced while a turn runs.
let interrupt = () => { void finish(130); };
let finishing: Promise<never> | undefined;
function finish(code: number): Promise<never> {
  return finishing ??= (async () => {
    for (const step of cleanup.reverse()) {
      try { await step(); } catch (error) { console.error("Cleanup failed:", error instanceof Error ? error.message : error); code ||= 1; }
    }
    process.exit(code);
  })();
}

// One terminal reader for the whole run. While it is open, Ctrl+C arrives here as a key press. Without it the terminal would
// signal every process of the embedded runtime, and the turn would end as a crashed worker instead of a clean stop.
const terminal = createInterface({ input: process.stdin, output: process.stdout });
let inputEnded = false, abandon = () => {};
cleanup.push(() => terminal.close());
terminal.on("SIGINT", () => { abandon(); interrupt(); });
terminal.once("close", () => { inputEnded = true; abandon(); });
process.on("SIGINT", () => interrupt()); // `kill -INT`, or input that is not a terminal

/** Asks one question. Ctrl+C or the end of input answers with an empty line. */
function ask(question: string): Promise<string> {
  if (inputEnded) { console.log(`${question}(no input left)`); return Promise.resolve(""); }
  return new Promise((answer) => {
    const open = new AbortController();
    abandon = () => { abandon = () => {}; open.abort(); answer(""); };
    terminal.question(question, { signal: open.signal }, (line) => { abandon = () => {}; answer(line); });
  });
}

/** Prints what a pending file write would change, as a unified diff made by Git from two scratch files. */
async function printDiff(path: string, before: string, after: string): Promise<void> {
  await writeFile(join(work, "current"), before);
  await writeFile(join(work, "proposed"), after);
  const diff = spawnSync("git", ["diff", "--no-index", "--no-color", "current", "proposed"], { cwd: work, encoding: "utf8" }).stdout;
  const hunks = diff.slice(Math.max(0, diff.indexOf("\n@@")));
  console.log(hunks ? `--- ${path}\n+++ ${path} (proposed)${hunks.trimEnd()}` : `(no change to ${path})`);
}

async function main(): Promise<void> {
  const demo = args.demo ? await startDemoModel() : undefined;
  if (demo) cleanup.push(demo.close);
  const modelId = demo?.endpoint.models[0]?.id ?? args.model!;
  const endpoint: LocalEndpoint = demo?.endpoint ?? {
    id: "starter", name: "Starter endpoint", enabled: true, baseUrl: args["base-url"]!, auth: "none",
    models: [{ id: modelId, name: modelId, contextWindow, maxTokens: 4096, imageInput: false, toolInput: true }],
  };
  const repo = args.repo ? await realpath(resolve(args.repo)) : await disposableRepository();

  // 1. Embed a runtime that this process owns. Its state is private to `stateDir`; `secrets: "memory"` keeps it out of the OS keychain.
  const runtime = await createRuntime({ stateDir, secrets: "memory" });
  cleanup.push(() => runtime.close());
  const sdk = await connectMoguri({ stateDir, autoStart: false });
  cleanup.push(() => sdk.disconnect());

  // 2. Register the model endpoint, and turn off the desktop conveniences a small CLI does not want.
  const settings = sdk.settings.get();
  if (!settings) throw new Error("The embedded Moguri runtime sent no settings.");
  await sdk.settings.update({
    ...settings.values,
    localModels: [endpoint],
    chatTitles: { enabled: false, modelId: null }, // no extra model call to name the chat
    wrapUp: { enabled: false, followUps: false }, // no automatic commit, push and pull request turn after an edit
    permissions: { ...settings.values.permissions, tools: [
      ...settings.values.permissions.tools, // file writes are allowed inside the workspace by default; ask instead
      { id: "starter-ask-write", tool: "write_file", decision: "ask", pathPrefix: "" },
      { id: "starter-ask-edit", tool: "edit_file", decision: "ask", pathPrefix: "" },
    ] },
  }, settings.revision);
  await sdk.models.refresh();
  const snapshot = sdk.getState().snapshot;
  const model = snapshot?.provider.models.find((candidate) => candidate.source === "local" && candidate.apiModelId === modelId);
  if (!model) throw new Error(`${endpoint.baseUrl} did not offer the model "${modelId}". Check that the server is running and the model is installed.`);
  const local = snapshot?.capabilities.find((capability) => capability.env === "Local");
  if (!local?.ready) throw new Error(`This computer cannot run Local sessions yet: ${local?.reason ?? "the runtime reported no Local environment."}`);

  // 3. Open the repository and start a session that asks before it acts and edits the checkout itself.
  const created = (result: { id?: string }, what: string): string => {
    if (!result.id) throw new Error(`Moguri did not return the new ${what}.`);
    return result.id;
  };
  const projectId = created(await sdk.projects.add(repo), "project");
  const sessionId = created(await sdk.sessions.create(projectId, "Starter", { modelId: model.id, env: "Local", autonomy: "Manual" }, undefined, "checkout"), "session");
  const session = () => {
    const current = sdk.sessions.get(sessionId);
    if (!current) throw new Error("The session is gone.");
    return current;
  };
  console.log(`Repository: ${repo}\nModel: ${model.name}\n`);

  // An approval carries the exact tool call. For a file write, turn it into the diff the user is asked to accept.
  async function review(approval: Approval): Promise<void> {
    const { name, arguments: input } = approval.call;
    console.log(`\n\nApproval needed: ${name}`);
    if ((name === "write_file" || name === "edit_file") && typeof input.path === "string") {
      const before = await sdk.workspaces.file(sessionId, input.path).then((file) => file.text, () => "");
      const edits = Array.isArray(input.edits) ? input.edits as { oldText: string; newText: string }[] : [];
      const after = name === "write_file" ? String(input.text ?? "") : edits.reduce((text, edit) => text.replace(edit.oldText, () => edit.newText), before);
      await printDiff(input.path, before, after);
    } else console.log(JSON.stringify(input, null, 2));
    const allow = /^y(es)?$/i.test((await ask("Allow this? [y/N] ")).trim());
    // A turn cancelled while the question was open has withdrawn its approval; there is nothing left to answer.
    if (cancelling || session().pendingApproval?.id !== approval.id) return;
    console.log(allow ? "Allowed." : "Denied.");
    await sdk.approvals.respond(sessionId, approval.id, allow);
  }

  // A model can also stop to ask something. This starter only shows the questions and skips them; the model is told so.
  async function skip(questions: UserQuestion[]): Promise<void> {
    for (const question of questions) console.log(`\n\nThe model asked: ${question.question}`);
    console.log("(skipped: this starter does not answer questions)");
    const skipped = questions.map((question) => ({ questionId: question.id, expectedRevision: question.revision, skip: true as const }));
    const batch = questions[0]?.batch;
    if (batch) await sdk.questions.answerBatch(batch.id, skipped);
    else for (const question of questions) await sdk.questions.skip(question.id, question.revision);
  }

  // 4. One turn: send the prompt, print events as they arrive, answer approvals, and report how the turn ended.
  let printed = sdk.getState().snapshot?.seq ?? 0, shown = "", cancelling = false;
  async function turn(prompt: string): Promise<void> {
    cancelling = false;
    const outcome = await new Promise<string>((done, fail) => {
      const handled = new Set<string>();
      const stop = (error: unknown) => { unsubscribe(); fail(error); };
      interrupt = () => { cancelling = true; console.log("\nCancelling the turn..."); sdk.sessions.stop(sessionId).catch(stop); };
      const unsubscribe = sdk.subscribe(() => {
        // `events` is a short live window, so print each event once by its sequence number.
        for (const event of sdk.getState().events) {
          if (event.seq <= printed || event.session_id !== sessionId) continue;
          printed = event.seq;
          const payload = event.payload as { text?: string; call?: { name?: string }; outcome?: string };
          if (event.event_type === "assistant.delta") process.stdout.write(payload.text ?? "");
          else if (event.event_type === "tool.started") console.log(`\n[tool] ${payload.call?.name ?? "unknown"}`);
          else if (event.event_type === "turn.finished") { unsubscribe(); done(payload.outcome ?? "unknown"); return; }
        }
        const approval = session().pendingApproval;
        if (approval && !handled.has(approval.id)) { handled.add(approval.id); review(approval).catch(stop); }
        const questions = (sdk.getState().snapshot?.questions ?? []).filter((question) => question.sessionId === sessionId && question.status === "open" && !handled.has(question.id));
        for (const question of questions) handled.add(question.id);
        if (questions.length) skip(questions).catch(stop);
      });
      sdk.prompts.add(sessionId, prompt).catch(stop);
    }).finally(() => { interrupt = () => { void finish(130); }; });
    const problem = outcome === "completed" ? null : session().lastError;
    console.log(`\n[turn ${outcome}]${problem ? ` ${problem}` : ""}`);
    const { diff } = await sdk.workspaces.git(sessionId, true);
    if (diff !== shown) console.log(`\nUncommitted changes in ${repo}:\n${diff.trimEnd() || "(none)"}`);
    shown = diff;
  }

  // 5. The demo runs two scripted prompts; otherwise read prompts until an empty line.
  if (demo) {
    console.log(`> ${DEMO_PROMPTS.edit}`);
    await turn(DEMO_PROMPTS.edit);
    console.log(`\n> ${DEMO_PROMPTS.slow}\nPress Ctrl+C to cancel this turn.`);
    await turn(DEMO_PROMPTS.slow);
  } else {
    for (let prompt = await ask("> "); prompt.trim(); prompt = await ask("\n> ")) await turn(prompt);
  }
}
await main().then(() => finish(0), (error: unknown) => { console.error(error instanceof Error ? error.message : error); return finish(1); });
