import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type AuditEvent, createGateway, MAX_PAGES } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import { agentThroughGateway, filesServer, inMemoryUpstream, text } from "./helpers.js";

async function agentFor(gateway: ReturnType<typeof createGateway>) {
  const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await gateway.connect(gatewaySide);
  const agent = new Client({ name: "agent", version: "1.0.0" });
  await agent.connect(agentSide);
  return agent;
}

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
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
    const { agent, files, audit, requests } = await agentThroughGateway(RULES);
    const result = await agent.callTool({ name: "files__delete_file", arguments: { path: "a.txt" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("AgentGuard refused files__delete_file: files__delete_file is denied by policy");
    expect(files.calls).toEqual([]);
    expect(requests).toEqual([]);
    expect(audit).toMatchObject([{ tool: "files__delete_file", allow: false }]);
  });

  it("denies a tool with no rule, whether or not it exists", async () => {
    const { agent, files, requests } = await agentThroughGateway({
      files__read_file: RULES.files__read_file });
    for (const name of ["files__write_file", "files__format_disk", "other__read_file", "read_file"]) {
      const result = await agent.callTool({ name, arguments: { path: "a.txt" } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("denied by default");
    }
    expect(files.calls).toEqual([]);
    expect(requests).toEqual([]);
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

  it("does not forward a tool the upstream removed after it was listed", async () => {
    const { agent, files, requests, audit } = await agentThroughGateway(RULES);
    expect((await agent.listTools()).tools.map((t) => t.name)).toContain("files__read_file");
    files.tools.read_file.remove();
    const result = await agent.callTool({ name: "files__read_file", arguments: { path: "a.txt" } });
    expect(text(result)).toBe(
      "AgentGuard refused files__read_file: no upstream offers a tool of that name");
    expect(requests).not.toContain("tools/call");
    expect(files.calls).toEqual([]);
    expect(audit).toMatchObject([{ tool: "files__read_file", allow: false }]);
  });

  it("refuses, and records, a call whose upstream cannot list its tools", async () => {
    const server = new Server({ name: "flaky", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      throw new Error("listing is down");
    });
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }));
    const { upstream, requests } = await inMemoryUpstream("flaky", server);
    const audit: AuditEvent[] = [];
    const agent = await agentFor(createGateway([upstream],
      new Policy({ flaky__run: { allow: true, kind: "read" } }), (e) => audit.push(e)));
    const result = await agent.callTool({ name: "flaky__run", arguments: {} });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("could not list the upstream's tools: ");
    expect(text(result)).toContain("listing is down");
    expect(requests).not.toContain("tools/call");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tool: "flaky__run", allow: false });
    expect(audit[0]?.reason).toContain("listing is down");
  });

  it("calls one upstream while another cannot list its tools", async () => {
    const down = new Server({ name: "down", version: "1.0.0" }, { capabilities: { tools: {} } });
    down.setRequestHandler(ListToolsRequestSchema, async () => {
      throw new Error("listing is down");
    });
    const files = filesServer();
    const a = await inMemoryUpstream("down", down);
    const b = await inMemoryUpstream("files", files.server);
    const agent = await agentFor(createGateway([a.upstream, b.upstream], new Policy(RULES)));
    const result = await agent.callTool({ name: "files__read_file", arguments: { path: "a.txt" } });
    expect(text(result)).toBe("contents of a.txt");
    expect(a.requests).not.toContain("tools/list");
  });

  it("does not forward a call the agent cancelled while the tool list was fetched", async () => {
    let release = () => {};
    const listing = new Promise<void>((resolve) => { release = resolve; });
    let listed = false;
    const calls: string[] = [];
    const server = new Server({ name: "slow", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      listed = true;
      await listing;
      return { tools: [{ name: "write", inputSchema: { type: "object" as const } }] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      calls.push(request.params.name);
      return { content: [] };
    });
    const { upstream, requests } = await inMemoryUpstream("slow", server);
    const audit: AuditEvent[] = [];
    const agent = await agentFor(createGateway([upstream],
      new Policy({ slow__write: { allow: true, kind: "write" } }), (e) => audit.push(e)));
    const controller = new AbortController();
    const call = agent.callTool({ name: "slow__write", arguments: {} }, undefined,
      { signal: controller.signal });
    await until(() => listed);
    controller.abort();
    await expect(call).rejects.toThrow();
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual([]);
    expect(requests).not.toContain("tools/call");
    expect(audit).toMatchObject([
      { tool: "slow__write", allow: false, reason: "cancelled by the agent before it was forwarded" }]);
  });

  it("tells the upstream when the agent cancels a call it is running", async () => {
    let started = false;
    let cancelled = false;
    const server = new McpServer({ name: "slow", version: "1.0.0" });
    server.registerTool("wait", { description: "Wait", inputSchema: {} }, async (_args, extra) => {
      started = true;
      await new Promise<void>((resolve) => extra.signal.addEventListener("abort", () => resolve()));
      cancelled = true;
      return { content: [] };
    });
    const { upstream } = await inMemoryUpstream("slow", server);
    const agent = await agentFor(createGateway([upstream],
      new Policy({ slow__wait: { allow: true, kind: "read" } })));
    const controller = new AbortController();
    const call = agent.callTool({ name: "slow__wait", arguments: {} }, undefined,
      { signal: controller.signal });
    await until(() => started);
    controller.abort();
    await expect(call).rejects.toThrow();
    await until(() => cancelled);
  });

  it("follows an empty cursor, which is a cursor like any other", async () => {
    const cursors: Array<string | undefined> = [];
    const calls: string[] = [];
    const server = new Server({ name: "odd", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
      const cursor = request.params?.cursor;
      cursors.push(cursor);
      return cursor === undefined
        ? { tools: [{ name: "early", inputSchema: { type: "object" as const } }], nextCursor: "" }
        : { tools: [{ name: "late", inputSchema: { type: "object" as const } }] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      calls.push(request.params.name);
      return { content: [] };
    });
    const { upstream } = await inMemoryUpstream("odd", server);
    const rules = Object.fromEntries(["odd__early", "odd__late"]
      .map((n) => [n, { allow: true, kind: "read" as const }]));
    const agent = await agentFor(createGateway([upstream], new Policy(rules)));
    expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["odd__early", "odd__late"]);
    expect(cursors).toEqual([undefined, ""]);
    expect((await agent.callTool({ name: "odd__late", arguments: {} })).isError).toBeFalsy();
    expect(calls).toEqual(["late"]);
  });

  it("stops listing an upstream whose cursors repeat or never end", async () => {
    // Each gives up after MAX_PAGES + 5 pages, so a gateway that does not stop fails
    // the test instead of hanging it.
    function looping(next: (cursor: number) => string) {
      const server = new Server({ name: "loop", version: "1.0.0" }, { capabilities: { tools: {} } });
      let pages = 0;
      server.setRequestHandler(ListToolsRequestSchema, async (request) => {
        pages += 1;
        const nextCursor = pages < MAX_PAGES + 5 ? next(Number(request.params?.cursor ?? 0))
          : undefined;
        return { tools: [], nextCursor };
      });
      return { server, pages: () => pages };
    }
    const rules = { loop__x: { allow: true, kind: "read" as const } };
    for (const [next, pages, error] of [
      [() => "1", 2, "a tool list cursor repeated"],
      [(c: number) => String(c + 1), MAX_PAGES, `more than ${MAX_PAGES} pages of tools`],
    ] as const) {
      const upstream = looping(next);
      const { upstream: up } = await inMemoryUpstream("loop", upstream.server);
      const agent = await agentFor(createGateway([up], new Policy(rules)));
      await expect(agent.listTools()).rejects.toThrow(error);
      expect(upstream.pages()).toBe(pages);
    }
  });

  describe("with roles, argument rules and rate limits", () => {
    const rules = {
      files__read_file: { allow: true, kind: "read" as const, roles: ["reader", "writer"] },
      files__write_file: {
        allow: true, kind: "write" as const, roles: ["writer"],
        args: { properties: { path: { type: "string", pattern: "^notes/" } }, required: ["path"] },
        rate: { per_minute: 60, burst: 2 },
      },
    };
    const writer = { name: "ci", role: "writer" };

    it("lists and allows only what the caller's role may use", async () => {
      const { agent, files, requests, audit } = await agentThroughGateway(rules,
        { name: "dashboard", role: "reader" });
      expect((await agent.listTools()).tools.map((t) => t.name)).toEqual(["files__read_file"]);
      const write = await agent.callTool({ name: "files__write_file", arguments: { path: "notes/a", text: "x" } });
      expect(text(write)).toBe("AgentGuard refused files__write_file: role reader may not call files__write_file");
      expect(files.calls).toEqual([]);
      expect(requests).not.toContain("tools/call");
      expect(audit).toMatchObject([{ tool: "files__write_file", caller: "dashboard", role: "reader", allow: false }]);
    });

    it("refuses arguments outside the rule without reaching the upstream", async () => {
      const { agent, files, audit } = await agentThroughGateway(rules, writer);
      const result = await agent.callTool({ name: "files__write_file", arguments: { path: "/etc/passwd", text: "x" } });
      expect(text(result)).toBe('AgentGuard refused files__write_file: arguments.path must match pattern "^notes/"');
      expect(files.calls).toEqual([]);
      expect(audit).toMatchObject([{ caller: "ci", allow: false }]);
    });

    it("does not count a call whose tool list failed, or that the agent cancelled", async () => {
      let failListing = true;
      let open = () => {};
      let gate: Promise<void> | undefined = new Promise<void>((r) => { open = r; });
      let listed = false;
      const server = new Server({ name: "files", version: "1.0.0" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        if (failListing) {
          failListing = false;
          throw new Error("listing is down");
        }
        listed = true;
        await gate;
        return { tools: [{ name: "write_file", inputSchema: { type: "object" as const } }] };
      });
      const calls: string[] = [];
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        calls.push(request.params.name);
        return { content: [] };
      });
      const { upstream } = await inMemoryUpstream("files", server);
      const once = { files__write_file: { allow: true, kind: "write" as const, rate: { per_minute: 1 } } };
      const agent = await agentFor(createGateway([upstream], new Policy(once, () => 0), undefined, writer));
      const call = (signal?: AbortSignal) => agent.callTool({ name: "files__write_file", arguments: {} },
        undefined, signal ? { signal } : undefined);

      expect(text(await call())).toContain("could not list the upstream's tools");    // not counted
      const controller = new AbortController();
      const cancelled = call(controller.signal);                                     // not counted
      await until(() => listed);
      controller.abort();
      await expect(cancelled).rejects.toThrow();
      gate = undefined;                                                              // list at once now
      open();
      expect((await call()).isError ?? false).toBe(false);                           // the one allowed
      expect(text(await call())).toContain("reached the limit of 1 calls a minute");
      expect(calls).toEqual(["write_file"]);
    });

    it("stops a caller at the tool's rate limit, counting only calls it forwards", async () => {
      const { agent, files, audit } = await agentThroughGateway(rules, writer, () => 0);
      const call = (path: string) => agent.callTool({ name: "files__write_file", arguments: { path, text: "x" } });
      await call("/not/allowed");                                   // refused by its arguments: not counted
      const results = [await call("notes/a"), await call("notes/b"), await call("notes/c")];
      expect(results.map((r) => r.isError ?? false)).toEqual([false, false, true]);
      expect(text(results[2])).toContain("ci reached the limit of 60 calls a minute to files__write_file");
      expect(files.calls).toEqual(['write_file notes/a "x"', 'write_file notes/b "x"']);
      expect(audit.map((e) => e.allow)).toEqual([false, true, true, false]);
    });
  });

  it("forwards an allowed write", async () => {
    const { agent, files } = await agentThroughGateway(RULES);
    const result = await agent.callTool({ name: "files__write_file",
      arguments: { path: "a.txt", text: "hi" } });
    expect(text(result)).toBe("wrote a.txt");
    expect(files.calls).toEqual(['write_file a.txt "hi"']);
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

  it("passes on an upstream's tool error, and fails a call whose upstream errs", async () => {
    const server = new Server({ name: "faulty", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ["soft", "hard"]
      .map((name) => ({ name, inputSchema: { type: "object" as const } })) }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === "hard") throw new McpError(ErrorCode.InternalError, "disk on fire");
      return { content: [{ type: "text" as const, text: "no such file" }], isError: true };
    });
    const { upstream } = await inMemoryUpstream("faulty", server);
    const rules = { faulty__soft: { allow: true, kind: "read" as const },
      faulty__hard: { allow: true, kind: "read" as const } };
    const agent = await agentFor(createGateway([upstream], new Policy(rules)));
    expect(await agent.callTool({ name: "faulty__soft", arguments: {} })).toEqual(
      { content: [{ type: "text", text: "no such file" }], isError: true });
    await expect(agent.callTool({ name: "faulty__hard", arguments: {} })).rejects.toThrow("disk on fire");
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
