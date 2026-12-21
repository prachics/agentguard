import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Policy } from "../src/policy.js";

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

  it("reads roles, an argument schema and a rate limit", () => {
    const config = parseConfig(`
servers: {}
tools:
  files__write_file:
    allow: true
    kind: write
    approval: false
    roles: [writer]
    args: {properties: {path: {type: string, pattern: "^notes/"}}, required: [path]}
    rate: {per_minute: 10, burst: 2}
`);
    expect(config.tools.files__write_file).toMatchObject({ roles: ["writer"], rate: { per_minute: 10, burst: 2 } });
  });

  it.each([
    ["an unknown key", "servers: {}\nrules: {}"],
    ["a server name that would break tool names", "servers:\n  Files_Server: {command: node}"],
    ["a rule without its kind", "servers: {}\ntools:\n  files__read_file: {allow: true}"],
    ["a write that does not say whether it needs approval",
      "servers: {}\ntools:\n  f__x: {allow: true, kind: write}"],
    ["a pending-approval cap of zero", "servers: {}\napprovals: {max_pending_per_caller: 0}"],
    ["a server with neither command nor url", "servers:\n  files: {}"],
    ["arguments that are not a JSON Schema",
      "servers: {}\ntools:\n  f__x: {allow: true, kind: read, args: {properties: {p: {patern: x}}}}"],
    ["a rate of zero", "servers: {}\ntools:\n  f__x: {allow: true, kind: read, rate: {per_minute: 0}}"],
    ["an empty list of roles", "servers: {}\ntools:\n  f__x: {allow: true, kind: read, roles: []}"],
    ["an asynchronous argument schema",
      "servers: {}\ntools:\n  f__x: {allow: true, kind: read, args: {$async: true, properties: {p: {const: a}}}}"],
  ])("refuses %s", (_what, yaml) => {
    expect(() => parseConfig(yaml)).toThrow(/invalid configuration/);
  });

  it("loads a rule whose argument schema has an $id, as often as asked", () => {
    const config = parseConfig(`
servers: {}
tools:
  f__x: {allow: true, kind: read, args: {$id: "https://example.test/args", properties: {p: {type: string}}}}
`);
    expect(() => [new Policy(config.tools), new Policy(config.tools)]).not.toThrow();
    expect(new Policy(config.tools).decide("f__x", { p: 1 }, { name: "t" }).reason).toBe("arguments.p must be string");
  });
});
