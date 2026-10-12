import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Policy } from "../src/policy.js";
import { connect } from "../src/upstream.js";

const config = loadConfig("examples/incidentiq/agentguard.yaml");
const policy = new Policy(config.tools);
const agent = { name: "incidentiq-agent" };
const operator = { name: "on-call", role: "operator" };

describe("IncidentIQ's tools behind AgentGuard", () => {
  it("has a rule for every tool the server offers, and no other", async () => {
    const upstream = await connect("incidentiq", new StdioClientTransport({
      command: "npx", args: ["tsx", "examples/incidentiq/server.ts"], stderr: "pipe" }));
    try {
      const { tools } = await upstream.client.listTools();
      expect(tools.map((t) => `incidentiq__${t.name}`).sort()).toEqual(Object.keys(config.tools).sort());
    } finally {
      await upstream.client.close();
    }
  }, 30_000);

  it("lets the agent diagnose within bounds", () => {
    expect(policy.decide("incidentiq__get_service_logs", { service: "payment-service", level: "ERROR" },
      agent).allow).toBe(true);
    expect(policy.decide("incidentiq__get_service_logs", { service: "payment-service", limit: 5000 },
      agent).reason).toBe("arguments.limit must be <= 200");
    expect(policy.decide("incidentiq__get_metrics", { service: "../etc/passwd" }, agent).allow).toBe(false);
  });

  it("keeps the actions from the agent, and holds an operator's for an approver", () => {
    expect(policy.visible("incidentiq__restart_service", agent)).toBe(false);
    expect(policy.decide("incidentiq__restart_service",
      { service: "payment-service", reason: "pool exhausted for 10 minutes" }, agent).reason)
      .toBe("a caller without a role may not call incidentiq__restart_service");
    const scale = { service: "payment-service", replica_count: 6, reason: "capacity, not a victim" };
    expect(policy.decide("incidentiq__scale_service", scale, operator).allow).toBe(true);
    expect(policy.needsApproval("incidentiq__scale_service")).toBe(true);
    expect(policy.decide("incidentiq__scale_service", { ...scale, replica_count: 50 }, operator).reason)
      .toBe("arguments.replica_count must be <= 10");
    expect(policy.decide("incidentiq__rollback_deploy",
      { service: "payment-service", target_version: "latest", reason: "the deploy broke checkout" },
      operator).allow).toBe(false);
  });
});
