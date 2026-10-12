/**
 * The MCP server the agent talks to. It lists the upstream tools the policy
 * allows, named `<server>__<tool>`, and forwards a call only after the policy
 * allows it. A denied call is answered with a tool error saying why, without
 * reaching the upstream; an unknown tool is denied the same way, so the agent
 * learns nothing about tools it may not use.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Policy } from "./policy.js";
import type { Upstream } from "./upstream.js";

export const SEPARATOR = "__";

export interface AuditEvent {
  tool: string;
  allow: boolean;
  reason: string;
  at: string;
}

export type Audit = (event: AuditEvent) => void;

export function createGateway(upstreams: Upstream[], policy: Policy, audit: Audit = () => {}): Server {
  const server = new Server(
    { name: "agentguard", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  const byName = new Map(upstreams.map((u) => [u.name, u]));

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: Tool[] = [];
    for (const upstream of upstreams) {
      for (const tool of await listAll(upstream)) {
        const name = `${upstream.name}${SEPARATOR}${tool.name}`;
        if (policy.decide(name).allow) tools.push({ ...tool, name });
      }
    }
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const name = request.params.name;
    const decision = policy.decide(name);
    audit({ tool: name, allow: decision.allow, reason: decision.reason, at: new Date().toISOString() });
    if (!decision.allow) return refusal(name, decision.reason);
    const cut = name.indexOf(SEPARATOR);
    const upstream = cut > 0 ? byName.get(name.slice(0, cut)) : undefined;
    if (!upstream) return refusal(name, "no upstream server of that name");
    const result = await upstream.client.callTool({
      name: name.slice(cut + SEPARATOR.length),
      arguments: request.params.arguments,
    });
    return result as CallToolResult;
  });

  return server;
}

async function listAll(upstream: Upstream): Promise<Tool[]> {
  const tools: Tool[] = [];
  let cursor: string | undefined;
  do {
    const page = await upstream.client.listTools(cursor ? { cursor } : {});
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function refusal(tool: string, reason: string): CallToolResult {
  return { content: [{ type: "text", text: `AgentGuard refused ${tool}: ${reason}` }], isError: true };
}
