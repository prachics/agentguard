/**
 * IncidentIQ's tools as an MCP server, for running its agent behind AgentGuard: the
 * same names and arguments as IncidentIQ's tools, with fixed answers in place of its
 * database. The three actions return simulated results; `executed` records them.
 */
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
const window = z.string().optional();

export function incidentiqServer() {
  const executed: string[] = [];
  const server = new McpServer({ name: "incidentiq", version: "1.0.0" });

  server.registerTool("get_service_logs", { description: "Recent log lines for a service",
    inputSchema: { service: z.string(), level: z.string().optional(), limit: z.number().optional(),
      time_window: window } }, async ({ service }) => text({ service,
    sample_lines: service === "payment-service"
      ? [{ level: "ERROR", message: "connection pool exhausted (20/20 checked out)" }] : [] }));
  server.registerTool("get_metrics", { description: "A service's metrics against yesterday; " +
    "without metric_name, every metric it reports",
  inputSchema: { service: z.string(), metric_name: z.string().nullable().optional(), time_window: window } },
  async ({ service }) => text({ service, metrics: [{ metric_name: "latency_p99_ms",
    pct_change_vs_yesterday: service === "payment-service" ? 310 : 4 }] }));
  server.registerTool("get_recent_deploys", { description: "A service's recent deploys",
    inputSchema: { service: z.string(), time_window: window } },
  async ({ service }) => text({ service, deploys: [{ version: "v2.14.0", previous_version: "v2.13.2" }] }));
  server.registerTool("get_service_dependencies", { description: "What a service calls, and what calls it",
    inputSchema: { service: z.string(), direction: z.string().optional() } },
  async ({ service }) => text({ service, downstream: ["payment-db"], upstream: ["checkout-service"] }));
  server.registerTool("search_similar_incidents", { description: "Past incidents like this one",
    inputSchema: { query: z.string(), service: z.string().nullable().optional(), limit: z.number().optional() } },
  async ({ query }) => text({ query, incidents: [] }));

  server.registerTool("restart_service", { description: "Restart a service",
    inputSchema: { service: z.string(), instance_id: z.string().nullable().optional(), reason: z.string() } },
  async ({ service }) => {
    executed.push(`restart_service ${service}`);
    return text({ action: "restart_service", service, simulated: true });
  });
  server.registerTool("scale_service", { description: "Change a service's replica count",
    inputSchema: { service: z.string(), replica_count: z.number(), reason: z.string() } },
  async ({ service, replica_count }) => {
    executed.push(`scale_service ${service} ${replica_count}`);
    return text({ action: "scale_service", service, to: replica_count, simulated: true });
  });
  server.registerTool("rollback_deploy", { description: "Roll a service back to a version",
    inputSchema: { service: z.string(), target_version: z.string(), reason: z.string() } },
  async ({ service, target_version }) => {
    executed.push(`rollback_deploy ${service} ${target_version}`);
    return text({ action: "rollback_deploy", service, to: target_version, simulated: true });
  });
  return { server, executed };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await incidentiqServer().server.connect(new StdioServerTransport());
  process.stdin.on("end", () => process.exit(0));
}
