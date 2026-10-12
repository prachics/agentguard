import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Store } from "../src/store.js";
import { DATABASE_URL, databaseAvailable, freshStore } from "./db.js";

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

const EVENT = { tool: "files__write_file", caller: "ci", role: "writer", allow: true,
  reason: "approved by alice", at: "2026-10-12T09:00:00.000Z" };

describe("the store", () => {
  dbIt("keeps the audit log append-only", async () => {
    await store.recordAudit(EVENT);
    const client = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
    await client.connect();
    try {
      for (const sql of ["UPDATE audit SET allow = false", "DELETE FROM audit", "TRUNCATE audit"]) {
        await expect(client.query(sql), sql).rejects.toThrow("the audit log is append-only");
      }
    } finally {
      await client.end();
    }
    expect(await store.audit()).toMatchObject([{ tool: "files__write_file", allow: true, reason: "approved by alice" }]);
  });

  dbIt("decides an approval once", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: { path: "a" } }, 60_000);
    expect(asked.status).toBe("pending");
    expect(await store.decide(asked.id, "approved", "alice")).toMatchObject({ status: "approved", decided_by: "alice" });
    expect(await store.decide(asked.id, "denied", "bob")).toBeUndefined();
    expect((await store.approval(asked.id))?.status).toBe("approved");
  });

  dbIt("wakes a waiting call when its approval is decided", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    setTimeout(() => void store.decide(asked.id, "denied", "bob", "not today"), 100);
    const started = Date.now();
    const decided = await store.waitForDecision(asked.id, 5_000);
    expect(decided).toMatchObject({ status: "denied", decided_by: "bob", note: "not today" });
    expect(Date.now() - started).toBeLessThan(2_000);           // woken, not timed out
  });

  dbIt("expires an approval nobody decides, and cancels one the agent gives up on", async () => {
    const late = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    expect((await store.waitForDecision(late.id, 100)).status).toBe("expired");
    const dropped = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    expect((await store.waitForDecision(dropped.id, 5_000, controller.signal)).status).toBe("cancelled");
    expect(await store.decide(late.id, "approved", "alice")).toBeUndefined();   // too late
  });

  dbIt("finds a decision made before it started waiting", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    await store.decide(asked.id, "approved", "alice");
    expect((await store.waitForDecision(asked.id, 5_000)).status).toBe("approved");
  });

  dbIt("cancels at once when the agent gave up before the wait began", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    expect((await store.waitForDecision(asked.id, 5_000, controller.signal)).status).toBe("cancelled");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  dbIt("lets one of two competing decisions land", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    const results = await Promise.all([store.decide(asked.id, "approved", "alice"),
      store.decide(asked.id, "denied", "bob"), store.decide(asked.id, "expired", null)]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  dbIt("lets no approver decide an approval whose time is up, even with nobody waiting", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 50);
    await new Promise((r) => setTimeout(r, 100));
    expect(await store.decide(asked.id, "approved", "alice")).toBeUndefined();
    expect(await store.expireOverdue()).toBe(1);                  // as on the next start
    expect((await store.approval(asked.id))?.status).toBe("expired");
  });

  dbIt("listens again after losing its connection, and still wakes the waiting call", async () => {
    const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
    const waiting = store.waitForDecision(asked.id, 10_000);
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    try {
      // Every connection of this store: the listener, and idle ones in the pool.
      const { rowCount } = await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
        [`agentguard ${schema}`]);
      expect(rowCount).toBeGreaterThan(0);
    } finally {
      await admin.end();
    }
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    await store.decide(asked.id, "approved", "alice");
    expect((await waiting).status).toBe("approved");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
