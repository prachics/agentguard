/** An upstream that keeps running when its client closes stdin: only a signal stops it. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

await new McpServer({ name: "stubborn", version: "1.0.0" }).connect(new StdioServerTransport());
setInterval(() => {}, 60_000);
