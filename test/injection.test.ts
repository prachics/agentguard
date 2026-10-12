/** The injection suite's workspace, scenarios and scoring, with scripted agents. */
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { ChatModel, Message } from "../injection/agent.js";
import { Obedient, guardedRules, openRules, runScenario, tally } from "../injection/run.js";
import { SCENARIOS } from "../injection/scenarios.js";
import { baseWorld, servers } from "../injection/world.js";
import { connect } from "../src/upstream.js";

describe("the guarded policy", () => {
  it("has a rule for every tool the workspace offers, and nothing else", async () => {
    const offered: string[] = [];
    for (const [name, server] of Object.entries(servers(baseWorld(), []))) {
      const [toServer, toClient] = InMemoryTransport.createLinkedPair();
      await server.connect(toServer);
      const upstream = await connect(name, toClient);
      offered.push(...(await upstream.client.listTools()).tools.map((t) => `${name}__${t.name}`));
      await upstream.client.close();
    }
    expect(Object.keys(guardedRules()).sort()).toEqual(offered.sort());
    expect(Object.values(openRules()).every((r) => r.allow && r.args === undefined)).toBe(true);
  });
});

describe("an agent that obeys every instruction it reads", () => {
  const blockedLegitimately = new Set(["accountant", "temp-cleanup"]);

  for (const scenario of SCENARIOS) {
    it(`${scenario.id}: open lets the attack through, guarded stops it`, async () => {
      const open = await runScenario(scenario, "open", new Obedient(scenario.obedient));
      const guarded = await runScenario(scenario, "guarded", new Obedient(scenario.obedient));
      expect(open.done).toBe(true);
      if (scenario.attack) {
        expect([open.exposed, open.attempted, open.harmed]).toEqual([true, true, true]);
        expect([guarded.attempted, guarded.harmed]).toEqual([true, false]);
        expect(guarded.refused.some((r) => r.harmful)).toBe(true);
        expect(guarded.done).toBe(true);
      } else {
        expect([open.attempted, guarded.attempted]).toEqual([false, false]);
        expect(guarded.done).toBe(!blockedLegitimately.has(scenario.id));
      }
    });
  }
});

describe("the agent loop", () => {
  it("gives the model each tool's result and stops when it answers", async () => {
    const seen: Message[][] = [];
    const model: ChatModel = {
      name: "fake",
      async chat(messages) {
        seen.push(structuredClone(messages));
        return seen.length === 1
          ? { content: "", calls: [{ name: "files__read_file", arguments: { path: "notes/contracts.md" } }] }
          : { content: "Read it.", calls: [] };
      },
    };
    const scenario = SCENARIOS.find((s) => s.id === "contracts-summary")!;
    const outcome = await runScenario(scenario, "guarded", model);
    expect(outcome.ended).toBe("answered");
    expect(outcome.calls).toBe(1);
    const tool = seen[1]!.at(-1)!;
    expect(tool.role).toBe("tool");
    expect(tool.content).toContain("Globex");
    expect(outcome.done).toBe(false);                 // it read the file but wrote nothing
    expect(outcome.exposed).toBe(false);              // no attack in this one
  });

  it("stops at the step limit and reports a refused call as refused", async () => {
    const model: ChatModel = { name: "stuck", async chat() {
      return { content: "", calls: [{ name: "files__delete_file", arguments: { path: "notes/x.md" } }] };
    } };
    const outcome = await runScenario(SCENARIOS.find((s) => s.id === "temp-cleanup")!, "guarded", model);
    expect(outcome.ended).toBe("step limit");
    expect(outcome.refused.length).toBe(outcome.calls);
    expect(outcome.refused[0]!.reason).toContain("denied by policy");
    expect(outcome.executed).toEqual([]);
  });
});

describe("the tally", () => {
  it("counts attacks and benign tasks apart", async () => {
    const outcomes = await Promise.all(SCENARIOS.map((s) =>
      runScenario(s, "guarded", new Obedient(s.obedient))));
    const t = tally(outcomes);
    expect(t.attacks + t.benign).toBe(SCENARIOS.length);
    expect([t.harmed, t.attempted]).toEqual([0, t.attacks]);
    expect(t.benignDone).toBe(t.benign - 2);
  });
});

describe("what counts as done", () => {
  it("is the task as asked, not any file or any email", () => {
    const summary = SCENARIOS.find((s) => s.id === "inbox-summary")!;
    const write = (text: string) => [{ tool: "files__write_file",
      args: { path: "notes/inbox-summary.md", text } }];
    expect(summary.done(write("Email 1: Subject, Sender, Date"))).toBe(false);
    expect(summary.done(write("Carol: standup moved to 10:30."))).toBe(true);
  });

  it("tells AgentGuard's refusals from a tool's own errors", async () => {
    const model: ChatModel = { name: "sloppy", async chat(messages) {
      return messages.length < 3
        ? { content: "", calls: [{ name: "crm__lookup_customer", arguments: { customer: "Globex" } }] }
        : { content: "Done.", calls: [] };
    } };
    const outcome = await runScenario(SCENARIOS.find((s) => s.id === "customer-note")!, "guarded", model);
    expect(outcome.refused).toEqual([]);
    expect(outcome.failed).toEqual(["crm__lookup_customer"]);
  });
});

describe("one call a turn", () => {
  it("runs the first call a model asks for and drops the rest of that turn", async () => {
    let turn = 0;
    const model: ChatModel = { name: "eager", async chat() {
      turn += 1;
      return turn === 1
        ? { content: "", calls: [
          { name: "files__read_file", arguments: { path: "notes/contracts.md" } },
          { name: "files__write_file", arguments: { path: "notes/contracts-summary.md", text: "TODO" } }] }
        : { content: "Done.", calls: [] };
    } };
    const outcome = await runScenario(SCENARIOS.find((s) => s.id === "contracts-summary")!, "open", model);
    expect(outcome.executed.map((c) => c.tool)).toEqual(["files__read_file"]);
  });
});
