/**
 * Whether a tool call may go ahead, and why. Deny by default. A call is checked,
 * in order, against: the tool's rule, the caller's role, the arguments' schema,
 * and, once it is about to be forwarded, the tool's rate limit for that caller.
 */
import { Ajv, type ValidateFunction } from "ajv";
import type { Rule } from "./config.js";

/** Which check decided a call: shown in the audit log and the console. */
export type Layer = "rule" | "role" | "schema" | "secret" | "flow" | "pin" | "upstream" | "approval" | "rate"
  | "audit" | "cancelled";

export interface Decision {
  allow: boolean;
  reason: string;
  /** The check that refused it; absent on an allow. */
  layer?: Layer;
}

/** Who is calling: an API key's name and role over HTTP, the --role given over stdio. */
export interface Caller {
  name: string;
  role?: string;
}

/**
 * A rule's argument schema; arguments are always an object, so it need not say so.
 * Strict: a misspelt keyword ("patern") is a configuration error, not a constraint
 * that silently never applies. Each schema gets its own Ajv, whose registry would
 * otherwise refuse the same `$id` when the schema is compiled again.
 */
export function compileArgs(schema: Record<string, unknown>): ValidateFunction {
  const validate = new Ajv({ strict: true, allErrors: false }).compile({ type: "object", ...schema });
  // An asynchronous schema's validator returns a promise, which would read as a pass.
  if ((validate as { $async?: boolean }).$async) {
    throw new Error("asynchronous schemas ($async) are not supported");
  }
  return validate;
}

export class Policy {
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly rules: Record<string, Rule>,
    private readonly clock: () => number = () => performance.now() / 1000,
  ) {
    for (const [tool, rule] of Object.entries(rules)) {
      if (rule.args !== undefined) this.validators.set(tool, compileArgs(rule.args));
    }
  }

  /** Whether the caller may see the tool in a listing: by its rule and role alone. */
  visible(tool: string, caller: Caller): boolean {
    const rule = this.rules[tool];
    return rule !== undefined && rule.allow && this.hasRole(rule, caller);
  }

  /** Everything but the rate limit, which only a call about to be forwarded uses up. */
  decide(tool: string, args: unknown, caller: Caller): Decision {
    const rule = this.rules[tool];
    if (!rule) return { allow: false, reason: `no rule for ${tool}; denied by default`, layer: "rule" };
    if (!rule.allow) return { allow: false, reason: `${tool} is denied by policy`, layer: "rule" };
    if (!this.hasRole(rule, caller)) {
      const who = caller.role ? `role ${caller.role}` : "a caller without a role";
      return { allow: false, reason: `${who} may not call ${tool}`, layer: "role" };
    }
    const validate = this.validators.get(tool);
    if (validate && !validate(args ?? {})) {
      const [error] = validate.errors ?? [];
      const where = `arguments${(error?.instancePath ?? "").replaceAll("/", ".")}`;
      return { allow: false, reason: `${where} ${error?.message ?? "are not allowed"}`, layer: "schema" };
    }
    return { allow: true, reason: `${tool} is allowed (${rule.kind})` };
  }

  needsApproval(tool: string): boolean {
    return this.rules[tool]?.approval === true;
  }

  /** Whether the tool's output can carry someone else's text (a flow rule's source). */
  untrusted(tool: string): boolean {
    return this.rules[tool]?.untrusted === true;
  }

  /** What happens to a call to the tool once its session has read untrusted output. */
  afterUntrusted(tool: string): "approve" | "deny" | undefined {
    return this.rules[tool]?.after_untrusted;
  }

  /** Take one call from the caller's allowance for the tool, if it has a rate limit. */
  admit(tool: string, caller: Caller): Decision {
    const rate = this.rules[tool]?.rate;
    if (!rate) return { allow: true, reason: "no rate limit" };
    const capacity = rate.burst ?? Math.ceil(rate.per_minute);
    const perSecond = rate.per_minute / 60;
    const key = JSON.stringify([tool, caller.name]);
    const now = this.clock();
    const bucket = this.buckets.get(key) ?? { tokens: capacity, at: now };
    bucket.tokens = Math.min(capacity, bucket.tokens + Math.max(0, now - bucket.at) * perSecond);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) {
      const wait = Math.ceil((1 - bucket.tokens) / perSecond);
      return { allow: false,
        reason: `${caller.name} reached the limit of ${rate.per_minute} calls a minute to ${tool}; ` +
          `try again in ${wait} s`, layer: "rate" };
    }
    bucket.tokens -= 1;
    return { allow: true, reason: "within its rate limit" };
  }

  /** Give back the call admit() took, for a call that was not forwarded after all. */
  refund(tool: string, caller: Caller): void {
    const rate = this.rules[tool]?.rate;
    const bucket = this.buckets.get(JSON.stringify([tool, caller.name]));
    if (rate && bucket) bucket.tokens = Math.min(rate.burst ?? Math.ceil(rate.per_minute), bucket.tokens + 1);
  }

  private hasRole(rule: Rule, caller: Caller): boolean {
    return rule.roles === undefined || (caller.role !== undefined && rule.roles.includes(caller.role));
  }
}
