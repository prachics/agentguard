import { describe, expect, it } from "vitest";
import { agentThroughGateway, text } from "./helpers.js";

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
});
