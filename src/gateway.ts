/**
 * The MCP server the agent talks to. It lists the upstream tools the policy
 * allows, named `<server>__<tool>`, and forwards a call only after the policy
 * allows it. A denied call is answered with a tool error saying why, without
 * reaching the upstream; an unknown tool is refused the same way. A call is
 * forwarded with its name and arguments; request metadata (`_meta`, such as a
 * progress token) is not passed on yet.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Caller, Policy } from "./policy.js";
import type { Upstream } from "./upstream.js";

export const SEPARATOR = "__";

export interface AuditEvent {
  tool: string;
  caller: string;
  role?: string;
  allow: boolean;
  reason: string;
  at: string;
}

export type Audit = (event: AuditEvent) => void;

/** One gateway per agent connection, for one caller: what it lists and allows
 * depends on who is asking. */
export function createGateway(upstreams: Upstream[], policy: Policy, audit: Audit = () => {},
  caller: Caller = { name: "local" }): Server {
  const server = new Server(
    { name: "agentguard", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const tools = await catalog(upstreams, extra.signal);
    return { tools: tools.filter((t) => policy.visible(t.name, caller)) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const name = request.params.name;
    const record = (decision: { allow: boolean; reason: string }) =>
      audit({ tool: name, caller: caller.name, ...(caller.role ? { role: caller.role } : {}),
        allow: decision.allow, reason: decision.reason, at: new Date().toISOString() });
    // The agent may cancel while the tool list is fetched; a write must not run after that.
    const cancelled = () => {
      const stopped = { allow: false, reason: "cancelled by the agent before it was forwarded" };
      record(stopped);
      return refusal(name, stopped.reason);
    };
    const decision = policy.decide(name, request.params.arguments, caller);
    if (!decision.allow) {
      record(decision);
      return refusal(name, decision.reason);
    }
    // A rule may outlive the tool it names: forward only what the upstream offers now.
    let target: Target | undefined;
    try {
      target = await resolve(upstreams, name, extra.signal);
    } catch (error) {
      if (extra.signal.aborted) return cancelled();
      const failed = { allow: false, reason: `could not list the upstream's tools: ${message(error)}` };
      record(failed);
      return refusal(name, failed.reason);
    }
    if (!target) {
      const missing = { allow: false, reason: "no upstream offers a tool of that name" };
      record(missing);
      return refusal(name, missing.reason);
    }
    if (extra.signal.aborted) return cancelled();
    // Last, so that only calls about to be forwarded use up the allowance.
    const admitted = policy.admit(name, caller);
    if (!admitted.allow) {
      record(admitted);
      return refusal(name, admitted.reason);
    }
    record(decision);
    // Passing the signal on tells the upstream when the agent cancels a running call.
    const result = await target.upstream.client.callTool(
      { name: target.tool, arguments: request.params.arguments },
      undefined,
      { signal: extra.signal },
    );
    return result as CallToolResult;
  });

  return server;
}

interface Target {
  upstream: Upstream;
  tool: string;
}

/** Every tool the upstreams offer, under its exposed name. */
async function catalog(upstreams: Upstream[], signal?: AbortSignal): Promise<Tool[]> {
  const tools: Tool[] = [];
  for (const upstream of upstreams) {
    for (const tool of await listAll(upstream, signal)) {
      tools.push({ ...tool, name: `${upstream.name}${SEPARATOR}${tool.name}` });
    }
  }
  return tools;
}

/** The upstream tool an exposed name stands for, if its upstream offers it. The
 * upstream is asked on every call, not a cached listing, so a tool it has since
 * removed is not forwarded; an unrelated upstream being down does not matter. */
async function resolve(upstreams: Upstream[], name: string,
  signal?: AbortSignal): Promise<Target | undefined> {
  const at = name.indexOf(SEPARATOR);
  const upstream = at > 0 ? upstreams.find((u) => u.name === name.slice(0, at)) : undefined;
  if (!upstream) return undefined;
  const tool = name.slice(at + SEPARATOR.length);
  const tools = await listAll(upstream, signal);
  return tools.some((t) => t.name === tool) ? { upstream, tool } : undefined;
}

/** An upstream that keeps handing out cursors would otherwise be listed forever. */
export const MAX_PAGES = 100;

async function listAll(upstream: Upstream, signal?: AbortSignal): Promise<Tool[]> {
  const tools: Tool[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    if (seen.size >= MAX_PAGES) throw new Error(`more than ${MAX_PAGES} pages of tools`);
    // Cursors are opaque: only a missing one ends the list, "" included.
    const params = cursor !== undefined ? { cursor } : {};
    const page = await upstream.client.listTools(params, { signal });
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor !== undefined && seen.has(cursor)) throw new Error("a tool list cursor repeated");
    if (cursor !== undefined) seen.add(cursor);
  } while (cursor !== undefined);
  return tools;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refusal(tool: string, reason: string): CallToolResult {
  return { content: [{ type: "text", text: `AgentGuard refused ${tool}: ${reason}` }], isError: true };
}
