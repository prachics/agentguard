import { describe, expect, it } from "vitest";
import type { Rule } from "../src/config.js";
import { Policy } from "../src/policy.js";

const writer = { name: "ci", role: "writer" };
const reader = { name: "dashboard", role: "reader" };

const RULES: Record<string, Rule> = {
  files__write_file: {
    allow: true, kind: "write", roles: ["writer"],
    args: { type: "object", properties: { path: { type: "string", pattern: "^notes/" },
      text: { type: "string", maxLength: 100 } }, required: ["path", "text"], additionalProperties: false },
    rate: { per_minute: 6, burst: 2 },
  },
  files__read_file: { allow: true, kind: "read" },
};

describe("the policy", () => {
  it("lets only the named roles see and call a tool", () => {
    const policy = new Policy(RULES);
    const args = { path: "notes/a", text: "hi" };
    expect(policy.decide("files__write_file", args, writer).allow).toBe(true);
    expect(policy.decide("files__write_file", args, reader))
      .toEqual({ allow: false, reason: "role reader may not call files__write_file", layer: "role" });
    expect(policy.decide("files__write_file", args, { name: "stdio" }).reason)
      .toBe("a caller without a role may not call files__write_file");
    expect([policy.visible("files__write_file", writer), policy.visible("files__write_file", reader)])
      .toEqual([true, false]);
    expect(policy.visible("files__read_file", { name: "stdio" })).toBe(true);   // no roles: anyone
  });

  it.each([
    [{ path: "secrets/key", text: "x" }, 'arguments.path must match pattern "^notes/"'],
    [{ path: "notes/a" }, "arguments must have required property 'text'"],
    [{ path: "notes/a", text: "x", mode: "append" }, "arguments must NOT have additional properties"],
    [{ path: "notes/a", text: "x".repeat(101) }, "arguments.text must NOT have more than 100 characters"],
    [undefined, "arguments must have required property 'path'"],
  ])("refuses arguments outside the tool's schema: %j", (args, reason) => {
    expect(new Policy(RULES).decide("files__write_file", args, writer)).toEqual({ allow: false, reason, layer: "schema" });
  });

  it("limits each caller's calls to a tool, refilling over the minute", () => {
    let now = 0;
    const policy = new Policy(RULES, () => now);
    const admit = (caller = writer) => policy.admit("files__write_file", caller).allow;
    expect([admit(), admit(), admit()]).toEqual([true, true, false]);       // burst of 2
    expect(policy.admit("files__write_file", writer).reason)
      .toBe("ci reached the limit of 6 calls a minute to files__write_file; try again in 10 s");
    expect(admit({ name: "other", role: "writer" })).toBe(true);           // per caller
    now = 10;                                                              // 6 a minute: one per 10 s
    expect([admit(), admit()]).toEqual([true, false]);
    expect(policy.admit("files__read_file", writer).allow).toBe(true);     // no limit set
  });

  it("does not use up the allowance when it only decides", () => {
    const policy = new Policy(RULES, () => 0);
    for (let i = 0; i < 5; i++) policy.decide("files__write_file", { path: "notes/a", text: "x" }, writer);
    expect(policy.admit("files__write_file", writer).allow).toBe(true);
  });

  it("keeps each tool's allowance apart, starts full at the minute's calls, and refills no further", () => {
    let now = 0;
    const rules: Record<string, Rule> = {
      a: { allow: true, kind: "read", rate: { per_minute: 3 } },        // burst defaults to 3
      b: { allow: true, kind: "read", rate: { per_minute: 60, burst: 1 } },
    };
    const policy = new Policy(rules, () => now);
    const take = (tool: string) => policy.admit(tool, writer).allow;
    expect([take("a"), take("a"), take("a"), take("a")]).toEqual([true, true, true, false]);
    expect(take("b")).toBe(true);                                        // a's limit is a's
    now = 3600;                                                          // an hour idle
    expect([take("a"), take("a"), take("a"), take("a")]).toEqual([true, true, true, false]);
  });

  it("refuses an asynchronous argument schema, whose result would read as a pass", () => {
    const rules: Record<string, Rule> = {
      f__x: { allow: true, kind: "write", args: { $async: true, properties: { p: { const: "allowed" } } } } };
    expect(() => new Policy(rules)).toThrow("asynchronous schemas ($async) are not supported");
  });
});
