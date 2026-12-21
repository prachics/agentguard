/**
 * The gateway's configuration: the upstream MCP servers it connects to, and a
 * rule for every tool the agent may call. A tool without a rule is denied.
 */
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { compileArgs } from "./policy.js";

const StdioServer = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).optional(),
  })
  .strict();

const HttpServer = z.object({ url: z.string().url() }).strict();

const Rate = z
  .object({
    per_minute: z.number().positive().finite(),
    // Calls that may be made at once; the rest of the minute's calls follow as it refills.
    burst: z.number().int().min(1).optional(),
  })
  .strict();

// A write must say whether it waits for a person: forgetting is a configuration error.
const ToolRule = z
  .object({
    allow: z.boolean(),
    kind: z.enum(["read", "write"]),
    // Only callers with one of these roles may see or call the tool; any caller if absent.
    roles: z.array(z.string().min(1)).min(1).optional(),
    // A JSON Schema the call's arguments must satisfy.
    args: z.record(z.unknown()).optional(),
    rate: Rate.optional(),
    // Held until a named approver approves or denies it (needs the database).
    approval: z.boolean().optional(),
    // Flow rules. `untrusted`: what this tool returns can carry someone else's text
    // (a web page, an email, a record anyone can edit). `after_untrusted`: once the
    // session has called an untrusted tool, this one is held for approval or refused.
    untrusted: z.boolean().optional(),
    after_untrusted: z.enum(["approve", "deny"]).optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.kind === "write" && rule.allow && rule.approval === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["approval"],
        message: "a write rule must say approval: true (held for a person) or approval: false" });
    }
    if (rule.args === undefined) return;
    try {
      compileArgs(rule.args);
    } catch (error) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["args"],
        message: `not a valid JSON Schema: ${error instanceof Error ? error.message : String(error)}` });
    }
  });

export const ConfigSchema = z
  .object({
    // Server names prefix tool names (`files__read_file`), so they are kept simple.
    servers: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.union([StdioServer, HttpServer])),
    tools: z.record(z.string(), ToolRule).default({}),
    approvals: z
      .object({
        // How long a held call waits for a decision. MCP clients give up on a request
        // after their own timeout (60 s by default in the TypeScript SDK).
        timeout_seconds: z.number().positive().max(3600).default(55),
        // Calls one caller may have waiting at once, so an injected agent cannot bury
        // the real one under a flood of requests.
        max_pending_per_caller: z.number().int().min(1).max(1000).default(5),
      })
      .strict()
      .default({}),
    // Tool pinning (src/pins.ts): a changed tool definition is held until an approver
    // accepts it; a new one is trusted meanwhile, or held too.
    pinning: z
      .object({
        enabled: z.boolean().default(true),
        new_tools: z.enum(["trust", "hold"]).default("trust"),
      })
      .strict()
      .default({}),
    // The secret guard (src/secrets.ts): built-in detectors for keys, tokens and card numbers.
    secrets: z
      .object({
        // Refuse a call whose arguments carry one.
        arguments: z.enum(["refuse", "off"]).default("refuse"),
        // Mask them in tool output before the agent reads it.
        results: z.enum(["mask", "off"]).default("mask"),
      })
      .strict()
      .default({}),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type ServerConfig = Config["servers"][string];
export type Rule = z.infer<typeof ToolRule>;

export function parseConfig(text: string): Config {
  const result = ConfigSchema.safeParse(parse(text));
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new Error(`invalid configuration:\n  ${problems.join("\n  ")}`);
  }
  return result.data;
}

export function loadConfig(path: string): Config {
  return parseConfig(readFileSync(path, "utf8"));
}
