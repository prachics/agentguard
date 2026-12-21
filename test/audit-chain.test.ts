import { spawn } from "node:child_process";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Rule } from "../src/config.js";
import { AUDIT_ARGUMENTS_MAX } from "../src/gateway.js";
import { chainHash, type Store } from "../src/store.js";
import { DATABASE_URL, databaseAvailable, freshStore } from "./db.js";
import { agentThroughGateway, text } from "./helpers.js";

const available = await databaseAvailable();
const dbIt = available ? it : it.skip;

let store: Store;
let schema: string;
let drop: () => Promise<void>;
beforeEach(async () => {
  if (!available) return;
  ({ store, schema, drop } = await freshStore());
});
afterEach(async () => {
  if (available) await drop();
});

const event = (n: number) => ({ tool: "files__read_file", caller: "ci", allow: n % 2 === 0, reason: `r${n}`,
  at: new Date(Date.UTC(2026, 11, 21, 9, 0, n)).toISOString(), session: "s1",
  arguments: { path: `notes/${n}.md`, n, nested: { b: 1, a: [true, null] } } });

/** A connection that may change the audit table, as its owner could. */
async function owner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

describe("the audit chain", () => {
  dbIt("links each row to the one before it, and verifies", async () => {
    for (let n = 0; n < 5; n++) await store.recordAudit(event(n));
    const rows = (await store.audit()).reverse();
    let previous: string | null = null;
    for (const row of rows) {
      expect(row.hash).toBe(chainHash(previous, row));
      previous = row.hash!;
    }
    expect(await store.verifyAudit()).toEqual({ rows: 5, unchained: 0, ok: true, head: previous });
  });

  dbIt("finds a row its owner changed behind the triggers' back", async () => {
    for (let n = 0; n < 4; n++) await store.recordAudit(event(n));
    const [, second] = (await store.audit()).reverse();
    await owner(async (client) => {
      await client.query("ALTER TABLE audit DISABLE TRIGGER audit_no_change");
      await client.query("UPDATE audit SET allow = NOT allow WHERE id = $1", [second!.id]);
    });
    expect(await store.verifyAudit()).toMatchObject({ ok: false, brokenAt: second!.id });
  });

  dbIt("finds a row removed from the middle", async () => {
    for (let n = 0; n < 4; n++) await store.recordAudit(event(n));
    const [, second, third] = (await store.audit()).reverse();
    await owner(async (client) => {
      await client.query("ALTER TABLE audit DISABLE TRIGGER audit_no_change");
      await client.query("DELETE FROM audit WHERE id = $1", [second!.id]);
    });
    expect(await store.verifyAudit()).toMatchObject({ ok: false, brokenAt: third!.id });
  });

  dbIt("stays one chain when gateways write at the same moment", async () => {
    await Promise.all(Array.from({ length: 30 }, (_, n) => store.recordAudit(event(n))));
    expect(await store.verifyAudit()).toMatchObject({ rows: 30, ok: true });
  });

  dbIt("reads the log newest first by row number, not as text (row 10 after row 9)", async () => {
    for (let n = 0; n < 12; n++) await store.recordAudit(event(n));
    expect((await store.audit(3)).map((r) => r.reason)).toEqual(["r11", "r10", "r9"]);
  });

  dbIt("counts rows from before the chain existed apart", async () => {
    await owner((client) => client.query(
      "INSERT INTO audit (at, tool, caller, allow, reason) VALUES (now(), 't', 'ci', true, 'old')"));
    await store.recordAudit(event(1));
    expect(await store.verifyAudit()).toMatchObject({ rows: 2, unchained: 1, ok: true });
  });

  dbIt("is checked by agentguard --verify-audit, which exits 2 when it is broken", async () => {
    await store.recordAudit(event(1));
    const url = `${DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
    const run = () => new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn("node", ["--import", "tsx", "src/cli.ts", "--verify-audit"],
        { env: { ...process.env, AGENTGUARD_DATABASE_URL: url } });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.on("exit", (code) => resolve({ code, out }));
    });
    const good = await run();
    expect(good.code).toBe(0);
    expect(JSON.parse(good.out)).toMatchObject({ rows: 1, ok: true });
    await owner(async (client) => {
      await client.query("ALTER TABLE audit DISABLE TRIGGER audit_no_change");
      await client.query("UPDATE audit SET reason = 'nothing to see'");
    });
    expect((await run()).code).toBe(2);
  });
});

describe("what an audit row records", () => {
  const RULES: Record<string, Rule> = {
    files__write_file: { allow: true, kind: "write", approval: true },
    files__read_file: { allow: true, kind: "read",
      args: { properties: { path: { type: "string", pattern: "^notes/" } }, additionalProperties: true } },
  };

  dbIt("the session, the layer that refused, and the arguments with secrets masked", async () => {
    const { agent, audit } = await agentThroughGateway(RULES);
    await agent.callTool({ name: "files__read_file", arguments: { path: "notes/a", key: "AKIAIOSFODNN7EXAMPLE" } });
    await agent.callTool({ name: "files__read_file", arguments: { path: "/etc/passwd" } });
    await agent.callTool({ name: "files__delete_file", arguments: { path: "a" } });
    expect(audit).toMatchObject([
      { allow: true, arguments: { path: "notes/a", key: "[masked: aws_key]" } },
      { allow: false, layer: "schema", arguments: { path: "/etc/passwd" } },
      { allow: false, layer: "rule" },
    ]);
    expect(new Set(audit.map((a) => a.session)).size).toBe(1);
    const other = await agentThroughGateway(RULES);
    await other.agent.callTool({ name: "files__read_file", arguments: { path: "notes/b" } });
    expect(other.audit[0]!.session).not.toBe(audit[0]!.session);
  });

  dbIt("a preview of long arguments", async () => {
    const { agent, audit } = await agentThroughGateway(RULES);
    await agent.callTool({ name: "files__read_file", arguments: { path: "notes/a", pad: "x".repeat(20_000) } });
    expect(audit[0]!.arguments).toMatchObject({ truncated: true });
    expect(JSON.stringify(audit[0]!.arguments).length).toBeLessThan(AUDIT_ARGUMENTS_MAX + 200);
  });

  dbIt("and the log is read back by session and layer", async () => {
    await store.recordAudit({ ...event(1), session: "a", layer: "schema", allow: false });
    await store.recordAudit({ ...event(2), session: "b" });
    expect((await store.audit(10, { session: "a" })).map((r) => r.layer)).toEqual(["schema"]);
    expect((await store.audit(10, { layer: "schema" })).map((r) => r.session)).toEqual(["a"]);
  });
});

describe("the cap on pending approvals", () => {
  const RULES: Record<string, Rule> = { files__write_file: { allow: true, kind: "write", approval: true } };

  dbIt("refuses a caller's next call once it has as many waiting as it may", async () => {
    const { agent, audit, files } = await agentThroughGateway(RULES, { name: "bot" }, undefined,
      { store, timeoutMs: 5_000, maxPending: 2 });
    const write = (n: number) => agent.callTool({ name: "files__write_file", arguments: { path: `n${n}`, text: "x" } });
    const first = write(1);
    const second = write(2);
    for (let i = 0; i < 200 && (await store.approvals("pending")).length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const third = await write(3);
    expect(text(third)).toBe("AgentGuard refused files__write_file: bot already has 2 calls waiting for approval; " +
      "wait until they are decided");
    expect(audit.at(-1)).toMatchObject({ allow: false, layer: "approval" });
    for (const pending of await store.approvals("pending")) await store.decide(pending.id, "denied", "alice");
    await Promise.all([first, second]);
    expect(files.calls).toEqual([]);
  });

  dbIt("counts each caller apart, so one flooding agent does not block another", async () => {
    await store.requestApproval({ tool: "t", caller: "bot", arguments: {} }, 60_000, 1);
    await expect(store.requestApproval({ tool: "t", caller: "bot", arguments: {} }, 60_000, 1)).rejects.toThrow();
    await expect(store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000, 1)).resolves.toBeDefined();
  });
});
