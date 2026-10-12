#!/usr/bin/env node
/**
 * The agentguard command; usage is in the README. stdout carries the stdio
 * protocol, so the gateway's own log goes to stderr as JSON lines.
 */
import { PassThrough } from "node:stream";
import { parseArgs } from "node:util";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { loadConfig } from "./config.js";
import { createGateway } from "./gateway.js";
import { Policy } from "./policy.js";
import { Keys } from "./keys.js";
import { type HttpGateway, serveHttp } from "./serve.js";
import { connect, transportFor, type Upstream } from "./upstream.js";

const log = (event: object) => process.stderr.write(`${JSON.stringify(event)}\n`);
const upstreams: Upstream[] = [];
const started: Transport[] = [];   // every upstream started, whether or not it connected
let http: HttpGateway | undefined;
let stdio: StdioServerTransport | undefined;
let stopping: Promise<void> | undefined;

/** Stops the gateway and its upstreams. Asked again (a second signal), it waits for
 * the shutdown already under way: exiting early would leave upstreams running. */
function stop(code: number): Promise<never> {
  stopping ??= (async () => {
    await stdio?.close();
    await http?.close();
    await Promise.allSettled(started.map((t) => t.close()));
    log({ event: "stopped", code });
  })();
  return stopping.finally(() => process.exit(code)) as Promise<never>;
}

process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

const { values } = parseArgs({
  options: {
    config: { type: "string", default: "agentguard.yaml" },
    http: { type: "string" },
    role: { type: "string" },   // the stdio caller's role; HTTP callers get theirs from their key
  },
});

// Over stdio, stdin is read from the start, so the agent closing it is noticed while
// upstreams are still starting; what it sends meanwhile waits here for the transport.
const input = new PassThrough();
const overHttp = values.http !== undefined;
if (!overHttp) {
  process.stdin.pipe(input);
  process.stdin.on("end", () => void stop(0));
}

async function start(): Promise<void> {
  // The configuration, keys, port and flags are checked before any upstream starts.
  const config = loadConfig(values.config);
  const policy = new Policy(config.tools);
  let keys: Keys | undefined;
  const port = Number(values.http);
  if (overHttp && !(/^\d+$/.test(values.http ?? "") && port <= 65535)) {
    throw new Error(`--http needs a port number, not ${JSON.stringify(values.http)}`);
  }
  if (overHttp) {
    if (values.role) throw new Error("--role is for stdio; over HTTP, roles come from AGENTGUARD_KEYS");
    const spec = process.env.AGENTGUARD_KEYS;
    keys = spec ? Keys.parse(spec) : undefined;
  }
  for (const [name, server] of Object.entries(config.servers)) {
    if (stopping) return;   // shutting down: start nothing more
    const transport = transportFor(server);
    started.push(transport);
    upstreams.push(await connect(name, transport));
    if (transport instanceof StdioClientTransport) log({ event: "upstream", name, pid: transport.pid });
  }
  if (stopping) return;
  if (overHttp) {
    if (!keys) log({ event: "warning", message: "AGENTGUARD_KEYS is not set: HTTP callers are anonymous" });
    http = await serveHttp((caller) => createGateway(upstreams, policy, log, caller), port, { keys });
    log({ event: "listening", url: `http://127.0.0.1:${http.port}/mcp` });
  } else {
    stdio = new StdioServerTransport(input, process.stdout);
    const caller = { name: "stdio", ...(values.role ? { role: values.role } : {}) };
    await createGateway(upstreams, policy, log, caller).connect(stdio);
  }
}

try {
  await start();
} catch (error) {
  if (!stopping) log({ event: "failed", error: String(error) });
  await stop(1);
}
