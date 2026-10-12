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
  const catalog = new Catalog(upstreams);

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await catalog.refresh();
    return { tools: [...tools.values()].filter((t) => policy.decide(t.exposed.name).allow)
      .map((t) => t.exposed) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const name = request.params.name;
    const record = (decision: { allow: boolean; reason: string }) =>
      audit({ tool: name, allow: decision.allow, reason: decision.reason, at: new Date().toISOString() });
    const decision = policy.decide(name);
    if (!decision.allow) {
      record(decision);
      return refusal(name, decision.reason);
    }
    // A rule may outlive the tool it names: forward only what an upstream offers.
    const target = await catalog.find(name);
    if (!target) {
      const missing = { allow: false, reason: "no upstream offers a tool of that name" };
      record(missing);
      return refusal(name, missing.reason);
    }
    record(decision);
    const result = await target.upstream.client.callTool({
      name: target.tool,
      arguments: request.params.arguments,
    });
    return result as CallToolResult;
  });

  return server;
}

interface Entry {
  upstream: Upstream;
  tool: string;
  exposed: Tool;
}

/** The tools the upstreams offer, by exposed name. Refreshed on every listing, and
 * once more when a call names a tool it does not know (the upstream may have added
 * it since). */
class Catalog {
  private tools = new Map<string, Entry>();
  private loaded = false;

  constructor(private readonly upstreams: Upstream[]) {}

  async refresh(): Promise<Map<string, Entry>> {
    const tools = new Map<string, Entry>();
    for (const upstream of this.upstreams) {
      for (const tool of await listAll(upstream)) {
        const name = `${upstream.name}${SEPARATOR}${tool.name}`;
        tools.set(name, { upstream, tool: tool.name, exposed: { ...tool, name } });
      }
    }
    this.tools = tools;
    this.loaded = true;
    return tools;
  }

  async find(name: string): Promise<Entry | undefined> {
    if (!this.loaded || !this.tools.has(name)) await this.refresh();
    return this.tools.get(name);
  }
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
