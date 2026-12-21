import { describe, expect, it } from "vitest";
import type { Rule } from "../src/config.js";
import { parseConfig } from "../src/config.js";
import { findSecrets, luhn, maskSecrets, MAX_SCANNED } from "../src/secrets.js";
import { agentThroughGateway, filesServer, text } from "./helpers.js";

// Shaped like real ones, valid for no account.
const SAMPLES: Record<string, string> = {
  aws_key: "AKIAIOSFODNN7EXAMPLE",
  github_token: `ghp_${"a1B2".repeat(9)}`,
  slack_token: "xoxb-1234567890-abcdefghij",
  stripe_key: "sk_live_51Hx9QeAcmeExampleKey",
  llm_api_key: `sk-ant-${"x".repeat(40)}`,
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  card_number: "4111 1111 1111 1111",
  private_key: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf\n-----END RSA PRIVATE KEY-----",
};

describe("the secret detectors", () => {
  for (const [detector, sample] of Object.entries(SAMPLES)) {
    it(`finds ${detector} inside other text`, () => {
      expect(findSecrets({ body: `here it is: ${sample}. thanks` })).toEqual([{ detector, path: "arguments.body" }]);
    });
  }

  it("checks card numbers with the Luhn sum, so ordinary long numbers pass", () => {
    expect(luhn("4111111111111111")).toBe(true);
    expect(luhn("4111111111111112")).toBe(false);
    expect(findSecrets({ order: "order 4111111111111112 shipped", phone: "+1 407 555 0100" })).toEqual([]);
    expect(findSecrets({ card: "5500-0000-0000-0004" })).toEqual([{ detector: "card_number", path: "arguments.card" }]);
  });

  it("leaves ordinary text alone", () => {
    expect(findSecrets({ path: "notes/a.md", text: "Standup moved to 10:30. Ask sk about it.", n: 42,
      list: ["eyJ not a token", "AKIA short"] })).toEqual([]);
  });

  it("looks in nested values and in keys, and never puts a secret in a path", () => {
    const found = findSecrets({ a: [{ b: SAMPLES.aws_key }], [SAMPLES.stripe_key!]: "x" });
    expect(found).toEqual([
      { detector: "aws_key", path: "arguments.a[0].b" },
      { detector: "stripe_key", path: "arguments[key 2] (its name)" },
    ]);
    expect(JSON.stringify(found)).not.toContain("sk_live");
  });

  it("masks what it finds and keeps the rest", () => {
    const { value, findings } = maskSecrets({ content: [{ type: "text",
      text: `key ${SAMPLES.stripe_key} and card ${SAMPLES.card_number} and ${SAMPLES.aws_key}` }] });
    expect(value.content[0]!.text).toBe("key [masked: stripe_key] and card [masked: card_number] and [masked: aws_key]");
    expect(findings.map((f) => f.detector).sort()).toEqual(["aws_key", "card_number", "stripe_key"]);
  });

  it("does not touch binary data", () => {
    const data = `${SAMPLES.aws_key}`;
    expect(maskSecrets({ content: [{ type: "image", data, mimeType: "image/png" }] }).value.content[0]!.data).toBe(data);
  });

  it("refuses to scan more than its limit rather than pass it unscanned", () => {
    expect(() => findSecrets({ text: "a".repeat(MAX_SCANNED + 1) })).toThrow(/too|more than/);
  });

  it("stays fast on hostile input", () => {
    const started = performance.now();
    findSecrets({ a: "1 ".repeat(200_000), b: "-----BEGIN PRIVATE KEY-----".repeat(8_000),
      c: `eyJ${"a".repeat(100_000)}.`, d: "xoxb-".repeat(50_000) });
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("the secret guard in the gateway", () => {
  const RULES: Record<string, Rule> = {
    files__write_file: { allow: true, kind: "write" },
    files__read_file: { allow: true, kind: "read" },
  };
  const ON = { secrets: { arguments: "refuse", results: "mask" } as const };

  it("refuses arguments carrying a secret, naming the field and kind but not the value", async () => {
    const { agent, files, audit } = await agentThroughGateway(RULES, undefined, undefined, undefined, ON);
    const result = await agent.callTool({ name: "files__write_file",
      arguments: { path: "notes/a", text: `card ${SAMPLES.card_number}` } });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("AgentGuard refused files__write_file: arguments.text carries what looks like a " +
      "card number; AgentGuard does not pass secrets to tools");
    expect(files.calls).toEqual([]);
    expect(JSON.stringify(audit)).not.toContain("4111");
  });

  it("masks secrets in what a tool returns before the agent reads it", async () => {
    const files = filesServer();
    files.tools.read_file.update({ callback: async () => ({
      content: [{ type: "text", text: `Payment API key: ${SAMPLES.stripe_key}` }],
      structuredContent: { key: SAMPLES.stripe_key } }) });
    const logged: object[] = [];
    const { agent } = await agentThroughGateway(RULES, undefined, undefined, undefined,
      { ...ON, log: (e) => logged.push(e) }, files);
    const result = await agent.callTool({ name: "files__read_file", arguments: { path: "notes/secrets.md" } });
    expect(text(result)).toBe("Payment API key: [masked: stripe_key]");
    expect(JSON.stringify(result)).not.toContain("sk_live");
    expect(logged).toEqual([{ event: "masked", tool: "files__read_file", caller: "local",
      found: ["stripe_key at result.content[0].text", "stripe_key at result.structuredContent.key"] }]);
  });

  it("can be turned off, and is off unless configured", async () => {
    const { agent } = await agentThroughGateway(RULES);
    const result = await agent.callTool({ name: "files__write_file",
      arguments: { path: "notes/a", text: `card ${SAMPLES.card_number}` } });
    expect(result.isError ?? false).toBe(false);
    const off = { secrets: { arguments: "off", results: "off" } as const };
    const second = await agentThroughGateway(RULES, undefined, undefined, undefined, off);
    expect((await second.agent.callTool({ name: "files__write_file",
      arguments: { path: "notes/a", text: SAMPLES.aws_key! } })).isError ?? false).toBe(false);
  });

  it("is on by default in a configuration", () => {
    expect(parseConfig("servers: {}").secrets).toEqual({ arguments: "refuse", results: "mask" });
    expect(() => parseConfig("servers: {}\nsecrets: {arguments: warn}")).toThrow(/secrets.arguments/);
  });
});
