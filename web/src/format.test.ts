import { describe, expect, it } from "vitest";
import { diffLines, stableJson } from "./diff";
import { ago, countdown, hasHidden, isFlowReason, refusedShare, remaining, splitTool, visible } from "./format";

describe("formatting", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  it("counts down to a deadline", () => {
    expect(countdown("2026-12-21T12:01:05Z", now)).toBe("1:05");
    expect(countdown("2026-12-21T12:00:09.2Z", now)).toBe("0:10");
    expect(countdown("2026-12-21T11:59:59Z", now)).toBe("expired");
    expect(remaining("2026-12-21T11:59:00Z", "2026-12-21T12:01:00Z", now)).toBe(0.5);
  });
  it("says how long ago", () => {
    expect(ago("2026-12-21T11:59:58Z", now)).toBe("just now");
    expect(ago("2026-12-21T11:59:18Z", now)).toBe("42 s ago");
    expect(ago("2026-12-21T11:55:00Z", now)).toBe("5 min ago");
    expect(ago("2026-12-21T09:00:00Z", now)).toBe("3 h ago");
  });
  it("splits tool names and shares", () => {
    expect(splitTool("files__write_file")).toEqual(["files", "write_file"]);
    expect(splitTool("plain")).toEqual(["", "plain"]);
    expect(refusedShare(3, 1)).toBe("25%");
    expect(refusedShare(0, 0)).toBe("–");
  });
  it("makes hidden and direction-changing characters visible, keeping newlines", () => {
    expect(visible("pay\u202Etxt.exe")).toBe("pay⟨U+202E⟩txt.exe");
    expect(visible("a\u200Bb\u0000c")).toBe("a⟨U+200B⟩b⟨U+0000⟩c");
    expect(visible("line one\nline\ttwo")).toBe("line one\nline\ttwo");
    expect(hasHidden("plain text")).toBe(false);
    expect(hasHidden("x\uFEFF")).toBe(true);
  });
  it("tells a flow rule's hold from others", () => {
    expect(isFlowReason("held because this session read untrusted content from web__fetch_url")).toBe(true);
    expect(isFlowReason(null)).toBe(false);
  });
});

describe("the definition diff", () => {
  it("marks what was removed and added, in order", () => {
    expect(diffLines("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { kind: "same", text: "a" }, { kind: "remove", text: "b" }, { kind: "add", text: "B" },
      { kind: "same", text: "c" }, { kind: "add", text: "d" }]);
  });
  it("ignores key order", () => {
    expect(stableJson({ b: 1, a: { d: 2, c: 3 } })).toBe(stableJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});
