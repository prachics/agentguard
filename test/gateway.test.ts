import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createGateway } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import { agentThroughGateway, inMemoryUpstream, text } from "./helpers.js";

async function agentFor(gateway: ReturnType<typeof createGateway>) {
  const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await gateway.connect(gatewaySide);
  const agent = new Client({ name: "agent", version: "1.0.0" });
  await agent.connect(agentSide);
  return agent;
}

const RULES = {
  files__read_file: { allow: true, kind: "read" as const },
  files__write_file: { allow: true, kind: "write" as const },
  files__delete_file: { allow: false, kind: "write" as const },
};

describe("the gateway", () => {
  it("lists only the tools the policy allows, under the server's name", async () => {
    const { agent } = await agentThroughGateway(RULES);
    const { tools } = await agent.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["files__read_file", "files__write_file"]);
    expect(tools.find((t) => t.name === "files__read_file")?.inputSchema.properties).toHaveProperty("path");
  });

  it("forwards an allowed call and returns the upstream's answer", async () => {
    const { agent, files } = await agentThroughGateway(RULES);
    const result = await agent.callTool({ name: "files__read_file", arguments: { path: "a.txt" } });
    expect(text(result)).toBe("contents of a.txt");
    expect(files.calls).toEqual(["read_file a.txt"]);
  });

  it("refuses a denied tool without reaching the upstream, and says why", async () => {
    const { agent, files, audit } = await agentThroughGateway(RULES);
    const result = await agent.callTool({ name: "files__delete_file", arguments: { path: "a.txt" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("AgentGuard refused files__delete_file: files__delete_file is denied by policy");
    expect(files.calls).toEqual([]);
    expect(audit).toMatchObject([{ tool: "files__delete_file", allow: false }]);
  });

  it("denies a tool with no rule, whether or not it exists", async () => {
    const { agent, files } = await agentThroughGateway({ files__read_file: RULES.files__read_file });
    for (const name of ["files__write_file", "files__format_disk", "other__read_file", "read_file"]) {
      const result = await agent.callTool({ name, arguments: { path: "a.txt" } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("denied by default");
    }
    expect(files.calls).toEqual([]);
  });

  it("records every decision", async () => {
    const { agent, audit } = await agentThroughGateway(RULES);
    await agent.callTool({ name: "files__read_file", arguments: { path: "a.txt" } });
    await agent.callTool({ name: "files__delete_file", arguments: { path: "a.txt" } });
    expect(audit.map((e) => [e.tool, e.allow])).toEqual([
      ["files__read_file", true],
      ["files__delete_file", false],
    ]);
    expect(audit.every((e) => !Number.isNaN(Date.parse(e.at)))).toBe(true);
  });

  it("refuses an allowed tool that no upstream offers, without asking any upstream to run it", async () => {
    const { agent, requests, audit } = await agentThroughGateway({
      ...RULES, files__missing: { allow: true, kind: "read" } });
    const result = await agent.callTool({ name: "files__missing", arguments: {} });
    expect(text(result)).toBe(
      "AgentGuard refused files__missing: no upstream offers a tool of that name");
    expect(requests).not.toContain("tools/call");
    expect(audit).toMatchObject([{ tool: "files__missing", allow: false }]);
  });

  it("forwards an allowed write", async () => {
    const { agent, files } = await agentThroughGateway(RULES);
    const result = await agent.callTool({ name: "files__write_file",
      arguments: { path: "a.txt", text: "hi" } });
    expect(text(result)).toBe("wrote a.txt");
    expect(files.calls).toEqual(["write_file a.txt"]);
  });

  it("returns the upstream's result exactly, structured content and metadata included", async () => {
    const server = new McpServer({ name: "rich", version: "1.0.0" });
    const answer = {
      content: [{ type: "text" as const, text: "42 items" }],
      structuredContent: { count: 42 },
      _meta: { source: "inventory" },
    };
    server.registerTool("count", { description: "Count", inputSchema: {},
      outputSchema: { count: z.number() } }, async () => answer);
    const { upstream } = await inMemoryUpstream("rich", server);
    const agent = await agentFor(createGateway([upstream],
      new Policy({ rich__count: { allow: true, kind: "read" } })));
    expect(await agent.callTool({ name: "rich__count", arguments: {} })).toEqual(answer);
  });

  it("follows paginated tool lists and keeps same-named tools of two servers apart", async () => {
    function paged(name: string, pages: string[][]) {
      const server = new Server({ name, version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async (request) => {
        const page = Number(request.params?.cursor ?? 0);
        const tools = (pages[page] ?? []).map((tool) => ({
          name: tool, description: `${name} ${tool}`, inputSchema: { type: "object" as const } }));
        return page + 1 < pages.length ? { tools, nextCursor: String(page + 1) } : { tools };
      });
      server.setRequestHandler(CallToolRequestSchema, async (request) => ({
        content: [{ type: "text" as const, text: `${name} ran ${request.params.name}` }] }));
      return server;
    }
    const a = await inMemoryUpstream("alpha", paged("alpha", [["search"], ["fetch"]]));
    const b = await inMemoryUpstream("beta", paged("beta", [["search"]]));
    const rules = Object.fromEntries(["alpha__search", "alpha__fetch", "beta__search"]
      .map((n) => [n, { allow: true, kind: "read" as const }]));
    const agent = await agentFor(createGateway([a.upstream, b.upstream], new Policy(rules)));
    expect((await agent.listTools()).tools.map((t) => t.name).sort())
      .toEqual(["alpha__fetch", "alpha__search", "beta__search"]);
    expect(text(await agent.callTool({ name: "beta__search", arguments: {} })))
      .toBe("beta ran search");
    expect(text(await agent.callTool({ name: "alpha__fetch", arguments: {} })))
      .toBe("alpha ran fetch");
  });
});
