#!/usr/bin/env node
/**
 * agentguard --config agentguard.yaml            serve the agent over stdio
 * agentguard --config agentguard.yaml --http 3333 serve it over Streamable HTTP
 *
 * Decisions are written to stderr as JSON lines (stdout carries the stdio protocol).
 */
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createGateway } from "./gateway.js";
import { Policy } from "./policy.js";
import { serveHttp } from "./serve.js";
import { connect, transportFor } from "./upstream.js";

const { values } = parseArgs({
  options: { config: { type: "string", default: "agentguard.yaml" }, http: { type: "string" } },
});

const config = loadConfig(values.config);
const upstreams = await Promise.all(
  Object.entries(config.servers).map(([name, server]) => connect(name, transportFor(server))),
);
const policy = new Policy(config.tools);
const audit = (event: object) => process.stderr.write(`${JSON.stringify(event)}\n`);
const makeGateway = () => createGateway(upstreams, policy, audit);

if (values.http) {
  const port = Number(values.http);
  await serveHttp(makeGateway, port);
  process.stderr.write(`agentguard listening on http://127.0.0.1:${port}/mcp\n`);
} else {
  await makeGateway().connect(new StdioServerTransport());
}
