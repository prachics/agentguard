/** Whether a tool call may go ahead, and why. Deny by default. */
import type { Rule } from "./config.js";

export interface Decision {
  allow: boolean;
  reason: string;
}

export class Policy {
  constructor(private readonly rules: Record<string, Rule>) {}

  decide(tool: string): Decision {
    const rule = this.rules[tool];
    if (!rule) return { allow: false, reason: `no rule for ${tool}; denied by default` };
    if (!rule.allow) return { allow: false, reason: `${tool} is denied by policy` };
    return { allow: true, reason: `${tool} is allowed (${rule.kind})` };
  }
}
