/**
 * Two ways of looking at a policy without running anything: a dry run of one call
 * (what would happen to it, and which check decides), and a lint of the whole policy
 * (rules that let more through than they probably mean to).
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Rule } from "./config.js";
import type { SecretGuard } from "./gateway.js";
import { type Pin, status as pinStatus } from "./pins.js";
import type { Caller, Layer, Policy } from "./policy.js";
import { describe as describeSecrets, findSecrets, TooLargeToScan } from "./secrets.js";

export interface DryRunInput {
  tool: string;
  caller: Caller;
  arguments: unknown;
  /** Judge the call as if its session had already read untrusted content. */
  tainted?: boolean;
}

export interface Step {
  layer: Layer;
  outcome: "pass" | "hold" | "refuse" | "skip";
  note: string;
}

export interface DryRun {
  outcome: "allowed" | "held" | "refused";
  reason: string;
  layer?: Layer;
  /** Every check in the gateway's order, up to the one that decided. */
  steps: Step[];
}

/**
 * What the gateway would do with this call, in the order it checks, without making
 * it. The rate limit is not taken (that would use up a caller's allowance), and the
 * upstream is not asked: `pin`, if given, is the tool's pin as last seen.
 */
export function dryRun(policy: Policy, input: DryRunInput,
  options: { secrets?: SecretGuard; pin?: Pin; newTools?: "trust" | "hold" } = {}): DryRun {
  const steps: Step[] = [];
  const refused = (layer: Layer, note: string): DryRun => {
    steps.push({ layer, outcome: "refuse", note });
    return { outcome: "refused", reason: note, layer, steps };
  };

  const decision = policy.decide(input.tool, input.arguments, input.caller);
  if (!decision.allow) return refused(decision.layer ?? "rule", decision.reason);
  steps.push({ layer: "rule", outcome: "pass", note: decision.reason });

  if (options.secrets?.arguments === "refuse") {
    try {
      const found = findSecrets(input.arguments ?? {});
      if (found.length) return refused("secret", `${describeSecrets(found)}; AgentGuard does not pass secrets to tools`);
      steps.push({ layer: "secret", outcome: "pass", note: "no secrets found in the arguments" });
    } catch (error) {
      if (error instanceof TooLargeToScan) return refused("secret", "the arguments are too large to scan for secrets");
      throw error;
    }
  } else {
    steps.push({ layer: "secret", outcome: "skip", note: "the secret guard is off" });
  }

  let held: string | undefined;
  const after = policy.afterUntrusted(input.tool);
  if (!input.tainted) {
    steps.push({ layer: "flow", outcome: "pass", note: "the session has not read untrusted content" });
  } else if (!after) {
    steps.push({ layer: "flow", outcome: "pass", note: `${input.tool} has no after_untrusted rule` });
  } else if (after === "deny") {
    return refused("flow", `${input.tool} may not run after the session reads untrusted content`);
  } else {
    held = "held because the session read untrusted content";
    steps.push({ layer: "flow", outcome: "hold", note: held });
  }

  if (options.pin) {
    const state = pinStatus(options.pin);
    if (state === "changed") return refused("pin", `the definition of ${input.tool} changed since it was pinned`);
    if (state === "unreviewed" && options.newTools === "hold") {
      return refused("pin", `${input.tool} is new and has not been reviewed`);
    }
    steps.push({ layer: "pin", outcome: "pass", note: state === "accepted"
      ? `its definition was accepted by ${options.pin.accepted_by}` : "its definition has not been reviewed yet" });
  } else {
    steps.push({ layer: "pin", outcome: "skip", note: "no pin recorded for this tool" });
  }

  if (policy.needsApproval(input.tool) || held) {
    steps.push({ layer: "approval", outcome: "hold", note: held ?? "its rule says approval: true" });
    steps.push({ layer: "rate", outcome: "skip", note: "rate limits are not taken in a dry run" });
    return { outcome: "held", reason: `waits for an approver (${held ?? "approval: true"})`, layer: "approval", steps };
  }
  steps.push({ layer: "rate", outcome: "skip", note: "rate limits are not taken in a dry run" });
  return { outcome: "allowed", reason: decision.reason, steps };
}

export interface Finding {
  severity: "warning" | "note";
  tool?: string;
  message: string;
}

/** Rules that let more through than they probably mean to, and tools to look at. */
export function lint(rules: Record<string, Rule>, offered?: Tool[], pins: Pin[] = []): Finding[] {
  const findings: Finding[] = [];
  const warn = (tool: string, message: string) => findings.push({ severity: "warning", tool, message });
  const note = (message: string, tool?: string) =>
    findings.push({ severity: "note", ...(tool ? { tool } : {}), message });

  for (const [tool, rule] of Object.entries(rules)) {
    if (!rule.allow) continue;
    if (!rule.args) {
      if (rule.kind === "write") warn(tool, `${tool} is a write with no argument schema: any arguments reach the tool`);
      continue;
    }
    if (rule.args.additionalProperties !== false) {
      warn(tool, `${tool}'s schema lets through arguments it does not name; add additionalProperties: false`);
    }
    const properties = (rule.args.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const [name, schema] of Object.entries(properties)) {
      const types = [schema.type].flat();
      if (types.includes("string") && schema.maxLength === undefined && schema.pattern === undefined &&
        schema.enum === undefined && schema.const === undefined && schema.format === undefined) {
        warn(tool, `${tool}: arguments.${name} is a string with no length limit or pattern`);
      }
    }
  }

  const untrusted = Object.entries(rules).filter(([, r]) => r.allow && r.untrusted).map(([t]) => t);
  if (!untrusted.length) {
    note("no tool is marked untrusted: flow rules are not in use (see Flow rules in docs/GUIDE.md)");
  } else {
    for (const [tool, rule] of Object.entries(rules)) {
      if (rule.allow && rule.kind === "write" && !rule.approval && !rule.after_untrusted) {
        warn(tool, `${tool} is a write that runs unheld even after the session reads ${untrusted.join(", ")}`);
      }
    }
  }

  if (offered) {
    const names = new Set(offered.map((t) => t.name));
    for (const tool of Object.keys(rules)) {
      if (!names.has(tool)) note(`${tool} has a rule, but no upstream offers it`, tool);
    }
    for (const tool of offered) {
      if (!(tool.name in rules)) note(`${tool.name} is offered but has no rule, so it is denied`, tool.name);
    }
  }

  for (const pin of pins) {
    const state = pinStatus(pin);
    if (state === "changed") warn(pin.tool, `${pin.tool}'s definition changed and waits for review`);
    if (state === "unreviewed") note(`${pin.tool}'s definition has never been reviewed`, pin.tool);
  }
  return findings;
}
