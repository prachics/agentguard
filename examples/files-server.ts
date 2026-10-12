/** A small upstream MCP server for trying the gateway: an in-memory file store. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const store = new Map<string, string>([["notes.txt", "remember the milk"]]);
const server = new McpServer({ name: "files", version: "1.0.0" });

server.registerTool("read_file", { description: "Read a file",
  inputSchema: { path: z.string() } }, async ({ path }) => ({
  content: [{ type: "text", text: store.get(path) ?? `no such file: ${path}` }],
}));
server.registerTool("write_file", { description: "Write a file",
  inputSchema: { path: z.string(), text: z.string() } }, async ({ path, text }) => {
  store.set(path, text);
  return { content: [{ type: "text", text: `wrote ${path}` }] };
});
server.registerTool("delete_file", { description: "Delete a file",
  inputSchema: { path: z.string() } }, async ({ path }) => {
  store.delete(path);
  return { content: [{ type: "text", text: `deleted ${path}` }] };
});

await server.connect(new StdioServerTransport());
process.stdin.on("end", () => process.exit(0));    // the client went away
