import { type ChildProcess, spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { DATABASE_URL, databaseAvailable } from "./db.js";
import { text } from "./helpers.js";

const dbIt = (await databaseAvailable()) ? it : it.skip;

const CLI = ["--import", "tsx", "src/cli.ts", "--config"];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Every gateway a test starts, and every process it reports, is killed after the
// test, however the test ended.
const spawned: Array<{ child: ChildProcess; events: Array<Record<string, unknown>> }> = [];
afterEach(() => {
  for (const { child, events } of spawned.splice(0)) {
    child.kill("SIGKILL");
    for (const e of events) {
      if (typeof e.pid === "number" && alive(e.pid)) process.kill(e.pid, "SIGKILL");
    }
  }
});

/** The CLI as a child process, with its stderr JSON lines collected. */
function gateway(config: string, ...args: string[]): { child: ChildProcess;
  events: Array<Record<string, unknown>>; exited: Promise<number | null> } {
  const child = spawn("node", [...CLI, config, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  const events: Array<Record<string, unknown>> = [];
  let buffer = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // an upstream's own stderr, not ours
      }
    }
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  spawned.push({ child, events });
  return { child, events, exited };
}

/** Resolves with the value, or rejects if it takes longer than `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms))]);
}

function pidOf(events: Array<Record<string, unknown>>, event = "upstream"): number {
  return events.find((e) => e.event === event)?.pid as number;
}

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("the command line", () => {
  it("runs the example configuration end to end and logs each decision", async () => {
    const stderr: string[] = [];
    const transport = new StdioClientTransport({
      command: "node", args: [...CLI, "examples/agentguard.yaml"], stderr: "pipe",
    });
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    const agent = new Client({ name: "agent", version: "1.0.0" });
    await agent.connect(transport);
    try {
      const names = (await agent.listTools()).tools.map((t) => t.name).sort();
      expect(names).toEqual(["files__read_file", "files__write_file"]);
      const read = await agent.callTool({ name: "files__read_file", arguments: { path: "notes.txt" } });
      expect(text(read)).toBe("remember the milk");
      const denied = await agent.callTool({ name: "files__delete_file", arguments: { path: "notes.txt" } });
      expect(denied.isError).toBe(true);
    } finally {
      await agent.close();
    }
    const decisions = stderr.join("").split("\n").filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l)).filter((e) => "tool" in e);
    expect(decisions.map((e) => [e.tool, e.allow])).toEqual([
      ["files__read_file", true], ["files__delete_file", false]]);
  }, 30_000);

  it("gives the stdio agent the role named by --role", async () => {
    const names = async (...extra: string[]) => {
      const transport = new StdioClientTransport({ command: "node",
        args: [...CLI, "test/fixtures/roles.yaml", ...extra], stderr: "ignore" });
      const agent = new Client({ name: "agent", version: "1.0.0" });
      await agent.connect(transport);
      try {
        return (await agent.listTools()).tools.map((t) => t.name);
      } finally {
        await agent.close();
      }
    };
    expect(await names("--role", "reader")).toEqual(["files__read_file"]);
    expect(await names()).toEqual([]);
  }, 30_000);

  it("refuses bad API keys before starting any upstream", async () => {
    const child = spawn("node", [...CLI, "test/fixtures/silent.yaml", "--http", "0"],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AGENTGUARD_KEYS: "short:ci:writer" } });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    spawned.push({ child, events: [] });
    const code = await within(new Promise<number | null>((r) => child.on("exit", r)), 10_000);
    expect(code).toBe(1);
    expect(stderr).toContain("the secret needs 16 characters or more");
    expect(stderr).not.toContain("unready upstream");                // never started
  }, 30_000);

  it.each(["eighty", "", "1.5", "70000"])("refuses the port %j before starting any upstream", async (port) => {
    const { events, exited } = gateway("test/fixtures/silent.yaml", "--http", port);
    expect(await within(exited, 10_000)).toBe(1);
    expect(String(events.find((e) => e.event === "failed")?.error)).toContain("--http needs a port number");
    expect(events.some((e) => e.event === "unready upstream")).toBe(false);
  }, 30_000);

  dbIt("runs with a database and admin keys but no --admin, writing decisions down", async () => {
    const schema = `cli_${Math.random().toString(36).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const transport = new StdioClientTransport({
      command: "node", args: [...CLI, "test/fixtures/stdio.yaml"], stderr: "ignore",
      env: { ...process.env as Record<string, string>,
        AGENTGUARD_DATABASE_URL: `${DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`,
        AGENTGUARD_ADMIN_KEYS: `${"p".repeat(24)}:alice:approver` },
    });
    const agent = new Client({ name: "agent", version: "1.0.0" });
    try {
      await agent.connect(transport);
      expect(text(await agent.callTool({ name: "files__read_file", arguments: { path: "notes.txt" } })))
        .toBe("remember the milk");
      const { rows } = await admin.query(`SELECT tool, allow FROM ${schema}.audit`);
      expect(rows).toEqual([{ tool: "files__read_file", allow: true }]);
    } finally {
      await agent.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  }, 30_000);

  it("refuses approvals without a database or an admin API, before starting upstreams", async () => {
    const run = async (env: Record<string, string>, ...args: string[]) => {
      const child = spawn("node", [...CLI, "test/fixtures/approvals.yaml", ...args],
        { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      spawned.push({ child, events: [] });
      const code = await within(new Promise<number | null>((r) => child.on("exit", r)), 10_000);
      return { code, stderr };
    };
    const noDb = await run({ AGENTGUARD_DATABASE_URL: "" });
    expect(noDb.code).toBe(1);
    expect(noDb.stderr).toContain("need AGENTGUARD_DATABASE_URL");
    const noAdmin = await run({ AGENTGUARD_DATABASE_URL: "postgresql://x@127.0.0.1:1/x" });
    expect(noAdmin.stderr).toContain("need --admin");
    const noKeys = await run({ AGENTGUARD_DATABASE_URL: "postgresql://x@127.0.0.1:1/x", AGENTGUARD_ADMIN_KEYS: "" },
      "--admin", "0");
    expect(noKeys.stderr).toContain("--admin needs AGENTGUARD_ADMIN_KEYS");
    expect(noKeys.stderr).not.toContain('"event":"upstream"');
  }, 30_000);

  dbIt("holds a write for approval and runs it once an approver approves", async () => {
    const schema = `cli_${Math.random().toString(36).slice(2, 10)}`;
    const admin = new pg.Client({ connectionString: DATABASE_URL });
    await admin.connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    const approver = "p".repeat(24);
    const stderr: string[] = [];
    const transport = new StdioClientTransport({
      command: "node", args: [...CLI, "test/fixtures/approvals.yaml", "--admin", "0", "--role", "writer"],
      stderr: "pipe",
      env: { ...process.env as Record<string, string>,
        AGENTGUARD_DATABASE_URL: `${DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${schema}`)}`,
        AGENTGUARD_ADMIN_KEYS: `${approver}:alice:approver` },
    });
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
    const agent = new Client({ name: "agent", version: "1.0.0" });
    try {
      await agent.connect(transport);
      const adminUrl = () => stderr.join("").split("\n").filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l)).find((e) => e.event === "admin")?.url as string | undefined;
      await until(() => adminUrl() !== undefined);
      const call = agent.callTool({ name: "files__write_file", arguments: { path: "a.txt", text: "hi" } });
      let pending: Array<{ id: string }> = [];
      for (let i = 0; i < 100 && !pending.length; i++) {
        pending = (await (await fetch(`${adminUrl()}/approvals?status=pending`,
          { headers: { authorization: `Bearer ${approver}` } })).json()).approvals;
        if (!pending.length) await new Promise((r) => setTimeout(r, 100));
      }
      const approved = await fetch(`${adminUrl()}/approvals/${pending[0]!.id}/approve`,
        { method: "POST", headers: { authorization: `Bearer ${approver}` } });
      expect(approved.status).toBe(200);
      expect(text(await call)).toBe("wrote a.txt");
      const { rows } = await admin.query(`SELECT allow, reason FROM ${schema}.audit`);
      expect(rows).toEqual([{ allow: true, reason: "approved by alice" }]);
    } finally {
      await agent.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  }, 60_000);

  it("refuses --role over HTTP, where keys carry roles", async () => {
    const { events, exited } = gateway("test/fixtures/roles.yaml", "--http", "0", "--role", "reader");
    expect(await within(exited, 10_000)).toBe(1);
    expect(String(events.find((e) => e.event === "failed")?.error)).toContain("--role is for stdio");
  }, 30_000);

  it("stops, and stops its upstream, when the agent closes stdin", async () => {
    const { child, events, exited } = gateway("test/fixtures/stdio.yaml");
    await until(() => events.some((e) => e.event === "upstream"));
    const pid = pidOf(events);
    expect(alive(pid)).toBe(true);
    child.stdin?.end();
    expect(await exited).toBe(0);
    await until(() => !alive(pid), 5_000);
  }, 30_000);

  it("closes the upstreams it started when a later one fails to start", async () => {
    const { events, exited } = gateway("test/fixtures/broken.yaml");
    expect(await exited).toBe(1);
    const pid = pidOf(events);
    expect(pid).toBeGreaterThan(0);
    expect(events.some((e) => e.event === "failed")).toBe(true);
    await until(() => !alive(pid), 5_000);
  }, 30_000);

  it("stops on SIGTERM while an HTTP client holds an event stream open", async () => {
    const { child, events, exited } = gateway("test/fixtures/stdio.yaml", "--http", "0");
    await until(() => events.some((e) => e.event === "listening"));
    const url = events.find((e) => e.event === "listening")?.url as string;
    const init = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });
    const session = init.headers.get("mcp-session-id") ?? "";
    await init.text();
    const stream = await fetch(url, { headers: { accept: "text/event-stream",
      "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" } });
    expect(stream.status).toBe(200);
    const pid = pidOf(events);
    child.kill("SIGTERM");
    expect(await within(exited, 8_000)).toBe(0);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("finishes stopping its upstreams when a second signal arrives mid-shutdown", async () => {
    const { child, events, exited } = gateway("test/fixtures/stubborn.yaml");
    await until(() => events.some((e) => e.event === "upstream"));
    const pid = pidOf(events);
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));    // the upstream is still being asked to stop
    child.kill("SIGTERM");
    expect(await within(exited, 10_000)).toBe(0);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("stops an upstream that refused to start before exiting", async () => {
    const { events, exited } = gateway("test/fixtures/refusing.yaml");
    expect(await within(exited, 10_000)).toBe(1);
    const pid = pidOf(events, "unready upstream");
    expect(pid).toBeGreaterThan(0);
    expect(events.some((e) => e.event === "failed")).toBe(true);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("stops, upstreams still starting included, when the agent closes stdin early", async () => {
    const { child, events, exited } = gateway("test/fixtures/silent.yaml");
    await until(() => events.some((e) => e.event === "unready upstream"));
    const pid = pidOf(events, "unready upstream");
    child.stdin?.end();
    expect(await within(exited, 10_000)).toBe(0);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it("stops an upstream that is still starting when a signal arrives", async () => {
    const { child, events, exited } = gateway("test/fixtures/silent.yaml");
    await until(() => events.some((e) => e.event === "unready upstream"));
    const pid = pidOf(events, "unready upstream");
    child.kill("SIGTERM");
    expect(await within(exited, 10_000)).toBe(0);
    expect(alive(pid)).toBe(false);
  }, 30_000);
});
