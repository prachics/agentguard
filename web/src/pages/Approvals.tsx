import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Approval, AuditRow } from "../api";
import { GateTrace } from "../components/GateTrace";
import { Alert, Inbox } from "../components/icons";
import { PageHeader } from "../components/Layout";
import { Badge, Button, Card, Empty, ErrorNote, JsonView, LayerChip, Outcome, Segmented, Skeleton,
  ToolName, inputClass } from "../components/ui";
import { ago, clock, countdown, hasHidden, isFlowReason, remaining, visible } from "../format";
import { useLoad, useNow } from "../hooks";
import { useSession } from "../state";

export function Approvals() {
  const { api, approvalsVersion, location, navigate } = useSession();
  const tab = location.query.get("tab") === "decided" ? "decided" : "pending";
  const { data, error } = useLoad(() => api.approvals(tab === "pending" ? "pending" : undefined, 200),
    [api, approvalsVersion, tab]);
  const now = useNow();

  return (
    <>
      <PageHeader
        title="Approvals"
        action={
          <Segmented label="Which approvals" value={tab}
            options={[{ value: "pending", label: "Waiting" }, { value: "decided", label: "Decided" }]}
            onChange={(v) => navigate(v === "pending" ? "/approvals" : "/approvals?tab=decided")} />
        }
      >
        Calls held for a person. Each one waits until you approve or deny it, or its time runs out.
      </PageHeader>
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}
      {tab === "pending"
        ? <Pending approvals={data?.filter((a) => a.status === "pending")} now={now} />
        : <Decided approvals={data?.filter((a) => a.status !== "pending").reverse()} />}
    </>
  );
}

function Pending({ approvals, now }: { approvals?: Approval[]; now: number }) {
  const { me, announce } = useSession();
  const [selected, setSelected] = useState(0);
  const cards = useRef<Array<HTMLElement | null>>([]);
  const seen = useRef<Set<string> | undefined>(undefined);
  const live = useMemo(() => approvals ?? [], [approvals]);

  // New arrivals are announced (not the ones already there when the page opened).
  useEffect(() => {
    if (!approvals) return;
    if (seen.current) {
      for (const a of approvals) {
        if (!seen.current.has(a.id)) announce(`New approval: ${a.tool} from ${a.caller}`);
      }
    }
    seen.current = new Set(approvals.map((a) => a.id));
  }, [approvals, announce]);

  const move = useCallback((to: number) => {
    const next = Math.max(0, Math.min(live.length - 1, to));
    setSelected(next);
    cards.current[next]?.focus();
  }, [live.length]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "j") move(selected + 1);
      if (e.key === "k") move(selected - 1);
      if (e.key === "a" || e.key === "d") {
        cards.current[selected]?.querySelector<HTMLButtonElement>(`[data-key="${e.key}"]`)?.click();
      }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [move, selected]);

  if (!approvals) return <Card><Skeleton rows={2} height="h-40" /></Card>;
  if (!live.length) {
    return (
      <Card>
        <Empty icon={<GateTrace state="idle" width={150} />} title="Nothing is waiting">
          Held calls show up here the moment an agent makes one, with why they were held.
        </Empty>
      </Card>
    );
  }
  return (
    <div>
      {me.role === "approver" && (
        <p className="mb-3 hidden text-xs text-faint md:block">
          Keys: <kbd className="font-mono text-muted">J</kbd>/<kbd className="font-mono text-muted">K</kbd> move,{" "}
          <kbd className="font-mono text-muted">A</kbd> approve, <kbd className="font-mono text-muted">D</kbd> deny
        </p>
      )}
      <ol className="space-y-4">
        {live.map((approval, i) => (
          <li key={approval.id}>
            <PendingCard approval={approval} now={now} selected={i === selected}
              ref={(el) => { cards.current[i] = el; }}
              onFocus={() => setSelected(i)}
              onDecided={() => {
                // Focus goes to the card that takes this one's place.
                requestAnimationFrame(() => cards.current[Math.min(i, live.length - 2)]?.focus());
              }} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function PendingCard({ approval, now, selected, ref, onFocus, onDecided }:
  { approval: Approval; now: number; selected: boolean; ref: (el: HTMLElement | null) => void;
    onFocus: () => void; onDecided: () => void }) {
  const { api, me, announce } = useSession();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny" | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [confirming, setConfirming] = useState(false);
  const expired = Date.parse(approval.expires_at) <= now;
  const left = remaining(approval.requested_at, approval.expires_at, now);
  const urgent = Date.parse(approval.expires_at) - now < 60_000;
  const flow = isFlowReason(approval.reason);
  const argsText = JSON.stringify(approval.arguments ?? {});
  const masked = argsText.includes("[masked: ");
  const hidden = hasHidden(argsText);
  // Calls held by a flow rule, or carrying something odd, take a second press to approve.
  const needsSecondLook = flow || hidden;

  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 3000);
    return () => clearTimeout(timer);
  }, [confirming]);

  async function decide(verb: "approve" | "deny") {
    if (verb === "approve" && needsSecondLook && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(verb);
    setError(undefined);
    try {
      await api.decide(approval.id, verb, note.trim() || undefined);
      announce(`${verb === "approve" ? "Approved" : "Denied"} ${approval.tool}`);
      onDecided();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(undefined);
    }
  }

  return (
    <article
      ref={ref}
      tabIndex={-1}
      onFocus={onFocus}
      aria-label={`${approval.tool} from ${approval.caller}`}
      className={`animate-slide-in overflow-hidden rounded-xl border bg-panel outline-none transition-colors
        ${selected ? "border-guard/50 ring-1 ring-guard/20" : "border-line"}`}
    >
      <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <ToolName name={approval.tool} className="text-[15px]" />
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
            <span>from <span className="text-fg">{visible(approval.caller)}</span></span>
            {approval.role && <Badge tone="quiet">{visible(approval.role)}</Badge>}
            <span className="text-faint">· asked {ago(approval.requested_at, now)}</span>
          </p>
        </div>
        {expired ? <Outcome outcome="expired" /> : <Countdown left={left} text={countdown(approval.expires_at, now)}
          urgent={urgent} />}
      </header>

      <div className="space-y-4 px-5 py-4">
        <div className="flex items-center gap-3">
          <GateTrace state="held" tainted={flow} />
          <span className="text-sm text-muted">Held at the gate: nothing has reached the tool.</span>
        </div>
        {flow && (
          <Callout tone="taint" title="Held by a flow rule">
            {visible(approval.reason!.replace(/^held because t/, "T"))}. Anything it read there could have asked
            for this call: check that it is what the user wanted.
          </Callout>
        )}
        {masked && (
          <Callout tone="refuse" title="Secrets were masked">
            The arguments carried something that looks like a secret. You see it masked; the tool would get the real
            value.
          </Callout>
        )}
        {hidden && (
          <Callout tone="refuse" title="Hidden characters">
            The arguments contain invisible or direction-changing characters, shown below as ⟨U+…⟩. They can make text
            read differently from what it is.
          </Callout>
        )}
        <div>
          <p className="mb-1.5 text-xs font-medium text-faint">Arguments, written by the agent</p>
          <JsonView value={approval.arguments} />
        </div>
        {approval.session && <SessionTrail session={approval.session} />}
      </div>

      {me.role === "approver" ? (
        <footer className="border-t border-line bg-raised/40 px-5 py-4">
          {error && <div className="mb-3"><ErrorNote>{error}</ErrorNote></div>}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} disabled={expired}
              aria-label="Note" placeholder="Why? Kept in the audit log, and told to the agent on a deny"
              className={`${inputClass} sm:flex-1`} />
            <div className="grid grid-cols-2 gap-4 sm:flex sm:gap-2">
              <Button tone="refuse" data-key="d" disabled={expired || Boolean(busy)} onClick={() => decide("deny")}
                className="min-h-12 sm:min-h-9">
                {busy === "deny" ? "Denying…" : "Deny"}
              </Button>
              <Button tone="allow" data-key="a" disabled={expired || Boolean(busy)} onClick={() => decide("approve")}
                className={`min-h-12 sm:min-h-9 ${confirming ? "ring-2 ring-guard ring-offset-2 ring-offset-panel" : ""}`}>
                {busy === "approve" ? "Approving…" : confirming ? "Approve anyway" : "Approve"}
              </Button>
            </div>
          </div>
        </footer>
      ) : (
        <footer className="border-t border-line px-5 py-3 text-xs text-faint">
          You are signed in as an auditor: you can read approvals; only approvers decide them.
        </footer>
      )}
    </article>
  );
}

function Countdown({ left, text, urgent }: { left: number; text: string; urgent: boolean }) {
  const r = 12;
  const c = 2 * Math.PI * r;
  const color = urgent ? "var(--color-refuse)" : "var(--color-guard)";
  return (
    <div className="flex shrink-0 items-center gap-2">
      <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true" className="-rotate-90">
        <circle cx="15" cy="15" r={r} fill="none" stroke="var(--color-line-strong)" strokeWidth="3" />
        <circle cx="15" cy="15" r={r} fill="none" stroke={color} strokeWidth="3" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - left)} className="transition-[stroke-dashoffset] duration-1000 ease-linear" />
      </svg>
      <span role="timer" aria-label={`${text} left`} className={`font-mono text-sm font-semibold tabular-nums
        ${urgent ? "text-refuse" : "text-guard"}`}>{text}</span>
    </div>
  );
}

function Callout({ tone, title, children }: { tone: "taint" | "refuse"; title: string; children: React.ReactNode }) {
  const tones = { taint: "border-taint/30 bg-taint/[0.07] text-taint", refuse: "border-refuse/30 bg-refuse/[0.07] text-refuse" };
  return (
    <div className={`flex gap-3 rounded-lg border px-4 py-3 ${tones[tone]}`}>
      <Alert width={18} height={18} className="mt-0.5 shrink-0" />
      <div className="text-sm">
        <p className="font-semibold">{title}</p>
        <p className="mt-0.5 text-fg/85">{children}</p>
      </div>
    </div>
  );
}

/** What this agent session did before the held call: the context an approver needs. */
function SessionTrail({ session }: { session: string }) {
  const { api, auditVersion, navigate } = useSession();
  const { data } = useLoad(() => api.audit({ session, limit: 12 }), [api, session, auditVersion]);
  if (!data) return null;
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between">
        <p className="text-xs font-medium text-faint">Earlier in this session</p>
        <button type="button" onClick={() => navigate(`/activity?session=${encodeURIComponent(session)}`)}
          className="text-xs text-info hover:underline">Whole session</button>
      </div>
      {data.length === 0 ? (
        <p className="text-sm text-faint">Nothing before this call.</p>
      ) : (
        <ol className="divide-y divide-line rounded-lg border border-line">
          {[...data].reverse().map((row) => <TrailRow key={row.id} row={row} />)}
        </ol>
      )}
    </div>
  );
}

function TrailRow({ row }: { row: AuditRow }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
      <span className="font-mono text-xs text-faint tabular-nums">{clock(row.at)}</span>
      <Outcome outcome={row.allow ? "allowed" : "refused"} />
      <ToolName name={row.tool} />
      <LayerChip layer={row.layer} />
      {!row.allow && <span className="min-w-0 flex-1 truncate text-xs text-muted" title={row.reason}>{visible(row.reason)}</span>}
    </li>
  );
}

function Decided({ approvals }: { approvals?: Approval[] }) {
  if (!approvals) return <Card><Skeleton rows={4} /></Card>;
  if (!approvals.length) return <Card><Empty icon={<Inbox width={28} height={28} />} title="Nothing decided yet" /></Card>;
  return (
    <Card>
      <ul className="divide-y divide-line">
        {approvals.map((a) => (
          <li key={a.id}>
            <details className="group">
              <summary className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 hover:bg-white/[0.02]">
                <Outcome outcome={a.status as "approved"} />
                <ToolName name={a.tool} />
                <span className="text-sm text-muted">from {visible(a.caller)}</span>
                <span className="ml-auto text-xs text-faint">
                  {a.decided_by ? `by ${visible(a.decided_by)} · ` : ""}{a.decided_at ? ago(a.decided_at) : ""}
                </span>
              </summary>
              <div className="space-y-3 px-5 pb-4">
                {a.note && <p className="text-sm text-muted">Note: <span className="text-fg">{visible(a.note)}</span></p>}
                {a.reason && <p className="text-sm text-taint">{visible(a.reason)}</p>}
                <JsonView value={a.arguments} />
              </div>
            </details>
          </li>
        ))}
      </ul>
    </Card>
  );
}
