/** Connections to the upstream MCP servers the gateway sits in front of. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ServerConfig } from "./config.js";

export interface Upstream {
  name: string;
  client: Client;
}

export function transportFor(server: ServerConfig): Transport {
  if ("url" in server) return new StreamableHTTPClientTransport(new URL(server.url));
  return new StdioClientTransport({ command: server.command, args: server.args, env: server.env });
}

export async function connect(name: string, transport: Transport): Promise<Upstream> {
  const client = new Client({ name: "agentguard", version: "0.1.0" });
  await client.connect(transport);
  return { name, client };
}
