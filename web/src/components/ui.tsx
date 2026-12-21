/** The console's small shared pieces. */
import { useEffect, useRef, type ReactNode } from "react";
import { LAYERS, splitTool, visible } from "../format";
import { Check, Clock, Cross, Pin } from "./icons";

export function Card({ title, action, children, className = "", id }:
  { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section id={id} className={`rounded-xl border border-line bg-panel ${className}`}>
      {title !== undefined && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <h2 className="text-sm font-semibold tracking-tight">{title}</h2>
          {action}
        </header>
      )}
      {children}
    </section>
  );
}

const TONES = {
  allow: "bg-allow/10 text-allow ring-allow/25",
  refuse: "bg-refuse/10 text-refuse ring-refuse/25",
  wait: "bg-guard/10 text-guard ring-guard/25",
  quiet: "bg-white/5 text-muted ring-white/10",
  info: "bg-info/10 text-info ring-info/25",
  pin: "bg-pin/10 text-pin ring-pin/25",
  taint: "bg-taint/10 text-taint ring-taint/25",
} as const;

export type Tone = keyof typeof TONES;

export function Badge({ tone, children, className = "" }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-xs
      font-medium ring-1 ring-inset ${TONES[tone]} ${className}`}>
      {children}
    </span>
  );
}

/** An outcome in words and an icon, never colour alone. */
export function Outcome({ outcome }: { outcome: "allowed" | "refused" | "held" | "expired" | "approved" | "denied"
  | "cancelled" }) {
  switch (outcome) {
    case "allowed":
    case "approved":
      return <Badge tone="allow"><Check width={13} height={13} />{outcome === "allowed" ? "Allowed" : "Approved"}</Badge>;
    case "refused":
    case "denied":
      return <Badge tone="refuse"><Cross width={13} height={13} />{outcome === "refused" ? "Refused" : "Denied"}</Badge>;
    case "held":
      return <Badge tone="wait"><Clock width={13} height={13} />Held</Badge>;
    default:
      return <Badge tone="quiet"><Clock width={13} height={13} />{outcome === "expired" ? "Expired" : "Cancelled"}</Badge>;
  }
}

export function LayerChip({ layer }: { layer?: string }) {
  if (!layer) return null;
  const tone: Tone = layer === "flow" ? "taint" : layer === "pin" ? "pin" : layer === "secret" ? "refuse" : "quiet";
  return <Badge tone={tone}>{layer === "pin" && <Pin width={12} height={12} />}{LAYERS[layer] ?? layer}</Badge>;
}

/** A tool's exposed name, its server dimmed: "files · write_file". */
export function ToolName({ name, className = "" }: { name: string; className?: string }) {
  const [server, tool] = splitTool(name);
  return (
    <span className={`font-mono text-[13px] ${className}`} title={name}>
      {server && <span className="text-faint">{server}<span className="px-0.5">·</span></span>}
      <span className="text-fg">{visible(tool)}</span>
    </span>
  );
}

/** Arguments as indented JSON, keys and strings coloured apart. Rendered as text
 * nodes only, never markup, with hidden characters shown as escapes: what an agent
 * sent cannot disguise itself. */
export function JsonView({ value, className = "" }: { value: unknown; className?: string }) {
  const text = visible(JSON.stringify(value, null, 2) ?? "undefined");
  const parts: ReactNode[] = [];
  const token = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(text))) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const [whole, str, colon, literal, number] = match;
    const key = parts.length;
    if (str && colon) parts.push(<span key={key} className="text-info">{str}</span>, colon);
    else if (str) {
      const masked = str.includes("[masked: ");
      parts.push(<span key={key} className={masked ? "rounded bg-refuse/15 text-refuse" : "text-allow/90"}>{str}</span>);
    } else if (literal || number) parts.push(<span key={key} className="text-guard">{literal ?? number}</span>);
    else parts.push(whole);
    last = match.index + whole.length;
  }
  parts.push(text.slice(last));
  return (
    <pre className={`overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-ink/70 p-3.5
      font-mono text-[12.5px] leading-relaxed text-muted ${className}`}>
      {parts}
    </pre>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-14 text-center">
      {icon && <div className="mb-3 text-faint">{icon}</div>}
      <p className="text-sm font-medium">{title}</p>
      {children && <div className="mt-1 max-w-md text-sm text-muted">{children}</div>}
    </div>
  );
}

export function ErrorNote({ children, onRetry }: { children: ReactNode; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border border-refuse/30
      bg-refuse/10 px-4 py-3 text-sm text-refuse">
      <span>{children}</span>
      {onRetry && <Button onClick={onRetry} className="shrink-0">Retry</Button>}
    </div>
  );
}

export function Skeleton({ rows = 3, height = "h-10" }: { rows?: number; height?: string }) {
  return (
    <div className="space-y-2 p-4" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={`${height} animate-pulse rounded-lg bg-white/[0.04]`} />
      ))}
    </div>
  );
}

export function Button({ tone = "quiet", children, className = "", ...props }:
  React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "allow" | "refuse" | "quiet" | "guard" | "pin" }) {
  const tones = {
    allow: "bg-allow text-ink hover:bg-allow/90",
    refuse: "bg-transparent text-refuse ring-1 ring-inset ring-refuse/40 hover:bg-refuse/10",
    guard: "bg-guard text-ink hover:bg-guard/90",
    pin: "bg-transparent text-pin ring-1 ring-inset ring-pin/45 hover:bg-pin/10",
    quiet: "bg-white/5 text-fg ring-1 ring-inset ring-white/10 hover:bg-white/10",
  };
  return (
    <button
      type="button"
      {...props}
      className={`inline-flex min-h-9 items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-semibold
        transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${tones[tone]} ${className}`}
    >
      {children}
    </button>
  );
}

/** A segmented control: one choice of a few. */
export function Segmented<T extends string>({ value, options, onChange, label }:
  { value: T; options: Array<{ value: T; label: string }>; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg bg-white/[0.04] p-0.5 ring-1 ring-line">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} onClick={() => onChange(o.value)}
          className={`rounded-md px-3 py-1.5 text-sm transition-colors ${value === o.value
            ? "bg-raised text-fg shadow-sm ring-1 ring-line-strong" : "text-muted hover:text-fg"}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A panel from the right (a full-screen sheet on phones). Escape closes it; focus
 * stays inside while it is open and goes back where it was after. */
export function Drawer({ open, onClose, title, children }:
  { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key !== "Tab" || !panel.current) return;
      const focusable = panel.current.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea");
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    addEventListener("keydown", key);
    return () => {
      removeEventListener("keydown", key);
      before?.focus();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40">
      <div className="absolute inset-0 bg-black/50" onClick={onClose} aria-hidden="true" />
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : undefined}
        className="absolute inset-y-0 right-0 flex w-full max-w-xl flex-col border-l border-line bg-panel shadow-2xl
          outline-none animate-slide-in">
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0 text-sm font-semibold">{title}</div>
          <Button onClick={onClose} aria-label="Close">Close</Button>
        </header>
        <div className="flex-1 overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="text-xs font-medium text-muted">{label}</span>
      <div className="mt-1.5">{children}</div>
      {hint && <span className="mt-1 block text-xs text-faint">{hint}</span>}
    </label>
  );
}

export const inputClass = "w-full rounded-lg border border-line-strong bg-ink px-3 py-2 text-sm text-fg " +
  "placeholder:text-faint focus:border-guard focus:outline-none";
