import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { incidentiqServer } from "../examples/incidentiq/server.js";
import { loadConfig } from "../src/config.js";
import { createGateway } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import type { Store } from "../src/store.js";
import { DATABASE_URL, databaseAvailable, freshStore } from "./db.js";
import { inMemoryUpstream, text } from "./helpers.js";

const config = loadConfig("examples/incidentiq/agentguard.yaml");
const policy = new Policy(config.tools);
const agent = { name: "incidentiq-agent" };
const operator = { name: "on-call", role: "operator" };

// IncidentIQ's tool arguments (api/incidentiq/tools: the *Args models): every argument,
// and the ones without a default. metric_name, instance_id and search's service may be null.
const CONTRACT: Record<string, { args: string[]; required: string[] }> = {
  get_service_logs: { args: ["service", "level", "limit", "time_window"], required: ["service"] },
  get_metrics: { args: ["service", "metric_name", "time_window"], required: ["service"] },
  get_recent_deploys: { args: ["service", "time_window"], required: ["service"] },
  get_service_dependencies: { args: ["service", "direction"], required: ["service"] },
  search_similar_incidents: { args: ["query", "service", "limit"], required: ["query"] },
  restart_service: { args: ["service", "instance_id", "reason"], required: ["service", "reason"] },
  scale_service: { args: ["service", "replica_count", "reason"],
    required: ["service", "replica_count", "reason"] },
  rollback_deploy: { args: ["service", "target_version", "reason"],
    required: ["service", "target_version", "reason"] },
};
const ACTIONS = {
  restart_service: { service: "payment-service", reason: "pool exhausted for 10 minutes" },
  scale_service: { service: "payment-service", replica_count: 6, reason: "capacity, not a victim" },
  rollback_deploy: { service: "payment-service", target_version: "v2.13.2",
    reason: "v2.14.0 leaks connections" },
};

describe("IncidentIQ's tools behind AgentGuard", () => {
  it("covers exactly IncidentIQ's tools and arguments, in the server and in the policy", async () => {
    const { upstream } = await inMemoryUpstream("incidentiq", incidentiqServer().server);
    const { tools } = await upstream.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(CONTRACT).sort());
    for (const tool of tools) {
      const contract = CONTRACT[tool.name]!;
      const rule = config.tools[`incidentiq__${tool.name}`]!.args as
        { properties: Record<string, unknown>; required: string[] };
      expect([tool.name, Object.keys(tool.inputSchema.properties ?? {}).sort()])
        .toEqual([tool.name, [...contract.args].sort()]);
      expect([tool.name, [...(tool.inputSchema.required ?? [])].sort()])
        .toEqual([tool.name, [...contract.required].sort()]);
      expect([tool.name, Object.keys(rule.properties).sort(), [...rule.required].sort()])
        .toEqual([tool.name, [...contract.args].sort(), [...contract.required].sort()]);
    }
    expect(Object.keys(config.tools).sort())
      .toEqual(Object.keys(CONTRACT).map((t) => `incidentiq__${t}`).sort());
  });

  it("lets the agent diagnose within bounds", () => {
    expect(policy.decide("incidentiq__get_service_logs", { service: "payment-service", level: "ERROR" },
      agent).allow).toBe(true);
    expect(policy.decide("incidentiq__get_metrics", { service: "payment-service", metric_name: null },
      agent).allow).toBe(true);
    expect(policy.decide("incidentiq__get_service_logs", { service: "payment-service", limit: 5000 },
      agent).reason).toBe("arguments.limit must be <= 200");
    expect(policy.decide("incidentiq__get_metrics", { service: "../etc/passwd" }, agent).allow).toBe(false);
  });

  it.each(Object.entries(ACTIONS))("keeps %s from the agent and holds an operator's for approval",
    (action, args) => {
      const tool = `incidentiq__${action}`;
      expect(policy.visible(tool, agent)).toBe(false);
      expect(policy.decide(tool, args, agent).reason).toBe(`a caller without a role may not call ${tool}`);
      expect(policy.decide(tool, args, operator).allow).toBe(true);
      expect(policy.needsApproval(tool)).toBe(true);
    });

  it("refuses an operator's action outside its bounds", () => {
    expect(policy.decide("incidentiq__scale_service", { ...ACTIONS.scale_service, replica_count: 50 },
      operator).reason).toBe("arguments.replica_count must be <= 10");
    expect(policy.decide("incidentiq__rollback_deploy", { ...ACTIONS.rollback_deploy, target_version: "latest" },
      operator).allow).toBe(false);
  });
});

const available = await databaseAvailable();
const dbIt = available ? it : it.skip;
let store: Store;
let drop: () => Promise<void>;
beforeEach(async () => {
  if (available) ({ store, drop } = await freshStore());
});
afterEach(async () => {
  if (available) await drop();
});

describe("IncidentIQ's actions with approvals", () => {
  dbIt("does not scale a service until an approver approves, then scales it once", async () => {
    const example = incidentiqServer();
    const { upstream } = await inMemoryUpstream("incidentiq", example.server);
    const gateway = createGateway([upstream], policy, () => {}, operator, { store, timeoutMs: 10_000 });
    const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
    await gateway.connect(gatewaySide);
    const client = new Client({ name: "agent", version: "1.0.0" });
    await client.connect(agentSide);
    const call = client.callTool({ name: "incidentiq__scale_service", arguments: ACTIONS.scale_service });
    let pending;
    for (let i = 0; i < 200 && !pending; i++) {
      [pending] = await store.approvals("pending");
      if (!pending) await new Promise((r) => setTimeout(r, 10));
    }
    expect(pending?.tool).toBe("incidentiq__scale_service");
    await new Promise((r) => setTimeout(r, 200));
    expect(example.executed).toEqual([]);                  // held: nothing has run
    await store.decide(pending!.id, "approved", "alice");
    const result = await call;
    expect(result.isError ?? false).toBe(false);
    expect(JSON.parse(text(result))).toMatchObject({ action: "scale_service", to: 6 });
    expect(example.executed).toEqual(["scale_service payment-service 6"]);
    await client.close();
  });

  dbIt("starts from the command line as the README runs it", async () => {
    const transport = new StdioClientTransport({ command: "node",
      args: ["--import", "tsx", "src/cli.ts", "--config", "examples/incidentiq/agentguard.yaml",
        "--role", "operator", "--admin", "0"], stderr: "ignore",
      env: { ...process.env as Record<string, string>, AGENTGUARD_DATABASE_URL: DATABASE_URL,
        AGENTGUARD_ADMIN_KEYS: "example-approver-key-16:alice:approver" } });
    const client = new Client({ name: "agent", version: "1.0.0" });
    await client.connect(transport);
    try {
      expect((await client.listTools()).tools).toHaveLength(8);
      const logs = await client.callTool({ name: "incidentiq__get_service_logs",
        arguments: { service: "payment-service" } });
      expect(text(logs)).toContain("connection pool exhausted");
    } finally {
      await client.close();
    }
  }, 30_000);
});
