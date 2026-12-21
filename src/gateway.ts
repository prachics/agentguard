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
import { randomUUID } from "node:crypto";
import type { Caller, Layer, Policy } from "./policy.js";
import { definitionHash, pinned, type Pinning, verdict } from "./pins.js";
import { describe as describeSecrets, findSecrets, maskSecrets, TooLargeToScan } from "./secrets.js";
import { type Approval, type Store, TooManyPending } from "./store.js";
import type { Upstream } from "./upstream.js";

export const SEPARATOR = "__";

export interface AuditEvent {
  tool: string;
  caller: string;
  role?: string;
  allow: boolean;
  reason: string;
  at: string;
  /** The approval the decision was made on, for tools that need one. */
  approval?: string;
  /** The agent connection the call came on: one gateway, one session. */
  session?: string;
  /** The check that refused the call. */
  layer?: Layer;
  /** The call's arguments, secrets masked, at most AUDIT_ARGUMENTS_MAX characters of JSON. */
  arguments?: unknown;
}

/** Longer arguments are kept as a preview only. */
export const AUDIT_ARGUMENTS_MAX = 8_000;

/** Writes a decision down. A call is forwarded only once its decision is written. */
export type Audit = (event: AuditEvent) => unknown;

/** Approvals for the tools whose rules ask for one. */
export interface Approvals {
  store: Store;
  timeoutMs: number;
  /** Calls one caller may have waiting at once; more are refused (default 5). */
  maxPending?: number;
}

/** The secret guard's settings (config `secrets`); without them nothing is scanned. */
export interface SecretGuard {
  arguments: "refuse" | "off";
  results: "mask" | "off";
}

export interface GatewayOptions {
  secrets?: SecretGuard;
  /** Tool pinning (src/pins.ts); without it definitions are not checked. */
  pins?: Pinning;
  /** Told what was masked in a result: detector names and paths, never the values. */
  log?: (event: object) => void;
}

/** One gateway per agent connection, for one caller: what it lists and allows
 * depends on who is asking. */
export function createGateway(upstreams: Upstream[], policy: Policy, audit: Audit = () => {},
  caller: Caller = { name: "local" }, approvals?: Approvals, options: GatewayOptions = {}): Server {
  const { secrets, pins, log = () => {} } = options;
  /** Whether the tool's definition, as the upstream offers it now, may be used. */
  const checkPin = async (tool: Tool) => {
    if (!pins) return { allow: true as const };
    const definition = pinned(tool, tool.name);
    return verdict(await pins.store.see(tool.name, definitionHash(definition), definition), pins.newTools);
  };
  const session = randomUUID();
  // The first untrusted tool this session called, once it has: the session is then
  // tainted for good. Set when the call is forwarded, not when it returns, so a call
  // made while it runs is judged as tainted too.
  let tainted: { tool: string; at: string } | undefined;
  const server = new Server(
    { name: "agentguard", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const tools = (await catalog(upstreams, extra.signal)).filter((t) => policy.visible(t.name, caller));
    if (!pins) return { tools };
    // A tool whose definition changed is not offered: its new description is not read.
    const verdicts = await Promise.all(tools.map(checkPin));
    return { tools: tools.filter((_, i) => verdicts[i]!.allow) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const name = request.params.name;
    const recorded = forAudit(request.params.arguments);
    const write = (allow: boolean, reason: string, approval?: string, layer?: Layer) =>
      audit({ tool: name, caller: caller.name, ...(caller.role ? { role: caller.role } : {}),
        allow, reason, at: new Date().toISOString(), ...(approval ? { approval } : {}), session,
        ...(layer ? { layer } : {}), arguments: recorded });
    const refuse = async (reason: string, approval?: string, layer: Layer = "rule"): Promise<CallToolResult> => {
      try {
        await write(false, reason, approval, layer);
      } catch {
        // Refused either way; a refusal is not held back by the audit log.
      }
      return refusal(name, reason);
    };
    // The agent may cancel while the tool list is fetched; a write must not run after that.
    const cancelled = () => refuse("cancelled by the agent before it was forwarded", undefined, "cancelled");

    const decision = policy.decide(name, request.params.arguments, caller);
    if (!decision.allow) return refuse(decision.reason, undefined, decision.layer);
    // Arguments are scanned whenever the guard is on: masked before they are stored
    // for an approver, refused outright when the guard says so.
    let stored: unknown = request.params.arguments ?? {};
    if (secrets) {
      try {
        if (secrets.arguments === "refuse") {
          const found = findSecrets(request.params.arguments ?? {});
          if (found.length) {
            return refuse(`${describeSecrets(found)}; AgentGuard does not pass secrets to tools`, undefined, "secret");
          }
        }
        stored = maskSecrets(stored, "arguments").value;
      } catch (error) {
        if (error instanceof TooLargeToScan) {
          return refuse("the arguments are too large to scan for secrets", undefined, "secret");
        }
        throw error;
      }
    }
    // Flow rules: what this session has read decides what it may still do unheld.
    let held: string | undefined;
    const after = policy.afterUntrusted(name);
    if (tainted && after) {
      const source = `this session read untrusted content from ${tainted.tool} at ${tainted.at}`;
      if (after === "deny") return refuse(`${name} may not run after ${source}`, undefined, "flow");
      held = `held because ${source}`;
    }
    // A rule may outlive the tool it names: forward only what the upstream offers now.
    let target: Target | undefined;
    try {
      target = await resolve(upstreams, name, extra.signal);
    } catch (error) {
      if (extra.signal.aborted) return cancelled();
      return refuse(`could not list the upstream's tools: ${message(error)}`, undefined, "upstream");
    }
    if (!target) return refuse("no upstream offers a tool of that name", undefined, "upstream");
    if (extra.signal.aborted) return cancelled();
    const pin = await checkPin(target.definition).catch((error: unknown) =>
      ({ allow: false as const, reason: `the tool's pin could not be checked: ${message(error)}` }));
    if (!pin.allow) return refuse(pin.reason, undefined, "pin");

    let reason = decision.reason;
    let approval: string | undefined;
    if (policy.needsApproval(name) || held) {
      if (!approvals) {
        return refuse(`${name} needs an approval${held ? ` (${held})` : ""}, and approvals are not set up`,
          undefined, held ? "flow" : "approval");
      }
      let decided: Approval;
      try {
        const asked = await approvals.store.requestApproval({ tool: name, caller: caller.name,
          ...(caller.role ? { role: caller.role } : {}), arguments: stored, ...(held ? { reason: held } : {}) },
          approvals.timeoutMs, approvals.maxPending ?? 5);
        approval = asked.id;
        decided = await approvals.store.waitForDecision(asked.id, approvals.timeoutMs, extra.signal);
      } catch (error) {
        if (error instanceof TooManyPending) {
          return refuse(`${caller.name} already has ${error.pending} calls waiting for approval; ` +
            "wait until they are decided", undefined, "approval");
        }
        return refuse(`approvals are unavailable: ${message(error)}`, approval, "approval");
      }
      if (decided.status !== "approved") {
        return refuse(unapproved(decided, approvals.timeoutMs), approval,
          decided.status === "cancelled" ? "cancelled" : "approval");
      }
      if (extra.signal.aborted) return refuse("cancelled by the agent after it was approved", approval, "cancelled");
      // The definition may have changed while the call waited: check it again.
      if (pins) {
        const again = await resolve(upstreams, name, extra.signal).catch(() => undefined);
        const repinned = again ? await checkPin(again.definition).catch((error: unknown) =>
          ({ allow: false as const, reason: `the tool's pin could not be checked: ${message(error)}` }))
          : { allow: false as const, reason: "the upstream no longer offers the tool" };
        if (!repinned.allow) return refuse(repinned.reason, approval, "pin");
      }
      reason = `approved by ${decided.decided_by}${held ? ` (${held})` : ""}`;
    }
    // Last, so that only calls about to be forwarded use up the allowance.
    const admitted = policy.admit(name, caller);
    if (!admitted.allow) return refuse(admitted.reason, approval, "rate");
    try {
      await write(true, reason, approval);
    } catch (error) {
      policy.refund(name, caller);           // not forwarded, so not counted
      return refuse(`the decision could not be written to the audit log: ${message(error)}`, approval, "audit");
    }
    if (extra.signal.aborted) {              // cancelled while the allow was being written
      policy.refund(name, caller);
      return refuse("cancelled by the agent before it was forwarded", approval, "cancelled");
    }
    if (!tainted && policy.untrusted(name)) tainted = { tool: name, at: new Date().toISOString() };
    // Passing the signal on tells the upstream when the agent cancels a running call.
    const result = await target.upstream.client.callTool(
      { name: target.tool, arguments: request.params.arguments },
      undefined,
      { signal: extra.signal },
    ) as CallToolResult;
    if (secrets?.results !== "mask") return result;
    try {
      const { value, findings } = maskSecrets(result, "result");
      if (findings.length) {
        log({ event: "masked", tool: name, caller: caller.name,
          found: findings.map((f) => `${f.detector} at ${f.path}`) });
      }
      return value;
    } catch (error) {
      if (!(error instanceof TooLargeToScan)) throw error;
      // Not scanned, so not shown: the call has run, but its output is withheld.
      return refusal(name, "the tool ran, but its output is too large to scan for secrets and was withheld");
    }
  });

  return server;
}

/** Arguments as the audit log keeps them: secrets masked whatever the guard's
 * settings, and a long value cut to a preview. */
function forAudit(args: unknown): unknown {
  let masked: unknown;
  try {
    masked = maskSecrets(args ?? {}, "arguments").value;
  } catch {
    return { omitted: "too large to scan for secrets" };
  }
  const json = JSON.stringify(masked);
  if (json.length <= AUDIT_ARGUMENTS_MAX) return masked;
  return { truncated: true, characters: json.length, preview: json.slice(0, AUDIT_ARGUMENTS_MAX) };
}

function unapproved(decided: Approval, timeoutMs: number): string {
  switch (decided.status) {
    case "denied":
      return `denied by ${decided.decided_by}${decided.note ? `: ${decided.note}` : ""}`;
    case "expired":
      return `no approver decided within ${timeoutMs / 1000} s`;
    default:
      return "cancelled by the agent while it waited for approval";
  }
}

interface Target {
  upstream: Upstream;
  tool: string;
  /** The tool as the upstream describes it now, under its exposed name. */
  definition: Tool;
}

/** Every tool the upstreams offer, under its exposed name. */
export async function catalog(upstreams: Upstream[], signal?: AbortSignal): Promise<Tool[]> {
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
  const found = (await listAll(upstream, signal)).find((t) => t.name === tool);
  return found ? { upstream, tool, definition: { ...found, name } } : undefined;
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
