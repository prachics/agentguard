import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { text } from "./helpers.js";

describe("the command line, end to end over stdio", () => {
  it("runs the example configuration between an agent and a real upstream process", async () => {
    const agent = new Client({ name: "agent", version: "1.0.0" });
    await agent.connect(new StdioClientTransport({
      command: "npx", args: ["tsx", "src/cli.ts", "--config", "examples/agentguard.yaml"],
      stderr: "pipe",
    }));
    try {
      const names = (await agent.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual(["files__read_file", "files__write_file"]);
      const read = await agent.callTool({ name: "files__read_file", arguments: { path: "notes.txt" } });
      expect(text(read)).toBe("remember the milk");
      const denied = await agent.callTool({ name: "files__delete_file", arguments: { path: "notes.txt" } });
      expect(denied.isError).toBe(true);
      const still = await agent.callTool({ name: "files__read_file", arguments: { path: "notes.txt" } });
      expect(text(still)).toBe("remember the milk");
    } finally {
      await agent.close();
    }
  }, 30_000);
});
