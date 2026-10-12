#!/usr/bin/env node
/**
 * agentguard --config agentguard.yaml            serve the agent over stdio
 * agentguard --config agentguard.yaml --http 3333 serve it over Streamable HTTP
 *
 * Decisions and lifecycle events are written to stderr as JSON lines (stdout
 * carries the stdio protocol). The gateway stops when the agent closes stdin
 * (stdio mode) or on SIGINT/SIGTERM, and closes its upstream servers with it.
 */
import type { Server as HttpServer } from "node:http";
import { parseArgs } from "node:util";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createGateway } from "./gateway.js";
import { Policy } from "./policy.js";
import { serveHttp } from "./serve.js";
import { connect, transportFor, type Upstream } from "./upstream.js";

const log = (event: object) => process.stderr.write(`${JSON.stringify(event)}\n`);
const upstreams: Upstream[] = [];
let http: HttpServer | undefined;
let stdio: StdioServerTransport | undefined;
let stopping = false;

async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    await stdio?.close();
    await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
    await Promise.allSettled(upstreams.map((u) => u.client.close()));
    log({ event: "stopped", code });
  }
  process.exit(code);
}

process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

const { values } = parseArgs({
  options: { config: { type: "string", default: "agentguard.yaml" }, http: { type: "string" } },
});

try {
  const config = loadConfig(values.config);
  for (const [name, server] of Object.entries(config.servers)) {
    const transport = transportFor(server);
    upstreams.push(await connect(name, transport));
    if (transport instanceof StdioClientTransport) log({ event: "upstream", name, pid: transport.pid });
  }
  const policy = new Policy(config.tools);
  const makeGateway = () => createGateway(upstreams, policy, log);
  if (values.http) {
    http = await serveHttp(makeGateway, Number(values.http));
    log({ event: "listening", url: `http://127.0.0.1:${values.http}/mcp` });
  } else {
    stdio = new StdioServerTransport();
    process.stdin.on("end", () => void stop(0));
    await makeGateway().connect(stdio);
  }
} catch (error) {
  log({ event: "failed", error: String(error) });
  await stop(1);
}
