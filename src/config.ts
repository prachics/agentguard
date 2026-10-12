/**
 * The gateway's configuration: the upstream MCP servers it connects to, and a
 * rule for every tool the agent may call. A tool without a rule is denied.
 */
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

const StdioServer = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).optional(),
  })
  .strict();

const HttpServer = z.object({ url: z.string().url() }).strict();

const ToolRule = z
  .object({
    allow: z.boolean(),
    // Read tools look; write tools change something. Later milestones treat them differently.
    kind: z.enum(["read", "write"]),
  })
  .strict();

export const ConfigSchema = z
  .object({
    // Server names prefix tool names (`files__read_file`), so they are kept simple.
    servers: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.union([StdioServer, HttpServer])),
    tools: z.record(z.string(), ToolRule).default({}),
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
