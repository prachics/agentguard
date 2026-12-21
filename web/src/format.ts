/** Small formatting helpers, kept apart from components so they can be tested alone. */

/** "just now", "42 s ago", "5 min ago", "3 h ago", then a date. */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Time left before a deadline, as "1:05", "0:09", or "expired". */
export function countdown(deadline: string, now = Date.now()): string {
  const left = Math.ceil((Date.parse(deadline) - now) / 1000);
  if (left <= 0) return "expired";
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

/** The share of a call's waiting time that is left, 0 to 1. */
export function remaining(requested: string, deadline: string, now = Date.now()): number {
  const total = Date.parse(deadline) - Date.parse(requested);
  if (total <= 0) return 0;
  return Math.max(0, Math.min(1, (Date.parse(deadline) - now) / total));
}

/** A clock time for the audit log: "14:03:27". */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false });
}

/** "files__write_file" as its server and tool: ["files", "write_file"]. */
export function splitTool(name: string): [string, string] {
  const at = name.indexOf("__");
  return at > 0 ? [name.slice(0, at), name.slice(at + 2)] : ["", name];
}

/** The share of calls refused, as a whole percentage, or "–" with none. */
export function refusedShare(allowed: number, refused: number): string {
  const total = allowed + refused;
  return total ? `${Math.round((refused / total) * 100)}%` : "–";
}

/**
 * Text an agent or a tool wrote, with every character that could hide or reorder
 * what an approver reads made visible: control characters, zero-width characters
 * and bidirectional overrides become escapes like ⟨U+202E⟩. Newlines and tabs stay.
 */
export function visible(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB]/g,
    (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/** Whether `visible` would change the text: worth a warning beside it. */
export function hasHidden(text: string): boolean {
  return visible(text) !== text;
}

export const LAYERS: Record<string, string> = {
  rule: "Rule",
  role: "Role",
  schema: "Schema",
  secret: "Secret",
  flow: "Flow",
  pin: "Pin",
  upstream: "Upstream",
  approval: "Approval",
  rate: "Rate limit",
  audit: "Audit",
  cancelled: "Cancelled",
  unknown: "Other",
};

/** A held call's reason comes from a flow rule when it says the session read untrusted content. */
export function isFlowReason(reason: string | null | undefined): boolean {
  return Boolean(reason && reason.includes("read untrusted content"));
}
