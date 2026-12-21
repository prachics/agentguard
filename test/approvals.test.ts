import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { serveAdmin } from "../src/admin.js";
import type { Rule } from "../src/config.js";
import { Keys } from "../src/keys.js";
import type { Store } from "../src/store.js";
import { databaseAvailable, freshStore } from "./db.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createGateway } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import { agentThroughGateway, filesServer, inMemoryUpstream, text } from "./helpers.js";

async function agentFor(gateway: ReturnType<typeof createGateway>) {
  const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await gateway.connect(gatewaySide);
  const agent = new Client({ name: "agent", version: "1.0.0" });
  await agent.connect(agentSide);
  return agent;
}

const available = await databaseAvailable();
const dbIt = available ? it : it.skip;

let store: Store;
let drop: () => Promise<void>;
beforeEach(async () => {
  if (!available) return;
  ({ store, drop } = await freshStore());
});
afterEach(async () => {
  if (available) await drop();
});

const RULES: Record<string, Rule> = {
  files__write_file: { allow: true, kind: "write", approval: true },
  files__read_file: { allow: true, kind: "read" },
};
const WRITE = { name: "files__write_file", arguments: { path: "notes/a", text: "hi" } };

/** Wait for the call to show up as pending, then decide it. */
async function decideWhenAsked(decision: "approved" | "denied", by: string, note?: string) {
  for (let i = 0; i < 200; i++) {
    const [pending] = await store.approvals("pending");
    if (pending) return store.decide(pending.id, decision, by, note);
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("no approval was asked for");
}

describe("approvals", () => {
  dbIt("holds a write until an approver approves it, then forwards it once", async () => {
    const { agent, files, audit } = await agentThroughGateway(RULES, { name: "ci", role: "writer" }, undefined,
      { store, timeoutMs: 5_000 });
    const call = agent.callTool(WRITE);
    const decided = await decideWhenAsked("approved", "alice");
    const result = await call;
    expect(result.isError ?? false).toBe(false);
    expect(files.calls).toEqual(['write_file notes/a "hi"']);
    expect(audit).toMatchObject([{ tool: "files__write_file", caller: "ci", allow: true,
      reason: "approved by alice", approval: decided!.id }]);
    const [asked] = await store.approvals();
    expect(asked).toMatchObject({ caller: "ci", role: "writer", arguments: { path: "notes/a", text: "hi" } });
  });

  dbIt("asks for no approval when the role or the arguments are refused first", async () => {
    const strict: Record<string, Rule> = {
      files__write_file: { allow: true, kind: "write", approval: true, roles: ["writer"],
        args: { properties: { path: { type: "string", pattern: "^notes/" } } } } };
    const reader = await agentThroughGateway(strict, { name: "dash", role: "reader" }, undefined,
      { store, timeoutMs: 5_000 });
    expect(text(await reader.agent.callTool(WRITE))).toContain("role reader may not call");
    const writer = await agentThroughGateway(strict, { name: "ci", role: "writer" }, undefined,
      { store, timeoutMs: 5_000 });
    expect(text(await writer.agent.callTool({ name: "files__write_file",
      arguments: { path: "/etc/passwd", text: "x" } }))).toContain("must match pattern");
    expect(await store.approvals()).toEqual([]);
  });

  dbIt("does not let an approval spend past the rate limit, and calls nothing while waiting", async () => {
    const limited: Record<string, Rule> = {
      files__write_file: { allow: true, kind: "write", approval: true, rate: { per_minute: 1 } } };
    const { agent, files } = await agentThroughGateway(limited, { name: "ci" }, () => 0,
      { store, timeoutMs: 5_000 });
    const first = agent.callTool(WRITE);
    for (let i = 0; i < 200 && !(await store.approvals("pending")).length; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(files.calls).toEqual([]);                       // nothing runs while it waits
    await decideWhenAsked("approved", "alice");
    await first;
    const second = agent.callTool(WRITE);
    await decideWhenAsked("approved", "alice");
    expect(text(await second)).toContain("reached the limit of 1 calls a minute");
    expect(files.calls).toHaveLength(1);
  });

  dbIt("keeps the approval with a refusal when an approved write cannot be written down", async () => {
    const events: Array<{ allow: boolean; reason: string; approval?: string }> = [];
    let failAllow = true;
    const audit = async (event: { allow: boolean; reason: string; approval?: string }) => {
      events.push(event);
      if (event.allow && failAllow) throw new Error("disk full");
    };
    const files = filesServer();
    const { upstream } = await inMemoryUpstream("files", files.server);
    const agent = await agentFor(createGateway([upstream], new Policy(RULES), audit, { name: "ci" },
      { store, timeoutMs: 5_000 }));
    const call = agent.callTool(WRITE);
    const decided = await decideWhenAsked("approved", "alice");
    expect(text(await call)).toContain("could not be written to the audit log");
    expect(events.map((e) => [e.allow, e.approval])).toEqual([[true, decided!.id], [false, decided!.id]]);
    expect(files.calls).toEqual([]);
    failAllow = false;
  });

  dbIt("refuses a denied write with the approver's reason, without calling the tool", async () => {
    const { agent, files, audit } = await agentThroughGateway(RULES, { name: "ci" }, undefined,
      { store, timeoutMs: 5_000 });
    const call = agent.callTool(WRITE);
    await decideWhenAsked("denied", "bob", "not on a Friday");
    expect(text(await call)).toBe("AgentGuard refused files__write_file: denied by bob: not on a Friday");
    expect(files.calls).toEqual([]);
    expect(audit).toMatchObject([{ allow: false, reason: "denied by bob: not on a Friday" }]);
  });

  dbIt("refuses a write nobody decides in time", async () => {
    const { agent, files } = await agentThroughGateway(RULES, { name: "ci" }, undefined,
      { store, timeoutMs: 200 });
    expect(text(await agent.callTool(WRITE))).toBe(
      "AgentGuard refused files__write_file: no approver decided within 0.2 s");
    expect(files.calls).toEqual([]);
    expect((await store.approvals())[0]?.status).toBe("expired");
  });

  dbIt("cancels the approval when the agent cancels its call", async () => {
    const { agent, files } = await agentThroughGateway(RULES, { name: "ci" }, undefined,
      { store, timeoutMs: 5_000 });
    const controller = new AbortController();
    const call = agent.callTool(WRITE, undefined, { signal: controller.signal });
    for (let i = 0; i < 200 && !(await store.approvals("pending")).length; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    controller.abort();
    await expect(call).rejects.toThrow();
    for (let i = 0; i < 200 && (await store.approvals("pending")).length; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await store.approvals())[0]?.status).toBe("cancelled");
    expect(files.calls).toEqual([]);
  });

  dbIt("refuses a write that needs approval when approvals are not set up", async () => {
    const { agent, files } = await agentThroughGateway(RULES, { name: "ci" });
    expect(text(await agent.callTool(WRITE))).toContain("needs an approval, and approvals are not set up");
    expect(files.calls).toEqual([]);
  });

  dbIt("lets reads through without asking anyone", async () => {
    const { agent } = await agentThroughGateway(RULES, { name: "ci" }, undefined, { store, timeoutMs: 5_000 });
    expect(text(await agent.callTool({ name: "files__read_file", arguments: { path: "a" } })))
      .toBe("contents of a");
    expect(await store.approvals()).toEqual([]);
  });
});

describe("writing decisions down", () => {
  /** An audit sink the test resolves or rejects by hand. */
  function sink() {
    const pending: Array<{ allow: boolean; settle: (ok: boolean) => void }> = [];
    const audit = (event: { allow: boolean }) => new Promise<void>((resolve, reject) => {
      pending.push({ allow: event.allow, settle: (ok) => (ok ? resolve() : reject(new Error("disk full"))) });
    });
    return { pending, audit };
  }

  async function settled(pending: unknown[], count: number) {
    for (let i = 0; i < 200 && pending.length < count; i++) await new Promise((r) => setTimeout(r, 5));
    expect(pending.length).toBe(count);
  }

  it("forwards a call only once its allow is written", async () => {
    const { pending, audit } = sink();
    const files = filesServer();
    const { upstream } = await inMemoryUpstream("files", files.server);
    const agent = await agentFor(createGateway([upstream], new Policy(RULES), audit));
    const call = agent.callTool({ name: "files__read_file", arguments: { path: "a" } });
    await settled(pending, 1);
    expect(files.calls).toEqual([]);                       // not while the write is pending
    pending[0]!.settle(true);
    expect(text(await call)).toBe("contents of a");
    expect(files.calls).toEqual(["read_file a"]);
  });

  it("refuses a call whose allow cannot be written, and gives back its allowance", async () => {
    const { pending, audit } = sink();
    const files = filesServer();
    const { upstream } = await inMemoryUpstream("files", files.server);
    const once: Record<string, Rule> = { files__read_file: { allow: true, kind: "read", rate: { per_minute: 1 } } };
    const agent = await agentFor(createGateway([upstream], new Policy(once, () => 0), audit));
    const first = agent.callTool({ name: "files__read_file", arguments: { path: "a" } });
    await settled(pending, 1);
    pending[0]!.settle(false);
    await settled(pending, 2);                             // the refusal is written down too
    expect(pending[1]!.allow).toBe(false);
    pending[1]!.settle(true);
    expect(text(await first)).toContain("could not be written to the audit log: disk full");
    const second = agent.callTool({ name: "files__read_file", arguments: { path: "a" } });
    await settled(pending, 3);
    pending[2]!.settle(true);
    expect(text(await second)).toBe("contents of a");     // the allowance was given back
    expect(files.calls).toEqual(["read_file a"]);
  });

  it("does not forward a call cancelled while its allow was written, and gives back its allowance",
    async () => {
      const { pending, audit } = sink();
      const files = filesServer();
      const { upstream } = await inMemoryUpstream("files", files.server);
      const once: Record<string, Rule> = {
        files__read_file: { allow: true, kind: "read", rate: { per_minute: 1 } } };
      const agent = await agentFor(createGateway([upstream], new Policy(once, () => 0), audit));
      const controller = new AbortController();
      const first = agent.callTool({ name: "files__read_file", arguments: { path: "a" } }, undefined,
        { signal: controller.signal });
      await settled(pending, 1);
      controller.abort();
      await expect(first).rejects.toThrow();
      pending[0]!.settle(true);
      await settled(pending, 2);                           // the cancellation, written down
      expect(pending[1]!.allow).toBe(false);
      pending[1]!.settle(true);
      const second = agent.callTool({ name: "files__read_file", arguments: { path: "a" } });
      await settled(pending, 3);
      pending[2]!.settle(true);
      expect(text(await second)).toBe("contents of a");   // the allowance was given back
      expect(files.calls).toEqual(["read_file a"]);
    });

  it("still refuses a denied call when its refusal cannot be written", async () => {
    const { pending, audit } = sink();
    const { upstream } = await inMemoryUpstream("files", filesServer().server);
    const agent = await agentFor(createGateway([upstream], new Policy(RULES), audit));
    const call = agent.callTool({ name: "files__delete_file", arguments: { path: "a" } });
    await settled(pending, 1);
    pending[0]!.settle(false);
    expect(text(await call)).toContain("no rule for files__delete_file");
  });
});

describe("approvals and the secret guard", () => {
  dbIt("stores arguments masked, so an approver never sees a secret the tool will get", async () => {
    const { agent, files } = await agentThroughGateway(RULES, { name: "ci" }, undefined,
      { store, timeoutMs: 5_000 }, { secrets: { arguments: "off", results: "off" } });
    const call = agent.callTool({ name: "files__write_file",
      arguments: { path: "notes/a", text: "AKIAIOSFODNN7EXAMPLE" } });
    const decided = await decideWhenAsked("approved", "alice");
    expect(decided!.arguments).toEqual({ path: "notes/a", text: "[masked: aws_key]" });
    await call;
    expect(files.calls).toEqual(['write_file notes/a "AKIAIOSFODNN7EXAMPLE"']);
  });
});

describe("the admin API", () => {
  const APPROVER = "p".repeat(24);
  const AUDITOR = "q".repeat(24);
  const keys = Keys.parse(`${APPROVER}:alice:approver,${AUDITOR}:carol:auditor`);

  async function admin() {
    const server = await serveAdmin(store, keys, 0);
    const base = `http://127.0.0.1:${server.port}/admin`;
    const call = (path: string, key?: string, init: RequestInit = {}) => fetch(`${base}${path}`, {
      ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.headers ?? {}) } });
    return { server, call };
  }

  dbIt("lets an approver decide, once, and an auditor only read", async () => {
    const { server, call } = await admin();
    try {
      const asked = await store.requestApproval({ tool: "files__write_file", caller: "ci", arguments: {} }, 60_000);
      expect((await call("/approvals?status=pending")).status).toBe(401);
      const listed = await (await call("/approvals?status=pending", AUDITOR)).json();
      expect(listed.approvals.map((a: { id: string }) => a.id)).toEqual([asked.id]);
      expect((await call(`/approvals/${asked.id}/approve`, AUDITOR, { method: "POST" })).status).toBe(403);
      const approved = await call(`/approvals/${asked.id}/deny`, APPROVER, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ note: "no" }) });
      expect(approved.status).toBe(200);
      expect((await approved.json()).approval).toMatchObject({ status: "denied", decided_by: "alice", note: "no" });
      expect((await call(`/approvals/${asked.id}/approve`, APPROVER, { method: "POST" })).status).toBe(409);
      expect((await call(`/approvals/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}/approve`, APPROVER,
        { method: "POST" })).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  dbIt("shows the audit log to its readers", async () => {
    const { server, call } = await admin();
    try {
      await store.recordAudit({ tool: "files__read_file", caller: "ci", allow: true, reason: "allowed",
        at: new Date().toISOString() });
      const { audit } = await (await call("/audit?limit=10", AUDITOR)).json();
      expect(audit).toMatchObject([{ tool: "files__read_file", caller: "ci", allow: true }]);
      expect((await call("/audit?limit=0", AUDITOR)).status).toBe(400);
    } finally {
      await server.close();
    }
  });

  dbIt("refuses requests from a browser page or for another host", async () => {
    const { server, call } = await admin();
    try {
      expect((await call("/audit", AUDITOR, { headers: { origin: "http://attacker.example" } })).status).toBe(403);
      const { request } = await import("node:http");
      const status = await new Promise<number>((resolve) => {
        request({ host: "127.0.0.1", port: server.port, path: "/admin/audit",
          headers: { host: "attacker.example", authorization: `Bearer ${AUDITOR}` } },
        (res) => resolve(res.statusCode ?? 0)).end();
      });
      expect(status).toBe(403);
    } finally {
      await server.close();
    }
  });
});
