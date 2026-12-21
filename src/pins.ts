/**
 * Tool pinning: a tool's definition (its description, schemas and annotations) is
 * text the agent reads and obeys, and a server can change it at any time. Each
 * definition is hashed when it is first seen; a later change hides the tool and
 * refuses calls to it until an approver accepts the change.
 *
 * A tool seen for the first time is recorded as never reviewed. With `new_tools:
 * trust` it may be used meanwhile, and the console lists it for review; with
 * `new_tools: hold` it is hidden and refused until an approver accepts it.
 *
 * Limit: pinning stops a definition that changes after it was seen, not one that is
 * hostile from the start. That is what reviewing new tools, and argument schemas, are for.
 */
import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export type PinStatus = "accepted" | "unreviewed" | "changed";

export interface Pin {
  tool: string;
  /** The definition last accepted, or first seen if none has been. */
  hash: string;
  definition: unknown;
  first_seen: string;
  accepted_by: string | null;
  accepted_at: string | null;
  /** A definition seen since that differs from `hash`, waiting for review. */
  pending_hash: string | null;
  pending_definition: unknown;
  changed_at: string | null;
}

export function status(pin: Pin): PinStatus {
  if (pin.pending_hash) return "changed";
  return pin.accepted_by ? "accepted" : "unreviewed";
}

/** Where pins are kept: Postgres (src/store.ts), or memory without a database. */
export interface PinStore {
  /** Records the definition seen now and returns the tool's pin as it then stands. */
  see(tool: string, hash: string, definition: unknown): Promise<Pin>;
  /** Accepts `hash` (the pending definition, or an unreviewed one) as reviewed by `by`;
   * undefined if `hash` is not what is waiting. */
  accept(tool: string, hash: string, by: string): Promise<Pin | undefined>;
  pins(): Promise<Pin[]>;
}

/** What a definition is pinned by: everything the agent reads about the tool. */
export function pinned(tool: Tool, upstreamName: string): Record<string, unknown> {
  return {
    name: upstreamName,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? null,
  };
}

export function definitionHash(definition: unknown): string {
  return createHash("sha256").update(canonical(definition)).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) =>
      `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export interface Pinning {
  store: PinStore;
  newTools: "trust" | "hold";
}

/** Whether a tool in this state may be listed and called, and if not, why. */
export function verdict(pin: Pin, newTools: "trust" | "hold"): { allow: true } | { allow: false; reason: string } {
  switch (status(pin)) {
    case "changed":
      return { allow: false, reason: `the definition of ${pin.tool} changed since it was pinned; ` +
        "an approver must review the change in the console" };
    case "unreviewed":
      return newTools === "hold"
        ? { allow: false, reason: `${pin.tool} is new and has not been reviewed; an approver must accept it in the console` }
        : { allow: true };
    default:
      return { allow: true };
  }
}

export class MemoryPins implements PinStore {
  private readonly map = new Map<string, Pin>();

  async see(tool: string, hash: string, definition: unknown): Promise<Pin> {
    const pin = this.map.get(tool);
    if (!pin) {
      const fresh: Pin = { tool, hash, definition, first_seen: new Date().toISOString(), accepted_by: null,
        accepted_at: null, pending_hash: null, pending_definition: null, changed_at: null };
      this.map.set(tool, fresh);
      return { ...fresh };
    }
    if (pin.hash === hash) {
      pin.pending_hash = pin.pending_definition = pin.changed_at = null;
    } else if (pin.pending_hash !== hash) {
      Object.assign(pin, { pending_hash: hash, pending_definition: definition, changed_at: new Date().toISOString() });
    }
    return { ...pin };
  }

  async accept(tool: string, hash: string, by: string): Promise<Pin | undefined> {
    const pin = this.map.get(tool);
    if (!pin) return undefined;
    if (pin.pending_hash === hash) {
      Object.assign(pin, { hash, definition: pin.pending_definition, pending_hash: null, pending_definition: null,
        changed_at: null });
    } else if (pin.pending_hash || pin.hash !== hash) {
      return undefined;
    }
    Object.assign(pin, { accepted_by: by, accepted_at: new Date().toISOString() });
    return { ...pin };
  }

  async pins(): Promise<Pin[]> {
    return [...this.map.values()].map((p) => ({ ...p })).sort((a, b) => a.tool.localeCompare(b.tool));
  }
}
