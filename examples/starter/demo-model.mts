// A scripted stand-in for a model server, so the starter runs with no account, key or network.
// It speaks the same OpenAI-compatible chat completions API as a real local model server. Delete this file once you use one.
import { createServer, type ServerResponse } from "node:http";
import type { LocalEndpoint } from "@moguri-dev/sdk";

export const DEMO_FILE = "greeting.txt";
export const DEMO_PROMPTS = { edit: `Add a welcome line to ${DEMO_FILE}.`, slow: "Count slowly to 100." };
const MODEL = "demo-model";

interface ChatMessage { role: string; content?: unknown }
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const text = (content: unknown): string => typeof content === "string" ? content :
  Array.isArray(content) ? content.map((part: { text?: unknown }) => typeof part.text === "string" ? part.text : "").join("") : "";

async function reply(messages: ChatMessage[], response: ServerResponse): Promise<void> {
  const send = (delta: object, finish: string | null = null) =>
    response.write(`data: ${JSON.stringify({ id: "demo", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  const say = async (sentence: string, delay = 40) => {
    for (const word of sentence.split(/(?<= )/)) {
      if (response.destroyed) return;
      send({ role: "assistant", content: word });
      await pause(delay);
    }
  };
  const call = (name: string, input: object) =>
    send({ role: "assistant", tool_calls: [{ index: 0, id: `demo-${name}`, type: "function", function: { name, arguments: JSON.stringify(input) } }] }, "tool_calls");
  const turn = messages.slice(messages.findLastIndex((message) => message.role === "user"));
  const results = turn.filter((message) => message.role === "tool").map((message) => text(message.content));
  if (text(turn[0]?.content).includes(DEMO_PROMPTS.slow)) {
    for (let count = 1; count <= 100 && !response.destroyed; count++) await say(`${count} `, 150);
    send({}, "stop");
  } else if (results.length === 0) {
    await say(`I will read ${DEMO_FILE} before changing it. `);
    call("read_file", { path: DEMO_FILE });
  } else if (results.length === 1) {
    // read_file answers with JSON that holds the file text and the digest a write must name.
    const file = JSON.parse(results[0] ?? "{}") as { text?: string; digest?: string };
    await say("I would like to add one line. ");
    call("write_file", { path: DEMO_FILE, text: `${file.text ?? ""}Welcome to your first Moguri session.\n`, expectedDigest: file.digest ?? "absent" });
  } else {
    await say(/File written/.test(results[1] ?? "") ? `Done. ${DEMO_FILE} has its new line.` : `Nothing was written, so ${DEMO_FILE} is unchanged.`);
    send({}, "stop");
  }
  response.end(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
}

export async function startDemoModel(): Promise<{ endpoint: LocalEndpoint; close: () => Promise<void> }> {
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      Promise.resolve().then(() => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: ChatMessage[] };
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        return reply(body.messages ?? [], response);
      }).catch((error: unknown) => { console.error("The demo model failed:", error); response.destroy(); });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The demo model could not open a loopback port.");
  return {
    endpoint: {
      id: "starter-demo", name: "Starter demo", enabled: true, baseUrl: `http://127.0.0.1:${address.port}/v1`, auth: "none",
      models: [{ id: MODEL, name: "Scripted demo model", contextWindow: 32768, maxTokens: 4096, imageInput: false, toolInput: true }],
    },
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
