import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { createServer, type Server as SocketServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { Value } from "typebox/value";
import { AgentHostToolReplySchema, type AgentApprovalReply, type AgentHostToolReply } from "./agent-harness-protocol.ts";
import { isAskMoguriTool } from "../../../packages/protocol/src/ask-moguri.ts";
import { failPending, request } from "./agent-worker-runtime.ts";
import { HARNESS_SESSION_SERVER, HARNESS_SESSION_TOOLS, harnessTurnTools, type HarnessSessionTool } from "./harness-session-tools.ts";
import { listenPrivately, localEndpoint } from "./local-endpoint.ts";
import { makePrivateTemporary } from "../../../packages/client/src/private-files.ts";

type Json = Record<string, unknown>;
export interface SessionToolCommand { command: string; args: string[] }
type HarnessTurn = Parameters<typeof harnessTurnTools>[0];
type Execute = (tool: HarnessSessionTool, input: Json) => Promise<AgentHostToolReply>;
const pending = new Set<string>();
/** Runs one session tool in the control plane. Without a call ID it consumes the approval the harness already obtained for this exact input. */
export async function runSessionTool(tool: HarnessSessionTool, input: Json, callId: string | null = null): Promise<AgentHostToolReply> {
  const requestId = randomUUID();
  pending.add(requestId);
  const reply = await request({ kind: "agent.host_tool", requestId, tool, callId, arguments: input }).finally(() => pending.delete(requestId));
  return reply.error || !Value.Check(AgentHostToolReplySchema, reply.value) ? { text: reply.error ?? "Moguri returned no valid result for this tool.", isError: true } : reply.value;
}
export const stopSessionTools = () => failPending(pending, "The Moguri turn is stopping. Linked sessions keep their own state.");

/** One per-turn MCP server on a socket in a private 0700 directory, or a private pipe on Windows, reached by the harness through the stdio bridge. */
export class HarnessSessionServer {
  private constructor(readonly command: SessionToolCommand, private readonly directory: string, private readonly listener: SocketServer, private readonly sockets: Set<Socket>) {}
  static async start(names: HarnessSessionTool[], execute: Execute): Promise<HarnessSessionServer> {
    const directory = await makePrivateTemporary(join(tmpdir(), "moguri-")), path = localEndpoint(directory, "s"), sockets = new Set<Socket>();
    try {
      const listener = createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        socket.on("error", (error) => console.error(`Moguri session tool connection failed: ${error.message}`));
        const server = new Server({ name: HARNESS_SESSION_SERVER, version: "1" }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: names.map((name) =>
          ({ name, description: HARNESS_SESSION_TOOLS[name].description, inputSchema: HARNESS_SESSION_TOOLS[name].schema as unknown as Tool["inputSchema"], ...(isAskMoguriTool(name) ? { annotations: { readOnlyHint: true } } : {}) })) }));
        server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
          const name = names.find((value) => value === params.name), result = name ? await execute(name, params.arguments ?? {}) : { text: `Moguri has no ${params.name} session tool.`, isError: true };
          return { content: [{ type: "text", text: result.text }], isError: result.isError };
        });
        void server.connect(new StdioServerTransport(socket, socket)).catch((error: unknown) => {
          console.error(`Moguri session tools could not connect: ${error instanceof Error ? error.message : "unknown error"}`);
          socket.destroy();
        });
      });
      await listenPrivately(listener, path);
      listener.on("error", (error) => console.error(`Moguri session tool socket failed: ${error.message}`));
      const bridge = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./harness-mcp.ts" : "./harness-mcp.mjs", import.meta.url));
      return new HarnessSessionServer({ command: process.execPath, args: [bridge, path] }, directory, listener, sockets);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  /** A missing tool server never stops the turn; the failure is logged and the harness works without these tools. */
  static async open(turn: HarnessTurn, execute: Execute): Promise<HarnessSessionServer | null> {
    const names = harnessTurnTools(turn);
    if (!names.length) return null;
    try { return await HarnessSessionServer.start(names, execute); }
    catch (error) { console.error(`Moguri session tools could not start: ${error instanceof Error ? error.message : "unknown error"}`); return null; }
  }
  /** For harnesses whose own MCP approval Moguri does not use: each call is recorded and reviewed as a Moguri call before it runs. */
  static openReviewed<C extends { id: string }>(turn: HarnessTurn, record: { hostCall(tool: HarnessSessionTool, input: Json): C; hostResult(call: C, result: AgentHostToolReply): void },
    approve: (call: C) => Promise<AgentApprovalReply>): Promise<HarnessSessionServer | null> {
    return HarnessSessionServer.open(turn, async (tool, input) => {
      const call = record.hostCall(tool, input), decision = await approve(call);
      const result = decision.allow ? await runSessionTool(tool, input, call.id) : { text: decision.message, isError: true };
      record.hostResult(call, result);
      return result;
    });
  }
  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.listener.close();
    await rm(this.directory, { recursive: true, force: true }).catch((error: unknown) => console.error(`Moguri session tool cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`));
  }
}
