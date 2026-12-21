/**
 * The console's one motif: a call's path, agent → gate → tool. Allowed, the line
 * runs through the gate in green; refused, it stops at the gate in red; held, it is
 * amber and dashed with a pulse at the gate. When the session had read untrusted
 * content, the stretch before the gate is orange. Decoration: the outcome is always
 * also said in words beside it.
 */
export type GateState = "allowed" | "refused" | "held" | "idle";

const COLORS: Record<GateState, string> = {
  allowed: "var(--color-allow)",
  refused: "var(--color-refuse)",
  held: "var(--color-guard)",
  idle: "var(--color-dim)",
};

export function GateTrace({ state, tainted = false, className = "", width = 132 }:
  { state: GateState; tainted?: boolean; className?: string; width?: number }) {
  const color = COLORS[state];
  const before = tainted ? "var(--color-taint)" : state === "idle" ? COLORS.idle : color;
  const after = state === "allowed" ? color : "var(--color-dim)";
  return (
    <svg viewBox="0 0 132 24" width={width} height={(width / 132) * 24} aria-hidden="true" className={className}>
      <circle cx="6" cy="12" r="3.5" fill="none" stroke={before} strokeWidth="1.75" />
      <line x1="11" y1="12" x2="58" y2="12" stroke={before} strokeWidth="2"
        strokeDasharray={state === "held" ? "4 3" : undefined} />
      {/* the gate */}
      <rect x="61" y="3" width="10" height="18" rx="2" fill="var(--color-ink)" stroke={color} strokeWidth="1.75" />
      {state === "refused" && <line x1="63" y1="5" x2="69" y2="19" stroke={color} strokeWidth="1.75" />}
      {state === "held" && <circle cx="66" cy="12" r="2.5" fill={color} className="animate-pulse-dot" />}
      {state === "allowed" && <line x1="63.5" y1="12" x2="68.5" y2="12" stroke={color} strokeWidth="2" />}
      <line x1="74" y1="12" x2="118" y2="12" stroke={after} strokeWidth="2"
        strokeDasharray={state === "allowed" ? undefined : "2 4"} />
      <path d="M118 7l7 5-7 5" fill="none" stroke={after} strokeWidth="1.75" strokeLinejoin="round" />
    </svg>
  );
}
