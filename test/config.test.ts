import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

describe("the configuration", () => {
  it("reads servers and tool rules", () => {
    const config = parseConfig(`
servers:
  files: {command: node, args: [files-server.js]}
  tickets: {url: "http://127.0.0.1:3001/mcp"}
tools:
  files__read_file: {allow: true, kind: read}
`);
    expect(config.servers.files).toEqual({ command: "node", args: ["files-server.js"] });
    expect(config.tools.files__read_file).toEqual({ allow: true, kind: "read" });
  });

  it.each([
    ["an unknown key", "servers: {}\nrules: {}"],
    ["a server name that would break tool names", "servers:\n  Files_Server: {command: node}"],
    ["a rule without its kind", "servers: {}\ntools:\n  files__read_file: {allow: true}"],
    ["a server with neither command nor url", "servers:\n  files: {}"],
  ])("refuses %s", (_what, yaml) => {
    expect(() => parseConfig(yaml)).toThrow(/invalid configuration/);
  });
});
