import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Rule } from "../src/config.js";
import type { Store } from "../src/store.js";
import { databaseAvailable, freshStore } from "./db.js";
import { agentThroughGateway, text } from "./helpers.js";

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

// read_file stands for a tool whose output someone else wrote (a web page, an email).
const rules = (after: "approve" | "deny"): Record<string, Rule> => ({
  files__read_file: { allow: true, kind: "read", untrusted: true },
  files__write_file: { allow: true, kind: "write", approval: false, after_untrusted: after },
  files__delete_file: { allow: true, kind: "write", approval: false },
});
const WRITE = { name: "files__write_file", arguments: { path: "notes/a", text: "hi" } };
const READ = { name: "files__read_file", arguments: { path: "inbox/1" } };

async function waitForPending() {
  for (let i = 0; i < 300; i++) {
    const [pending] = await store.approvals("pending");
    if (pending) return pending;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("nothing was held");
}

describe("flow rules", () => {
  it("let a write run unheld before the session has read anything untrusted", async () => {
    const { agent, files } = await agentThroughGateway(rules("deny"));
    expect((await agent.callTool(WRITE)).isError ?? false).toBe(false);
    expect(files.calls).toEqual(['write_file notes/a "hi"']);
  });

  it("refuse it after, naming where the untrusted content came from", async () => {
    const { agent, files, audit } = await agentThroughGateway(rules("deny"));
    await agent.callTool(READ);
    const result = await agent.callTool(WRITE);
    expect(text(result)).toMatch(/^AgentGuard refused files__write_file: files__write_file may not run after this session read untrusted content from files__read_file$/);
    expect(files.calls).toEqual(["read_file inbox/1"]);
    expect(audit.at(-1)).toMatchObject({ allow: false, layer: "flow" });
  });

  it("leave tools without an after_untrusted rule alone", async () => {
    const { agent } = await agentThroughGateway(rules("deny"));
    await agent.callTool(READ);
    expect((await agent.callTool({ name: "files__delete_file", arguments: { path: "x" } })).isError ?? false)
      .toBe(false);
  });

  it("let a tool be both: the first fetch runs, the next one is judged as tainted", async () => {
    const { agent } = await agentThroughGateway({
      files__read_file: { allow: true, kind: "read", untrusted: true, after_untrusted: "deny" } });
    expect((await agent.callTool(READ)).isError ?? false).toBe(false);
    expect((await agent.callTool(READ)).isError).toBe(true);
  });

  it("taint only the session that read it", async () => {
    const first = await agentThroughGateway(rules("deny"));
    await first.agent.callTool(READ);
    const second = await agentThroughGateway(rules("deny"));
    expect((await second.agent.callTool(WRITE)).isError ?? false).toBe(false);
  });

  it("do not taint the session when the untrusted call was refused", async () => {
    const { agent } = await agentThroughGateway({ ...rules("deny"),
      files__read_file: { allow: true, kind: "read", untrusted: true,
        args: { properties: { path: { type: "string", pattern: "^notes/" } } } } });
    await agent.callTool(READ);                 // refused: inbox/ is not under notes/
    expect((await agent.callTool(WRITE)).isError ?? false).toBe(false);
  });

  it("refuse a held call when approvals are not set up, saying why", async () => {
    const { agent, files } = await agentThroughGateway(rules("approve"));
    await agent.callTool(READ);
    expect(text(await agent.callTool(WRITE))).toContain("needs an approval (held because this session read");
    expect(files.calls).toEqual(["read_file inbox/1"]);
  });

  dbIt("hold it for an approver after, with the reason shown on the approval", async () => {
    const { agent, files, audit } = await agentThroughGateway(rules("approve"), { name: "bot" }, undefined,
      { store, timeoutMs: 5_000 });
    await agent.callTool(READ);
    const call = agent.callTool(WRITE);
    const pending = await waitForPending();
    expect(pending.reason).toMatch(/^held because this session read untrusted content from files__read_file/);
    expect(pending.session).toBe(audit[0]!.session);
    await store.decide(pending.id, "approved", "alice");
    expect((await call).isError ?? false).toBe(false);
    expect(files.calls).toEqual(["read_file inbox/1", 'write_file notes/a "hi"']);
    expect(audit.at(-1)!.reason).toMatch(/^approved by alice \(held because this session read/);
  });

  it("need the database when a rule holds calls after untrusted reads", () => {
    const config = parseConfig(`
servers: {}
tools:
  web__fetch: {allow: true, kind: read, untrusted: true, after_untrusted: approve}
`);
    expect(config.tools.web__fetch).toMatchObject({ untrusted: true, after_untrusted: "approve" });
    expect(() => parseConfig("servers: {}\ntools:\n  w__x: {allow: true, kind: read, after_untrusted: ask}"))
      .toThrow(/after_untrusted/);
  });
});
