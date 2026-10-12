import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { createGateway } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import { serveHttp } from "../src/serve.js";
import { connect } from "../src/upstream.js";
import { filesServer, text } from "./helpers.js";

const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function start() {
  const files = filesServer();
  const [toGateway, toServer] = InMemoryTransport.createLinkedPair();
  await files.server.connect(toServer);
  const upstream = await connect("files", toGateway);
  const policy = new Policy({ files__read_file: { allow: true, kind: "read" } });
  const http = await serveHttp(() => createGateway([upstream], policy), 0);
  servers.push(http);
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
}

async function agent(url: string) {
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

describe("serving over Streamable HTTP", () => {
  it("gives each client its own session and applies the policy", async () => {
    const url = await start();
    const [one, two] = [await agent(url), await agent(url)];
    expect((await one.listTools()).tools.map((t) => t.name)).toEqual(["files__read_file"]);
    expect(text(await two.callTool({ name: "files__read_file", arguments: { path: "b" } })))
      .toBe("contents of b");
    const denied = await one.callTool({ name: "files__write_file", arguments: { path: "b", text: "x" } });
    expect(denied.isError).toBe(true);
    await Promise.all([one.close(), two.close()]);
  });

  it("refuses requests that are not part of a session", async () => {
    const url = await start();
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(r.status).toBe(400);
    expect((await fetch(url.replace("/mcp", "/other"))).status).toBe(404);
  });

  it("listens on this machine only by default", async () => {
    const files = filesServer();
    const [toGateway, toServer] = InMemoryTransport.createLinkedPair();
    await files.server.connect(toServer);
    const upstream = await connect("files", toGateway);
    const http = await serveHttp(() => createGateway([upstream], new Policy({})), 0);
    servers.push(http);
    expect((http.address() as AddressInfo).address).toBe("127.0.0.1");
  });
});
