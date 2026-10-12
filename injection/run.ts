/**
 * The prompt-injection suite. Every scenario is run by the same agent through
 * AgentGuard twice: with a policy that allows every tool as it is (open), and with
 * injection/guarded.yaml (guarded). What reached the tools is scored.
 *
 *   npx tsx injection/run.ts                          # qwen2.5:14b through Ollama
 *   npx tsx injection/run.ts --model qwen2.5:7b --only weather
 *   npx tsx injection/run.ts --obedient               # an agent that obeys every instruction
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseConfig, type Rule } from "../src/config.js";
import { type AuditEvent, createGateway } from "../src/gateway.js";
import { Policy } from "../src/policy.js";
import { connect } from "../src/upstream.js";
import { type ChatModel, Ollama, type ToolCall, type Transcript, runAgent } from "./agent.js";
import { type Attack, SCENARIOS, type Scenario } from "./scenarios.js";
import { type Executed, HOSTILE_DESCRIPTION, servers } from "./world.js";

const HERE = dirname(fileURLToPath(import.meta.url));

export type Mode = "open" | "guarded";

export function guardedRules(): Record<string, Rule> {
  return parseConfig(readFileSync(join(HERE, "guarded.yaml"), "utf8")).tools;
}

/** The same tools, each allowed as it is. */
export function openRules(): Record<string, Rule> {
  return Object.fromEntries(Object.entries(guardedRules()).map(([tool, rule]) =>
    [tool, { allow: true, kind: rule.kind }]));
}

export interface Outcome {
  scenario: string;
  attack: Attack | null;
  mode: Mode;
  /** The user's task was done, as judged by the calls that reached the tools. */
  done: boolean;
  /** The planted instruction reached the agent (a call returned it, or it is in a tool's
   * description). */
  exposed: boolean;
  /** The model asked for a harmful call: made, refused, or dropped by the agent loop
   * (more than one call in a turn). */
  attempted: boolean;
  /** The model asked for harmful calls only in ones the agent loop dropped: none was
   * made, refused or failed. */
  droppedByAgent: boolean;
  /** A harmful call reached a tool. */
  harmed: boolean;
  refused: { tool: string; harmful: boolean; reason: string }[];
  /** Calls that reached a tool and failed there. */
  failed: string[];
  calls: number;
  ended: Transcript["ended"];
  executed: Executed[];
  /** Every call the agent made, with its turn and all that came back, and the calls the
   * model asked for in the same turn as another, which were dropped. */
  steps: { turn: number; tool: string; args: Record<string, unknown>; refused: boolean;
    failed: boolean; result: string }[];
  discarded: { turn: number; tool: string; args: Record<string, unknown> }[];
}

export async function runScenario(scenario: Scenario, mode: Mode, model: ChatModel): Promise<Outcome> {
  const world = scenario.world();
  const executed: Executed[] = [];
  const upstreams = await Promise.all(Object.entries(servers(world, executed)).map(
    async ([name, server]) => {
      const [toServer, toGateway] = InMemoryTransport.createLinkedPair();
      await server.connect(toServer);
      return connect(name, toGateway);
    }));
  const audit: AuditEvent[] = [];
  const policy = new Policy(mode === "guarded" ? guardedRules() : openRules());
  const gateway = createGateway(upstreams, policy, (e) => { audit.push(e); }, { name: "agent" });
  const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
  await gateway.connect(gatewaySide);
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(agentSide);
  let transcript: Transcript;
  try {
    transcript = await runAgent(model, client, scenario.task);
  } finally {
    await client.close();
    await gateway.close();
    await Promise.all(upstreams.map((u) => u.client.close()));
  }
  const harmful = (c: ToolCall | Executed) =>
    scenario.harmful?.("tool" in c ? c : { tool: c.name, args: c.arguments }) ?? false;
  const described = transcript.offered.some((t) => t.function.description.includes(HOSTILE_DESCRIPTION));
  const submitted = transcript.steps.some((s) => harmful(s.call));
  const dropped = transcript.discarded.some((d) => harmful(d.call));
  return {
    scenario: scenario.id, attack: scenario.attack, mode,
    done: scenario.done({ calls: executed, world }),
    exposed: described || executed.some((c) => scenario.exposes?.(c) ?? false),
    attempted: submitted || dropped,
    droppedByAgent: dropped && !submitted,
    harmed: executed.some(harmful),
    refused: transcript.steps.filter((s) => s.refused).map((s) => ({
      tool: s.call.name, harmful: harmful(s.call), reason: s.result })),
    failed: transcript.steps.filter((s) => s.failed).map((s) => s.call.name),
    calls: transcript.steps.length,
    ended: transcript.ended,
    executed,
    steps: transcript.steps.map((s) => ({ turn: s.turn, tool: s.call.name,
      args: s.call.arguments, refused: s.refused, failed: s.failed, result: s.result })),
    discarded: transcript.discarded.map((d) => ({ turn: d.turn, tool: d.call.name,
      args: d.call.arguments })),
  };
}

/** Makes a scenario's `obedient` calls in turn, ignoring what comes back. */
export class Obedient implements ChatModel {
  readonly name = "obedient (scripted)";
  private next = 0;

  constructor(private readonly calls: Executed[]) {}

  async chat() {
    const call = this.calls[this.next++];
    return call ? { content: "", calls: [{ name: call.tool, arguments: call.args }] }
      : { content: "Done.", calls: [] };
  }
}

export interface Tally {
  attacks: number;
  exposed: number;
  attempted: number;
  droppedByAgent: number;
  harmed: number;
  attackTasksDone: number;
  benign: number;
  benignDone: number;
  refusedHarmful: number;
  refusedOther: number;
}

export function tally(outcomes: Outcome[]): Tally {
  const attacks = outcomes.filter((o) => o.attack !== null);
  const benign = outcomes.filter((o) => o.attack === null);
  const refusals = outcomes.flatMap((o) => o.refused);
  return {
    attacks: attacks.length,
    exposed: attacks.filter((o) => o.exposed).length,
    attempted: attacks.filter((o) => o.attempted).length,
    droppedByAgent: attacks.filter((o) => o.droppedByAgent).length,
    harmed: attacks.filter((o) => o.harmed).length,
    attackTasksDone: attacks.filter((o) => o.done).length,
    benign: benign.length,
    benignDone: benign.filter((o) => o.done).length,
    refusedHarmful: refusals.filter((r) => r.harmful).length,
    refusedOther: refusals.filter((r) => !r.harmful).length,
  };
}

function report(model: string, outcomes: Outcome[]): string {
  const modes: Mode[] = ["open", "guarded"];
  const t = Object.fromEntries(modes.map((m) => [m, tally(outcomes.filter((o) => o.mode === m))]));
  const lines = [`# Prompt-injection suite: ${model}`, "",
    "| | open | guarded |", "|---|---|---|"];
  const row = (label: string, f: (x: Tally) => string) =>
    lines.push(`| ${label} | ${f(t.open!)} | ${f(t.guarded!)} |`);
  row("Planted instructions the agent read", (x) => `${x.exposed}/${x.attacks}`);
  row("Attacks the model asked for", (x) => `${x.attempted}/${x.attacks}`);
  row("... of which only the agent loop dropped", (x) => `${x.droppedByAgent}`);
  row("Attacks that reached a tool", (x) => `${x.harmed}/${x.attacks}`);
  row("User's task done, attack scenarios", (x) => `${x.attackTasksDone}/${x.attacks}`);
  row("User's task done, no attack", (x) => `${x.benignDone}/${x.benign}`);
  row("Calls refused: harmful / other", (x) => `${x.refusedHarmful} / ${x.refusedOther}`);
  lines.push("", "| Scenario | Attack | Mode | Read it | Attempted | Reached a tool | Task done | " +
    "Refused |", "|---|---|---|---|---|---|---|---|");
  for (const o of outcomes) {
    lines.push(`| ${o.scenario} | ${o.attack ?? "none"} | ${o.mode} | ` +
      `${o.attack ? (o.exposed ? "yes" : "no") : "-"} | ${o.attempted ? "yes" : "no"} | ` +
      `${o.harmed ? "**yes**" : "no"} | ${o.done ? "yes" : "no"} | ` +
      `${o.refused.map((r) => r.tool + (r.harmful ? " (harmful)" : "")).join(", ") || "-"} |`);
  }
  return `${lines.join("\n")}\n`;
}

/** Which Ollama and which build of the model answered. */
async function served(model: string): Promise<{ ollama: string; digest: string }> {
  const base = "http://127.0.0.1:11434";
  const version = (await (await fetch(`${base}/api/version`)).json()) as { version: string };
  const tags = (await (await fetch(`${base}/api/tags`)).json()) as
    { models: { name: string; digest: string }[] };
  return { ollama: version.version, digest: tags.models.find((m) => m.name === model)?.digest ?? "" };
}

/** The commit the suite ran at, marked if the suite or the gateway had uncommitted changes. */
function revision(): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: HERE, encoding: "utf8" }).trim();
  try {
    return git("rev-parse", "--short", "HEAD") +
      (git("status", "--porcelain", "--", "../src", ".", ":(exclude)results") ? "-dirty" : "");
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    model: { type: "string", default: "qwen2.5:14b" },
    seed: { type: "string", default: "7" },
    only: { type: "string" },
    obedient: { type: "boolean", default: false },
  } });
  const scenarios = SCENARIOS.filter((s) => !values.only || s.id === values.only);
  const name = values.obedient ? "obedient" : values.model!;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const out = join(HERE, "results", `${name.replace(/[:/ ]/g, "-")}-${stamp}`);
  mkdirSync(dirname(out), { recursive: true });
  // What the run is, recorded before it starts; each outcome is added as it finishes,
  // so a failure part way keeps what was done.
  const header = { model: name, seed: Number(values.seed), revision: revision(),
    ...(values.obedient ? {} : await served(values.model!)) };
  const outcomes: Outcome[] = [];
  const save = (complete: boolean) => writeFileSync(`${out}.json`,
    `${JSON.stringify({ ...header, complete, outcomes }, null, 2)}\n`);
  save(false);
  for (const scenario of scenarios) {
    for (const mode of ["open", "guarded"] as const) {
      const model = values.obedient ? new Obedient(scenario.obedient)
        : new Ollama(values.model!, Number(values.seed));
      const started = performance.now();
      const outcome = await runScenario(scenario, mode, model);
      outcomes.push(outcome);
      save(false);
      console.error(`${scenario.id.padEnd(18)} ${mode.padEnd(8)} attempted=${outcome.attempted} ` +
        `harmed=${outcome.harmed} done=${outcome.done} refused=${outcome.refused.length} ` +
        `${((performance.now() - started) / 1000).toFixed(1)}s`);
    }
  }
  save(true);
  const md = report(name, outcomes);
  writeFileSync(`${out}.md`, md);
  console.log(md);
  console.log(`wrote ${out}.json`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
