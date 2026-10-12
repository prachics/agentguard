import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import { type HttpGateway, type HttpOptions, serveHttp } from "../src/serve.js";
import type { Rule } from "../src/config.js";
import { Keys } from "../src/keys.js";
import { connect, transportFor } from "../src/upstream.js";
import { filesServer, inMemoryUpstream, text } from "./helpers.js";

const open: HttpGateway[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

const READ = { files__read_file: { allow: true, kind: "read" as const } };

async function start(options: HttpOptions = {}, rules: Record<string, Rule> = READ) {
  const { upstream } = await inMemoryUpstream("files", filesServer().server);
  // One policy for every session, as the CLI has it, on a fixed clock so no allowance refills.
  const policy = new Policy(rules, () => 0);
  const http = await serveHttp((caller) => createGateway([upstream], policy, undefined, caller),
    0, options);
  open.push(http);
  return { url: `http://127.0.0.1:${http.port}/mcp`, port: http.port, http };
}

async function agent(url: string, key?: string) {
  const transport = new StreamableHTTPClientTransport(new URL(url),
    key ? { requestInit: { headers: { authorization: `Bearer ${key}` } } } : undefined);
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

function initialize(url: string, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
      ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
  });
}

describe("serving over Streamable HTTP", () => {
  it("gives each client its own session, and ending one leaves the other working", async () => {
    const { url } = await start();
    const one = await agent(url);
    const two = await agent(url);
    expect(one.transport.sessionId).toBeTruthy();
    expect(one.transport.sessionId).not.toBe(two.transport.sessionId);
    await one.transport.terminateSession();
    expect(text(await two.client.callTool({ name: "files__read_file", arguments: { path: "b" } })))
      .toBe("contents of b");
    await two.client.close();
  });

  it("refuses requests that are not part of a session, and other paths", async () => {
    const { url } = await start();
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(r.status).toBe(400);
    expect((await fetch(url.replace("/mcp", "/other"))).status).toBe(404);
  });

  it("refuses a rebound Host and a foreign Origin, and accepts its own", async () => {
    const { url, port } = await start();
    // fetch cannot set Host, so the rebinding case goes through node:http.
    const { request } = await import("node:http");
    const rebound = await new Promise<number>((resolve) => {
      request({ host: "127.0.0.1", port, path: "/mcp", method: "POST",
        headers: { host: `attacker.example:${port}`, "content-type": "application/json" } },
      (res) => resolve(res.statusCode ?? 0)).end("{}");
    });
    expect(rebound).toBe(403);
    expect((await initialize(url, { origin: "http://attacker.example" })).status).toBe(403);
    expect((await initialize(url, { origin: `http://localhost:${port}` })).status).toBe(200);
  });

  it("accepts an origin it was told to allow", async () => {
    const { url } = await start({ allowedOrigins: ["https://console.example"] });
    expect((await initialize(url, { origin: "https://console.example" })).status).toBe(200);
  });

  it("closes a session left idle, and answers its ID with 404 so the client starts again", async () => {
    const { url } = await start({ idleSeconds: 0.1 });
    const init = await initialize(url);
    const session = init.headers.get("mcp-session-id") ?? "";
    await init.text();
    await new Promise((r) => setTimeout(r, 400));
    const list = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(list.status).toBe(404);
    // Initializing again with the dead ID is refused too; without it, it works.
    expect((await initialize(url, { "mcp-session-id": session })).status).toBe(404);
    const again = await initialize(url);
    expect(again.status).toBe(200);
    expect(again.headers.get("mcp-session-id")).not.toBe(session);
  });

  it("stops promptly while a client holds an event stream open", async () => {
    const { url, http } = await start();
    const init = await initialize(url);
    const session = init.headers.get("mcp-session-id") ?? "";
    await init.text();
    const events = await fetch(url, { headers: { accept: "text/event-stream",
      "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" } });
    expect(events.status).toBe(200);
    const started = Date.now();
    await http.close();
    expect(Date.now() - started).toBeLessThan(1_000);
    open.splice(open.indexOf(http), 1);
  });

  it("caps the number of open sessions", async () => {
    const { url } = await start({ maxSessions: 1 });
    await agent(url);
    expect((await initialize(url)).status).toBe(503);
  });

  it("fails to start, rather than crash, when the port is taken", async () => {
    const { port } = await start();
    await expect(serveHttp(() => createGateway([], new Policy({})), port)).rejects.toThrow(/EADDRINUSE/);
  });

  it("listens on this machine only by default", async () => {
    const http = await serveHttp(() => createGateway([], new Policy({})), 0);
    open.push(http);
    expect((http.server.address() as AddressInfo).address).toBe("127.0.0.1");
  });

  it("forwards to an upstream that itself speaks Streamable HTTP", async () => {
    const upstreamHttp = await serveHttp(() => filesServer().server.server, 0);
    open.push(upstreamHttp);
    const upstreamUrl = `http://127.0.0.1:${upstreamHttp.port}/mcp`;
    const upstream = await connect("files", transportFor({ url: upstreamUrl }));
    const http = await serveHttp(() => createGateway([upstream], new Policy(READ)), 0);
    open.push(http);
    const { client } = await agent(`http://127.0.0.1:${http.port}/mcp`);
    expect(text(await client.callTool({ name: "files__read_file", arguments: { path: "c" } })))
      .toBe("contents of c");
    await client.close();
    await upstream.client.close();
  });

  describe("with API keys", () => {
    const WRITER = "w".repeat(24);
    const READER = "r".repeat(24);
    const keys = Keys.parse(`${WRITER}:ci:writer,${READER}:dashboard:reader`);
    const rules: Record<string, Rule> = {
      files__read_file: { allow: true, kind: "read", roles: ["reader", "writer"] },
      files__write_file: { allow: true, kind: "write", roles: ["writer"] },
    };

    it("refuses a request without a known key", async () => {
      const { url } = await start({ keys }, rules);
      const none = await initialize(url);
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toBe("Bearer");
      expect((await initialize(url, { authorization: `Bearer ${"x".repeat(24)}` })).status).toBe(401);
    });

    it("refuses a request on an open session without its key, whatever the method", async () => {
      const { url } = await start({ keys }, rules);
      const opened = await initialize(url, { authorization: `Bearer ${READER}` });
      const session = opened.headers.get("mcp-session-id") ?? "";
      await opened.text();
      const on = (method: string, authorization?: string) => fetch(url, {
        method,
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
          "mcp-session-id": session, "mcp-protocol-version": "2025-06-18",
          ...(authorization ? { authorization } : {}) },
        ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) } : {}),
      });
      for (const method of ["POST", "GET", "DELETE"]) {
        expect((await on(method)).status).toBe(401);
        expect((await on(method, `Bearer ${"x".repeat(24)}`)).status).toBe(401);
      }
    });

    it("shows each key the tools its role may use", async () => {
      const { url } = await start({ keys }, rules);
      const names = async (key: string) =>
        (await (await agent(url, key)).client.listTools()).tools.map((t) => t.name).sort();
      expect(await names(WRITER)).toEqual(["files__read_file", "files__write_file"]);
      expect(await names(READER)).toEqual(["files__read_file"]);
    });

    it("keeps a session to the key that opened it, even from a key with its name and role", async () => {
      const ROTATED = "n".repeat(24);           // a second secret for the reader, as in a rotation
      const { url } = await start({ keys: Keys.parse(`${READER}:dashboard:reader,${ROTATED}:dashboard:reader`) },
        rules);
      const opened = await initialize(url, { authorization: `Bearer ${READER}` });
      const session = opened.headers.get("mcp-session-id") ?? "";
      await opened.text();
      const borrowed = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
          authorization: `Bearer ${ROTATED}`, "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(borrowed.status).toBe(403);
    });

    it("counts a caller's calls across its sessions, and each caller's apart", async () => {
      const limited: Record<string, Rule> = {
        files__read_file: { allow: true, kind: "read", rate: { per_minute: 60, burst: 2 } } };
      const { url } = await start({ keys }, limited);
      const read = async (key: string) => (await (await agent(url, key)).client.callTool(
        { name: "files__read_file", arguments: { path: "a" } })).isError ?? false;
      // A new session per call: reconnecting does not reset the allowance.
      expect([await read(WRITER), await read(WRITER), await read(WRITER)]).toEqual([false, false, true]);
      expect(await read(READER)).toBe(false);
    });

    it("shares a caller's allowance between sessions calling at the same time", async () => {
      const limited: Record<string, Rule> = {
        files__read_file: { allow: true, kind: "read", rate: { per_minute: 60, burst: 2 } } };
      const { url } = await start({ keys }, limited);
      const sessions = await Promise.all([agent(url, WRITER), agent(url, WRITER), agent(url, WRITER)]);
      const results = await Promise.all(sessions.map(({ client }) =>
        client.callTool({ name: "files__read_file", arguments: { path: "a" } })));
      expect(results.filter((r) => r.isError).length).toBe(1);
    });
  });
});
