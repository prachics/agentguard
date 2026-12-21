import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveAdmin } from "../src/admin.js";
import { dryRun, lint } from "../src/check.js";
import { loadConfig, type Rule } from "../src/config.js";
import { Keys } from "../src/keys.js";
import { Policy } from "../src/policy.js";
import type { Store } from "../src/store.js";
import { databaseAvailable, freshStore } from "./db.js";

const available = await databaseAvailable();
const dbIt = available ? it : it.skip;

const RULES: Record<string, Rule> = {
  web__fetch_url: { allow: true, kind: "read", untrusted: true,
    args: { properties: { url: { type: "string", pattern: "^https://docs\\." } }, required: ["url"],
      additionalProperties: false } },
  mail__send_email: { allow: true, kind: "write", approval: false, after_untrusted: "approve",
    args: { properties: { to: { type: "string", pattern: "@acme\\.example$" }, body: { type: "string", maxLength: 500 } },
      required: ["to", "body"], additionalProperties: false } },
  files__delete_file: { allow: true, kind: "write", approval: true, roles: ["admin"], after_untrusted: "deny" },
  files__wipe: { allow: false, kind: "write" },
};
const policy = new Policy(RULES);
const GUARD = { arguments: "refuse", results: "mask" } as const;
const MAIL = { to: "bob@acme.example", body: "hi" };

describe("a dry run", () => {
  it("allows what the gateway would allow, listing each check", () => {
    const run = dryRun(policy, { tool: "mail__send_email", caller: { name: "x" }, arguments: MAIL }, { secrets: GUARD });
    expect(run).toMatchObject({ outcome: "allowed" });
    expect(run.steps.map((s) => `${s.layer}:${s.outcome}`)).toEqual(
      ["rule:pass", "secret:pass", "flow:pass", "pin:skip", "rate:skip"]);
  });

  it("stops at the check that refuses, as the gateway does", () => {
    expect(dryRun(policy, { tool: "mail__send_email", caller: { name: "x" },
      arguments: { ...MAIL, to: "eve@evil.example" } })).toMatchObject({ outcome: "refused", layer: "schema",
      reason: expect.stringContaining("arguments.to must match pattern") });
    expect(dryRun(policy, { tool: "mail__send_email", caller: { name: "x" },
      arguments: { ...MAIL, body: "card 4111 1111 1111 1111" } }, { secrets: GUARD }))
      .toMatchObject({ outcome: "refused", layer: "secret" });
    expect(dryRun(policy, { tool: "files__wipe", caller: { name: "x" }, arguments: {} }))
      .toMatchObject({ outcome: "refused", layer: "rule" });
    expect(dryRun(policy, { tool: "files__delete_file", caller: { name: "x", role: "reader" }, arguments: {} }))
      .toMatchObject({ outcome: "refused", layer: "role" });
  });

  it("shows what a tainted session would meet", () => {
    expect(dryRun(policy, { tool: "mail__send_email", caller: { name: "x" }, arguments: MAIL, tainted: true }))
      .toMatchObject({ outcome: "held", reason: "waits for an approver (held because the session read untrusted content)" });
    expect(dryRun(policy, { tool: "files__delete_file", caller: { name: "x", role: "admin" }, arguments: {},
      tainted: true })).toMatchObject({ outcome: "refused", layer: "flow" });
    expect(dryRun(policy, { tool: "files__delete_file", caller: { name: "x", role: "admin" }, arguments: {} }))
      .toMatchObject({ outcome: "held" });
  });

  it("refuses a tool whose definition changed", () => {
    const pin = { tool: "mail__send_email", hash: "h1", definition: {}, first_seen: "", accepted_by: "alice",
      accepted_at: "", pending_hash: "h2", pending_definition: {}, changed_at: "" };
    expect(dryRun(policy, { tool: "mail__send_email", caller: { name: "x" }, arguments: MAIL }, { pin }))
      .toMatchObject({ outcome: "refused", layer: "pin" });
  });
});

describe("the policy lint", () => {
  it("finds rules that let through more than they say", () => {
    const findings = lint({
      a__write: { allow: true, kind: "write", approval: false },
      a__open: { allow: true, kind: "read", args: { properties: { q: { type: "string" } } } },
      a__tight: { allow: true, kind: "read", args: { properties: { q: { type: "string", enum: ["x"] } },
        additionalProperties: false } },
      a__off: { allow: false, kind: "write" },
    });
    expect(findings.map((f) => f.message)).toEqual([
      "a__write is a write with no argument schema: any arguments reach the tool",
      "a__open's schema lets through arguments it does not name; add additionalProperties: false",
      "a__open: arguments.q is a string with no length limit or pattern",
      "no tool is marked untrusted: flow rules are not in use (see Flow rules in docs/GUIDE.md)",
    ]);
  });

  it("finds writes left unheld after untrusted reads, rules for missing tools, and tools to review", () => {
    const rules: Record<string, Rule> = { web__fetch: { allow: true, kind: "read", untrusted: true,
      args: { properties: { url: { type: "string", maxLength: 100 } }, additionalProperties: false } },
    mail__send: { allow: true, kind: "write", approval: false,
      args: { properties: { to: { type: "string", maxLength: 100 } }, additionalProperties: false } } };
    const offered = [{ name: "web__fetch", inputSchema: { type: "object" as const } },
      { name: "web__post", inputSchema: { type: "object" as const } }];
    const pin = (tool: string, accepted_by: string | null, pending_hash: string | null) => ({ tool, hash: "h",
      definition: {}, first_seen: "", accepted_by, accepted_at: null, pending_hash, pending_definition: null,
      changed_at: null });
    expect(lint(rules, offered, [pin("web__fetch", null, null), pin("x__y", "alice", "h2")])
      .map((f) => `${f.severity}: ${f.message}`)).toEqual([
      "warning: mail__send is a write that runs unheld even after the session reads web__fetch",
      "note: mail__send has a rule, but no upstream offers it",
      "note: web__post is offered but has no rule, so it is denied",
      "note: web__fetch's definition has never been reviewed",
      "warning: x__y's definition changed and waits for review",
    ]);
  });

  it("finds nothing to warn about in the injection suite's guarded policy", () => {
    expect(lint(loadConfig("injection/guarded.yaml").tools).map((f) => f.severity)).toEqual(["note"]);
  });
});

describe("the lint and dry run on the admin API, and agentguard --check", () => {
  let store: Store;
  let drop: () => Promise<void>;
  beforeEach(async () => {
    if (!available) return;
    ({ store, drop } = await freshStore());
  });
  afterEach(async () => {
    if (available) await drop();
  });
  const AUDITOR = "q".repeat(24);
  const keys = Keys.parse(`${AUDITOR}:carol:auditor`);

  dbIt("answers a dry run and a lint", async () => {
    const server = await serveAdmin(store, keys, 0, { rules: RULES, policy, secrets: GUARD,
      catalog: async () => [{ name: "web__fetch_url", inputSchema: { type: "object" } }] });
    const base = `http://127.0.0.1:${server.port}/admin`;
    const headers = { authorization: `Bearer ${AUDITOR}` };
    try {
      const checked = await (await fetch(`${base}/check`, { method: "POST", headers,
        body: JSON.stringify({ tool: "mail__send_email", arguments: MAIL, tainted: true }) })).json();
      expect(checked.result).toMatchObject({ outcome: "held" });
      expect((await fetch(`${base}/check`, { method: "POST", headers, body: "{}" })).status).toBe(400);
      const { findings } = await (await fetch(`${base}/lint`, { headers })).json();
      expect(findings).toEqual(expect.arrayContaining([
        { severity: "note", tool: "mail__send_email", message: "mail__send_email has a rule, but no upstream offers it" }]));
    } finally {
      await server.close();
    }
  });

  it("agentguard --check prints the findings and exits 1 on a warning", async () => {
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn("node", ["--import", "tsx", "src/cli.ts", "--config", "examples/agentguard.yaml", "--check"],
        { env: { ...process.env, AGENTGUARD_DATABASE_URL: "" } });
      let text = "";
      child.stdout.on("data", (c) => (text += c));
      child.on("exit", (code) => resolve({ code, text }));
    });
    expect(out.text).toContain("note     no tool is marked untrusted");
    expect(out.text).toContain("no warnings");
    expect(out.code).toBe(0);
  }, 20_000);

  it("agentguard --check exits 1 when the policy has a warning", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join((await import("node:os")).tmpdir(), "check-"));
    const config = join(dir, "loose.yaml");
    await writeFile(config, "servers:\n  files: {command: npx, args: [tsx, examples/files-server.ts]}\n" +
      "tools:\n  files__write_file: {allow: true, kind: write, approval: false}\n");
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const child = spawn("node", ["--import", "tsx", "src/cli.ts", "--config", config, "--check"],
        { env: { ...process.env, AGENTGUARD_DATABASE_URL: "" } });
      let text = "";
      child.stdout.on("data", (c) => (text += c));
      child.on("exit", (code) => resolve({ code, text }));
    });
    expect(out.text).toContain("warning  files__write_file is a write with no argument schema");
    expect(out.text).toContain("1 warning");
    expect(out.code).toBe(1);
  }, 20_000);
});
