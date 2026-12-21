#!/usr/bin/env node
/**
 * The agentguard command; usage is in the README. stdout carries the stdio
 * protocol, so the gateway's own log goes to stderr as JSON lines.
 */
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { loadConfig } from "./config.js";
import { type AdminServer, serveAdmin } from "./admin.js";
import { lint } from "./check.js";
import { type AuditEvent, catalog, createGateway } from "./gateway.js";
import { Policy } from "./policy.js";
import { Keys } from "./keys.js";
import { type HttpGateway, serveHttp } from "./serve.js";
import { MemoryPins } from "./pins.js";
import { Store } from "./store.js";
import { connect, transportFor, type Upstream } from "./upstream.js";

const log = (event: object) => process.stderr.write(`${JSON.stringify(event)}\n`);
const upstreams: Upstream[] = [];
const started: Transport[] = [];   // every upstream started, whether or not it connected
let http: HttpGateway | undefined;
let admin: AdminServer | undefined;
let store: Store | undefined;
let stdio: StdioServerTransport | undefined;
let stopping: Promise<void> | undefined;

/** Stops the gateway and its upstreams. Asked again (a second signal), it waits for
 * the shutdown already under way: exiting early would leave upstreams running. */
function stop(code: number): Promise<never> {
  stopping ??= (async () => {
    await stdio?.close();
    await http?.close();
    await admin?.close();
    await Promise.allSettled(started.map((t) => t.close()));
    await store?.close().catch(() => {});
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
    admin: { type: "string" },  // the admin API's port: approvals and the audit log
    "verify-audit": { type: "boolean" },  // check the audit log's hash chain, print it, exit
    check: { type: "boolean" },  // lint the policy against what the upstreams offer, print, exit
  },
});

if (values["verify-audit"]) {
  const url = process.env.AGENTGUARD_DATABASE_URL;
  if (!url) {
    log({ event: "failed", error: "--verify-audit needs AGENTGUARD_DATABASE_URL" });
    process.exit(1);
  }
  const checking = Store.connect(url, undefined, log);
  try {
    await checking.open();
    const report = await checking.verifyAudit();
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.stderr.write(report.ok
      ? `The audit log's chain is intact: ${report.rows - report.unchained} chained rows.\n`
      : `The audit log's chain is broken at row ${report.brokenAt}: it or a row before it was changed.\n`);
    await checking.close();
    process.exit(report.ok ? 0 : 2);
  } catch (error) {
    log({ event: "failed", error: String(error) });
    process.exit(1);
  }
}

// Over stdio, stdin is read from the start, so the agent closing it is noticed while
// upstreams are still starting; what it sends meanwhile waits here for the transport.
const input = new PassThrough();
const overHttp = values.http !== undefined;
if (!overHttp && !values.check) {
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
  const adminPort = Number(values.admin);
  if (values.admin !== undefined && !(/^\d+$/.test(values.admin) && adminPort <= 65535)) {
    throw new Error(`--admin needs a port number, not ${JSON.stringify(values.admin)}`);
  }
  const adminKeys = process.env.AGENTGUARD_ADMIN_KEYS ? Keys.parse(process.env.AGENTGUARD_ADMIN_KEYS) : undefined;
  if (values.admin !== undefined && !adminKeys) throw new Error("--admin needs AGENTGUARD_ADMIN_KEYS");
  const databaseUrl = process.env.AGENTGUARD_DATABASE_URL;
  const needsApproval = Object.values(config.tools).some((rule) => rule.approval || rule.after_untrusted === "approve");
  if (!values.check && (needsApproval || values.admin !== undefined) && !databaseUrl) {
    throw new Error("approvals and the admin API need AGENTGUARD_DATABASE_URL");
  }
  if (!values.check && needsApproval && values.admin === undefined) {
    throw new Error("rules that need an approval need --admin, where approvers decide them");
  }
  if (databaseUrl) {
    store = Store.connect(databaseUrl, undefined, log);
    await store.open();
  }
  for (const [name, server] of Object.entries(config.servers)) {
    if (stopping) return;   // shutting down: start nothing more
    const transport = transportFor(server);
    started.push(transport);
    upstreams.push(await connect(name, transport));
    if (transport instanceof StdioClientTransport) log({ event: "upstream", name, pid: transport.pid });
  }
  if (stopping) return;
  if (values.check) {
    const findings = lint(config.tools, await catalog(upstreams), store ? await store.pins() : []);
    for (const f of findings) process.stdout.write(`${f.severity === "warning" ? "warning" : "note   "}  ${f.message}\n`);
    const warnings = findings.filter((f) => f.severity === "warning").length;
    process.stdout.write(warnings ? `${warnings} warning${warnings === 1 ? "" : "s"}\n` : "no warnings\n");
    await stop(warnings ? 1 : 0);
    return;
  }
  // Every decision goes to stderr and, with a database, to the audit table.
  const audit = async (event: AuditEvent) => {
    log(event);
    await store?.recordAudit(event);
  };
  // Pins are kept in Postgres when there is one, so a restart does not forget them.
  const pins = config.pinning.enabled
    ? { store: store ?? new MemoryPins(), newTools: config.pinning.new_tools }
    : undefined;
  if (pins && !store) log({ event: "warning", message: "tool pins are kept in memory and forgotten on restart" });
  const gatewayOptions = { secrets: config.secrets, pins, log };
  const approvals = store ? { store, timeoutMs: config.approvals.timeout_seconds * 1000,
    maxPending: config.approvals.max_pending_per_caller } : undefined;
  if (store && adminKeys && values.admin !== undefined) {
    // The console's build sits beside src/ and dist/ alike.
    const consoleDir = fileURLToPath(new URL("../web/dist/", import.meta.url));
    admin = await serveAdmin(store, adminKeys, adminPort, {
      rules: config.tools,
      catalog: () => catalog(upstreams),
      approvalTimeoutSeconds: config.approvals.timeout_seconds,
      pinning: config.pinning.enabled,
      newTools: config.pinning.new_tools,
      policy,
      secrets: config.secrets,
      ...(existsSync(consoleDir) ? { consoleDir } : {}),
    });
    log({ event: "admin", url: `http://127.0.0.1:${admin.port}/admin`,
      console: `http://127.0.0.1:${admin.port}/` });
  }
  if (overHttp) {
    if (!keys) log({ event: "warning", message: "AGENTGUARD_KEYS is not set: HTTP callers are anonymous" });
    http = await serveHttp((caller) => createGateway(upstreams, policy, audit, caller, approvals, gatewayOptions), port,
      { keys });
    log({ event: "listening", url: `http://127.0.0.1:${http.port}/mcp` });
  } else {
    stdio = new StdioServerTransport(input, process.stdout);
    const caller = { name: "stdio", ...(values.role ? { role: values.role } : {}) };
    await createGateway(upstreams, policy, audit, caller, approvals, gatewayOptions).connect(stdio);
  }
}

try {
  await start();
} catch (error) {
  if (!stopping) log({ event: "failed", error: String(error) });
  await stop(1);
}
