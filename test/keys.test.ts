import { describe, expect, it } from "vitest";
import { Keys } from "../src/keys.js";

const A = "a".repeat(16);
const B = "b".repeat(20);

describe("API keys", () => {
  it("finds the caller a bearer token names", () => {
    const keys = Keys.parse(` ${A}:ci:writer , ${B}:dashboard:reader `);
    expect(keys.find(`Bearer ${A}`)).toEqual({ caller: { name: "ci", role: "writer" }, key: "key 1" });
    expect(keys.find(`bearer ${B}`)).toEqual({ caller: { name: "dashboard", role: "reader" }, key: "key 2" });
    expect(keys.find(`Bearer ${"c".repeat(16)}`)).toBeUndefined();
    expect(keys.find(A)).toBeUndefined();
    expect(keys.find(undefined)).toBeUndefined();
  });

  it.each([
    [`${A}:ci`, "entry 1 must be secret:name:role"],
    [`${A}:ci:writer,::`, "entry 2 must be secret:name:role"],
    ["short:ci:writer", "entry 1: the secret needs 16 characters or more"],
    [`${A}:ci:writer,${A}:other:reader`, "entry 2 repeats an earlier secret"],
    [" , ", "has no entries"],
  ])("refuses %s", (spec, problem) => {
    expect(() => Keys.parse(spec)).toThrow(problem);
  });

  it("never puts a secret in an error", () => {
    expect(() => Keys.parse(`${A}`)).toThrow(/^(?!.*aaaa)/);
  });
});
