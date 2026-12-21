/** An upstream MCP server and a gateway wired together in memory. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Rule } from "../src/config.js";
import { type Approvals, type AuditEvent, createGateway, type GatewayOptions } from "../src/gateway.js";
import { type Caller, Policy } from "../src/policy.js";
import { connect } from "../src/upstream.js";

export interface Files {
  server: McpServer;
  calls: string[];
  tools: { read_file: RegisteredTool; write_file: RegisteredTool; delete_file: RegisteredTool };
}

/** A file-system-like upstream: one read tool, two write tools. */
export function filesServer(): Files {
  const calls: string[] = [];
  const server = new McpServer({ name: "files", version: "1.0.0" });
  const read_file = server.registerTool("read_file", { description: "Read a file",
    inputSchema: { path: z.string() } }, async ({ path }) => {
    calls.push(`read_file ${path}`);
    return { content: [{ type: "text", text: `contents of ${path}` }] };
  });
  const write_file = server.registerTool("write_file", { description: "Write a file",
    inputSchema: { path: z.string(), text: z.string() } }, async ({ path, text }) => {
    calls.push(`write_file ${path} ${JSON.stringify(text)}`);
    return { content: [{ type: "text", text: `wrote ${path}` }] };
  });
  const delete_file = server.registerTool("delete_file", { description: "Delete a file",
    inputSchema: { path: z.string() } }, async ({ path }) => {
    calls.push(`delete_file ${path}`);
    return { content: [{ type: "text", text: `deleted ${path}` }] };
  });
  return { server, calls, tools: { read_file, write_file, delete_file } };
}

/** An upstream reachable in memory, with every request it receives counted. */
export async function inMemoryUpstream(name: string, server: { connect: McpServer["connect"] }) {
  const [toGateway, toServer] = InMemoryTransport.createLinkedPair();
  await server.connect(toServer);
  const upstream = await connect(name, toGateway);
  const requests: string[] = [];
  const send = toGateway.send.bind(toGateway);
  toGateway.send = async (message, options) => {
    if ("method" in message) requests.push(message.method);
    return send(message, options);
  };
  return { upstream, requests };
}

export async function agentThroughGateway(rules: Record<string, Rule>,
  caller: Caller = { name: "local" }, clock?: () => number, approvals?: Approvals,
  options: GatewayOptions = {}, files: Files = filesServer()) {
  const { upstream, requests } = await inMemoryUpstream("files", files.server);

  const audit: AuditEvent[] = [];
  const gateway = createGateway([upstream], new Policy(rules, clock), (e) => audit.push(e), caller,
    approvals, options);
  const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await gateway.connect(gatewaySide);
  const agent = new Client({ name: "agent", version: "1.0.0" });
  await agent.connect(agentSide);
  return { agent, files, audit, requests };
}

export function text(result: unknown): string {
  const content = ((result as { content?: unknown }).content ?? []) as Array<{ text?: string }>;
  return content.map((c) => c.text ?? "").join("");
}
