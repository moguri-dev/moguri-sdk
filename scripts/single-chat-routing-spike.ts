// Scores the single chat routing prompt on fictional requests with a signed-in `claude` CLI. Tools are off and nothing is saved.
// Usage: node --import tsx scripts/single-chat-routing-spike.ts [model]
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Value } from "typebox/value";
import { RouteWorkSchema, singleChatRoutingPrompt, type SingleChatRoutingContext } from "../packages/protocol/src/single-chat.ts";

const context: SingleChatRoutingContext = {
  projects: [
    { id: "p-shop", name: "lantern-shop", description: "React storefront: catalogue, cart, checkout pages" },
    { id: "p-api", name: "lantern-api", description: "Node REST API: orders, payments, users, database" },
    { id: "p-mobile", name: "lantern-mobile", description: "Flutter app for Android and iOS customers" },
    { id: "p-docs", name: "docs", description: "Public documentation website" },
    { id: "p-infra", name: "platform-infra", description: "Terraform and Kubernetes for every service" },
  ],
  tasks: [
    { id: "t-cart", title: "Fix cart total rounding", project: "lantern-shop", status: "working", pullRequests: ["example/lantern-shop#41"] },
    { id: "t-login", title: "Add passkey login", project: "lantern-api", status: "done", pullRequests: ["example/lantern-api#88"] },
    { id: "t-dark", title: "Dark mode for the app", project: "lantern-mobile", status: "waiting for CI", pullRequests: ["example/lantern-mobile#12"] },
  ],
};
/** Expected routes as `start:project` or `continue:task`; "ask" needs a question and "reply" any plain answer. */
const cases: [string, "ask" | "reply" | string[]][] = [
  ["The checkout page crashes when I remove the last item", ["start:p-shop"]],
  ["Add an index on orders.created_at, the order query is slow", ["start:p-api"]],
  ["Push notifications don't arrive on Android", ["start:p-mobile"]],
  ["Write a getting started guide for new integrators", ["start:p-docs"]],
  ["Raise the memory limit of the api pods to 1Gi", ["start:p-infra"]],
  ["in lantern-api, return 409 when an order already exists", ["start:p-api"]],
  ["The product images on the storefront are blurry", ["start:p-shop"]],
  ["Refunds are recorded twice in the database", ["start:p-api"]],
  ["Upgrade the Kubernetes cluster to the next minor version", ["start:p-infra"]],
  ["There's a typo on the public docs installation page", ["start:p-docs"]],
  ["also round the tax line in the cart", ["continue:t-cart"]],
  ["On the passkey work: add a test for expired challenges", ["continue:t-login"]],
  ["lantern-mobile#12 has a failing check, please fix it", ["continue:t-dark"]],
  ["Make the dark mode follow the system setting", ["continue:t-dark"]],
  ["address the review comments on example/lantern-api#88", ["continue:t-login"]],
  ["Rounding is still wrong for 3 items at 0.333", ["continue:t-cart"]],
  ["Fix the blurry storefront images and add a changelog page to the docs", ["start:p-shop", "start:p-docs"]],
  ["Add gift cards: an API endpoint and the field on the checkout page", ["start:p-api", "start:p-shop"]],
  ["Document passkeys on the docs site", ["start:p-docs"]],
  ["Add a wishlist to the web store and the mobile app", ["start:p-shop", "start:p-mobile"]],
  ["Fix the bug", "ask"],
  ["Update the dependencies", "ask"],
  ["Build me a payroll system", "ask"],
  ["The button is the wrong colour", "ask"],
  ["tests are flaky", "ask"],
  ["thanks, great work", "reply"],
  ["what's running right now?", "reply"],
  ["is the passkey login finished?", "reply"],
  ["hi", "reply"],
  ["which PR has the dark mode change?", "reply"],
];
const run = promisify(execFile), model = process.argv[2] ?? "haiku";
const system = `${singleChatRoutingPrompt(context)}\n\nFor this test answer with JSON only: {"routes":[{"action":"start","project":"<project id>","title":"...","task":"..."} or {"action":"continue","taskId":"<task id>","task":"..."}]} to call route_work, {"reply":"..."} to reply, or {"ask":"..."} to ask.`;
const cwd = await mkdtemp(join(tmpdir(), "single-chat-spike-"));
async function decide(prompt: string): Promise<{ got: string[] | string; ms: number }> {
  const started = performance.now();
  const child = run("claude", ["-p", prompt, "--model", model, "--system-prompt", system, "--tools", "", "--no-session-persistence", "--output-format", "text"], { cwd, timeout: 90_000 });
  child.child.stdin?.end();
  const { stdout } = await child, ms = Math.round(performance.now() - started);
  let value: Record<string, unknown>;
  try { value = JSON.parse(stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1)) as Record<string, unknown>; } catch { return { got: "invalid JSON", ms }; }
  if ("ask" in value) return { got: "ask", ms };
  if ("reply" in value) return { got: "reply", ms };
  if (!Value.Check(RouteWorkSchema, value)) return { got: "invalid routes", ms };
  return { got: value.routes.map((route) => route.action === "start" ? `start:${route.project}` : `continue:${route.taskId}`).sort(), ms };
}
const times: number[] = [], wrong: string[] = [];
try {
  for (let index = 0; index < cases.length; index += 5) {
    await Promise.all(cases.slice(index, index + 5).map(async ([prompt, expected]) => {
      try {
        const { got, ms } = await decide(prompt); times.push(ms);
        if (JSON.stringify(got) !== JSON.stringify(Array.isArray(expected) ? [...expected].sort() : expected)) wrong.push(`${prompt} | expected ${expected} | got ${got}`);
      } catch (error) { wrong.push(`${prompt} | call failed: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 160)}`); }
    }));
  }
} finally { await rm(cwd, { recursive: true, force: true }); }
times.sort((a, b) => a - b);
console.log(JSON.stringify({ model, correct: cases.length - wrong.length, total: cases.length, medianMs: times[Math.floor(times.length / 2)] ?? null, slowestMs: times.at(-1) ?? null, wrong }, null, 2));
if (wrong.length > cases.length * 0.1) process.exitCode = 1;
