import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AdminContext, serveAdmin } from "../src/admin.js";
import { Keys } from "../src/keys.js";
import type { Store } from "../src/store.js";
import { databaseAvailable, freshStore } from "./db.js";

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

const APPROVER = "p".repeat(24);
const AUDITOR = "q".repeat(24);
const AGENT = "r".repeat(24);
const keys = Keys.parse(`${APPROVER}:alice:approver,${AUDITOR}:carol:auditor,${AGENT}:bot:writer`);

async function admin(context: AdminContext = {}) {
  const server = await serveAdmin(store, keys, 0, context);
  const origin = `http://127.0.0.1:${server.port}`;
  const call = (path: string, key?: string, init: RequestInit = {}) => fetch(`${origin}${path}`, {
    ...init, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(init.headers ?? {}) } });
  return { server, origin, call };
}

const at = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString();

describe("the console API", () => {
  dbIt("says who the key belongs to, and refuses keys without an admin role", async () => {
    const { server, call } = await admin({ approvalTimeoutSeconds: 55 });
    try {
      expect(await (await call("/admin/me", AUDITOR)).json())
        .toEqual({ name: "carol", role: "auditor", approvalTimeoutSeconds: 55 });
      expect((await call("/admin/me", AGENT)).status).toBe(401);
      expect((await call("/admin/me")).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  dbIt("accepts its own origin, so the console it serves can call it, and no other", async () => {
    const { server, origin, call } = await admin();
    try {
      expect((await call("/admin/me", AUDITOR, { headers: { origin } })).status).toBe(200);
      expect((await call("/admin/me", AUDITOR, { headers: { origin: "http://localhost:1" } })).status).toBe(403);
      expect((await call("/admin/me", AUDITOR, { headers: { origin: "null" } })).status).toBe(403);
    } finally {
      await server.close();
    }
  });

  dbIt("filters the audit log and pages back through it", async () => {
    const { server, call } = await admin();
    try {
      for (const [tool, caller, allow] of [["files__read_file", "ci", true], ["files__write_file", "ci", false],
        ["files__write_file", "bot", false], ["files__read_file", "bot", true]] as const) {
        await store.recordAudit({ tool, caller, allow, reason: "r", at: at() });
      }
      const read = async (query: string) =>
        ((await (await call(`/admin/audit?${query}`, AUDITOR)).json()).audit as Array<{ id: string; tool: string;
          caller: string; allow: boolean }>);
      expect((await read("allow=false")).map((r) => r.caller)).toEqual(["bot", "ci"]);
      expect((await read("tool=files__read_file&caller=ci")).map((r) => r.allow)).toEqual([true]);
      const [newest, second] = await read("limit=2");
      expect((await read(`before=${second!.id}`)).length).toBe(2);
      expect((await read(`before=${newest!.id}&limit=1`))[0]!.id).toBe(second!.id);
      expect((await call("/admin/audit?allow=yes", AUDITOR)).status).toBe(400);
      expect((await call("/admin/audit?before=1;drop", AUDITOR)).status).toBe(400);
    } finally {
      await server.close();
    }
  });

  dbIt("sums up the last 24 hours", async () => {
    const { server, call } = await admin();
    try {
      await store.recordAudit({ tool: "mail__send", caller: "ci", allow: false, reason: "r", at: at(5), layer: "schema" });
      await store.recordAudit({ tool: "mail__send", caller: "ci", allow: false, reason: "r", at: at(70) });
      await store.recordAudit({ tool: "files__read", caller: "bot", allow: true, reason: "r", at: at(1) });
      await store.recordAudit({ tool: "files__read", caller: "bot", allow: true, reason: "r", at: at(60 * 30) });
      await store.requestApproval({ tool: "files__write", caller: "ci", arguments: {} }, 60_000);
      const { overview } = await (await call("/admin/overview", AUDITOR)).json();
      expect(overview).toMatchObject({ allowed: 1, refused: 2, pending: 1,
        topRefused: [{ tool: "mail__send", count: 2 }],
        byLayer: [{ layer: "schema", count: 1 }, { layer: "unknown", count: 1 }] });
      expect(overview.hours).toHaveLength(24);
      const sum = (k: "allowed" | "refused") =>
        overview.hours.reduce((n: number, h: Record<string, number>) => n + h[k]!, 0);
      expect([sum("allowed"), sum("refused")]).toEqual([1, 2]);
      expect(overview.callers).toEqual(expect.arrayContaining([{ caller: "ci", allowed: 0, refused: 2 }]));
    } finally {
      await server.close();
    }
  });

  dbIt("shows each rule, whether an upstream offers its tool, and the tools no rule names", async () => {
    const { server, call } = await admin({
      rules: { files__read_file: { allow: true, kind: "read" }, files__gone: { allow: true, kind: "write" } },
      catalog: async () => [
        { name: "files__read_file", description: "Read a file", inputSchema: { type: "object" } },
        { name: "files__delete_file", description: "Delete a file", inputSchema: { type: "object" } },
      ],
    });
    try {
      const body = await (await call("/admin/policy", AUDITOR)).json();
      expect(body.tools).toEqual([
        { name: "files__read_file", rule: { allow: true, kind: "read" }, offered: true, description: "Read a file" },
        { name: "files__gone", rule: { allow: true, kind: "write" }, offered: false, description: null },
      ]);
      expect(body.unruled).toEqual([{ name: "files__delete_file", description: "Delete a file" }]);
    } finally {
      await server.close();
    }
  });

  dbIt("still shows the policy when the upstreams cannot be listed", async () => {
    const { server, call } = await admin({ rules: { files__read_file: { allow: true, kind: "read" } },
      catalog: async () => { throw new Error("down"); } });
    try {
      const body = await (await call("/admin/policy", AUDITOR)).json();
      expect(body.error).toContain("down");
      expect(body.tools[0].offered).toBeNull();
    } finally {
      await server.close();
    }
  });

  dbIt("streams a change as approvals are asked for and decided and audit rows land", async () => {
    const { server, call } = await admin();
    try {
      const res = await call("/admin/events", AUDITOR);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      const reader = res.body!.getReader();
      let seen = "";
      const until = async (word: string) => {
        while (!seen.includes(word)) seen += new TextDecoder().decode((await reader.read()).value);
      };
      const asked = await store.requestApproval({ tool: "t", caller: "ci", arguments: {} }, 60_000);
      await until("event: approval");
      seen = "";
      await store.decide(asked.id, "approved", "alice");
      await until("event: approval");
      seen = "";
      await store.recordAudit({ tool: "t", caller: "ci", allow: true, reason: "r", at: at() });
      await until("event: audit");
      await reader.cancel();
    } finally {
      await server.close();
    }
  });
});

describe("the console's pages", () => {
  async function built() {
    const dir = await mkdtemp(join(tmpdir(), "console-"));
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>AgentGuard</title>");
    await writeFile(join(dir, "assets", "app-1234.js"), "console.log(1)");
    return dir;
  }

  dbIt("serves the console, its assets, and its index for the pages it routes itself", async () => {
    const { server, call } = await admin({ consoleDir: await built() });
    try {
      const page = await call("/approvals");
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<title>AgentGuard</title>");
      expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      const asset = await call("/assets/app-1234.js");
      expect(asset.headers.get("content-type")).toContain("text/javascript");
      expect(asset.headers.get("cache-control")).toContain("immutable");
      expect((await call("/assets/missing.js")).status).toBe(404);
      expect((await call("/", undefined, { method: "POST" })).status).toBe(405);
    } finally {
      await server.close();
    }
  });

  dbIt("never serves a file outside the console's folder", async () => {
    const { server } = await admin({ consoleDir: await built() });
    try {
      for (const path of ["/../package.json", "/%2e%2e/%2e%2e/etc/passwd", "/..%2f..%2fetc%2fpasswd"]) {
        const body = await new Promise<string>((resolve) => {
          request({ host: "127.0.0.1", port: server.port, path }, (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve(`${res.statusCode} ${text}`));
          }).end();
        });
        expect(body).not.toContain("root:");
        expect(body).not.toContain('"name"');
      }
    } finally {
      await server.close();
    }
  });

  dbIt("says how to build the console when it is not built", async () => {
    const { server, call } = await admin();
    try {
      const page = await call("/");
      expect(page.status).toBe(404);
      expect(await page.text()).toContain("npm run build:web");
    } finally {
      await server.close();
    }
  });
});
