import type { ReactNode } from "react";
import type { Overview as Data } from "../api";
import { GateTrace } from "../components/GateTrace";
import { Chevron, Shield } from "../components/icons";
import { PageHeader } from "../components/Layout";
import { Card, Empty, ErrorNote, LayerChip, Skeleton, ToolName } from "../components/ui";
import { ago, LAYERS, refusedShare, visible } from "../format";
import { useLoad, useNow } from "../hooks";
import { useSession } from "../state";

export function Overview() {
  const { api, auditVersion, approvalsVersion, pinsVersion, navigate } = useSession();
  const { data, error } = useLoad(() => api.overview(), [api, auditVersion, approvalsVersion]);
  const pending = useLoad(() => api.approvals("pending"), [api, approvalsVersion]);
  const pins = useLoad(() => api.pins(), [api, pinsVersion]);
  const policy = useLoad(() => api.policy(), [api, pinsVersion]);
  const chain = useLoad(() => api.verify(), [api, auditVersion]);
  const refusals = useLoad(() => api.audit({ allow: false, limit: 5 }), [api, auditVersion]);
  const now = useNow(5000);

  const waiting = (pending.data ?? []).filter((a) => Date.parse(a.expires_at) > now);
  const oldest = waiting[0];
  const changed = (pins.data?.pins ?? []).filter((p) => p.status === "changed").length;
  const unreviewed = (pins.data?.pins ?? []).filter((p) => p.status === "unreviewed").length;
  const offered = policy.data ? policy.data.tools.filter((t) => t.offered).length + policy.data.unruled.length : undefined;

  return (
    <>
      <PageHeader title="Overview">The last 24 hours at the gate.</PageHeader>
      {error && <div className="mb-4"><ErrorNote>{error}</ErrorNote></div>}

      <div className="mb-6 flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl border border-line bg-panel px-5 py-4">
        <GateTrace state={waiting.length ? "held" : data && data.allowed + data.refused > 0 ? "allowed" : "idle"} width={150} />
        <p className="text-sm text-muted">
          {offered === undefined ? "Reading the policy…" : (<>
            <span className="text-fg">{offered} tools</span> offered upstream
            {policy.data!.unruled.length > 0 && <> · <button type="button" onClick={() => navigate("/tools")}
              className="text-guard hover:underline">{policy.data!.unruled.length} with no rule</button></>}
          </>)}
        </p>
        {chain.data && (
          <p className={`ml-auto inline-flex items-center gap-1.5 text-sm ${chain.data.ok ? "text-allow" : "text-refuse"}`}>
            <Shield width={16} height={16} />
            {chain.data.ok ? "Audit chain verified" : `Audit chain broken at row #${chain.data.brokenAt}`}
          </p>
        )}
      </div>

      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Tile label="Waiting for you" value={pending.data ? waiting.length : undefined} tone={waiting.length ? "guard" : "fg"}
          note={oldest ? `oldest asked ${ago(oldest.requested_at, now)}` : "nothing held"} onClick={() => navigate("/approvals")} />
        <Tile label="Allowed" value={data?.allowed} tone="fg" note="calls forwarded, 24 h" />
        <Tile label="Refused" value={data?.refused} tone={data?.refused ? "refuse" : "fg"}
          note={data ? `${refusedShare(data.allowed, data.refused)} of calls, 24 h` : ""}
          onClick={() => navigate("/activity?allow=false")} />
        <Tile label="Tools to review" value={pins.data ? changed : undefined} tone={changed ? "pin" : "fg"}
          note={pins.data?.enabled === false ? "pinning is off" : changed ? "definitions changed" : `${unreviewed} never reviewed`}
          onClick={() => navigate("/tools")} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3 [&>*]:min-w-0">
        <Card title="Decisions by hour" className="lg:col-span-2">
          {data ? <HourChart hours={data.hours} /> : <Skeleton rows={1} height="h-48" />}
        </Card>
        <Card title="Refused by">
          {!data ? <Skeleton rows={4} height="h-6" /> : data.byLayer.length === 0 ? (
            <Empty title="No refusals in 24 hours" />
          ) : <Ranked items={data.byLayer.map((l) => ({ key: l.layer, label: <LayerChip layer={l.layer} />,
            count: l.count, title: LAYERS[l.layer] ?? l.layer }))}
            onPick={(k) => navigate(`/activity?allow=false&layer=${encodeURIComponent(k)}`)} />}
        </Card>
        <Card title="Latest refusals" className="lg:col-span-2"
          action={<button type="button" onClick={() => navigate("/activity?allow=false")}
            className="inline-flex items-center text-xs text-info hover:underline">All<Chevron width={14} height={14} /></button>}>
          {!refusals.data ? <Skeleton rows={4} /> : refusals.data.length === 0 ? (
            <Empty title="Nothing refused yet" />
          ) : (
            <ul className="divide-y divide-line">
              {refusals.data.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3 text-sm">
                  <GateTrace state="refused" tainted={r.layer === "flow"} width={66} />
                  <ToolName name={r.tool} />
                  <LayerChip layer={r.layer} />
                  <span className="min-w-0 flex-1 truncate text-muted" title={r.reason}>{visible(r.reason)}</span>
                  <span className="text-xs text-faint">{ago(r.at, now)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Most refused tools">
          {!data ? <Skeleton rows={4} height="h-6" /> : data.topRefused.length === 0 ? (
            <Empty title="No refusals in 24 hours" />
          ) : <Ranked items={data.topRefused.map((t) => ({ key: t.tool, label: <ToolName name={t.tool} />, count: t.count,
            title: t.tool }))} onPick={(k) => navigate(`/activity?allow=false&tool=${encodeURIComponent(k)}`)} />}
        </Card>
        {data && data.callers.length > 0 && (
          <Card title="Callers" className="lg:col-span-3">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-faint">
                <tr><th className="px-5 py-2.5 font-medium">Caller</th><th className="px-3 py-2.5 text-right font-medium">Allowed</th>
                  <th className="px-3 py-2.5 text-right font-medium">Refused</th><th className="px-5 py-2.5 text-right font-medium">Refused share</th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {data.callers.map((c) => (
                  <tr key={c.caller} className="cursor-pointer hover:bg-white/[0.02]"
                    onClick={() => navigate(`/activity?caller=${encodeURIComponent(c.caller)}`)}>
                    <td className="px-5 py-2.5">{visible(c.caller)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{c.allowed}</td>
                    <td className={`px-3 py-2.5 text-right tabular-nums ${c.refused ? "text-refuse" : ""}`}>{c.refused}</td>
                    <td className="px-5 py-2.5 text-right tabular-nums text-muted">{refusedShare(c.allowed, c.refused)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </div>
    </>
  );
}

function Tile({ label, value, note, tone, onClick }:
  { label: string; value?: number; note: string; tone: "fg" | "guard" | "refuse" | "pin"; onClick?: () => void }) {
  const colors = { fg: "text-fg", guard: "text-guard", refuse: "text-refuse", pin: "text-pin" };
  const body = (
    <>
      <p className="text-xs font-medium text-muted">{label}</p>
      <p className={`mt-2 text-[28px] font-semibold leading-none tabular-nums ${colors[tone]}`}>
        {value === undefined ? <span className="text-dim">–</span> : value.toLocaleString()}
      </p>
      <p className="mt-2 truncate text-xs text-faint">{note}</p>
    </>
  );
  const cls = "rounded-xl border border-line bg-panel p-4 text-left";
  return onClick
    ? <button type="button" onClick={onClick} className={`${cls} transition-colors hover:border-line-strong`}>{body}</button>
    : <div className={cls}>{body}</div>;
}

function Ranked({ items, onPick }:
  { items: Array<{ key: string; label: ReactNode; count: number; title: string }>; onPick: (key: string) => void }) {
  const max = Math.max(...items.map((i) => i.count), 1);
  return (
    <ul className="space-y-1 p-3">
      {items.map((i) => (
        <li key={i.key}>
          <button type="button" onClick={() => onPick(i.key)} title={i.title}
            className="w-full rounded-lg px-2 py-2 text-left hover:bg-white/[0.03]">
            <div className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">{i.label}</span>
              <span className="tabular-nums text-muted">{i.count}</span>
            </div>
            <div className="mt-1.5 h-1.5 rounded-full bg-white/[0.04]">
              <div className="h-full rounded-full bg-refuse/70" style={{ width: `${(i.count / max) * 100}%` }} />
            </div>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** 24 stacked bars, allowed below and refused above, with a table behind it for screen readers. */
function HourChart({ hours }: { hours: Data["hours"] }) {
  const max = Math.max(...hours.map((h) => h.allowed + h.refused), 1);
  const total = hours.reduce((n, h) => n + h.allowed + h.refused, 0);
  const W = 720;
  const H = 190;
  const bar = W / hours.length;
  const label = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "numeric" });
  if (!total) {
    return <Empty icon={<GateTrace state="idle" width={120} />} title="No calls in 24 hours">
      Calls appear here once an agent uses the gateway.</Empty>;
  }
  return (
    <div className="p-5">
      <div className="mb-3 flex gap-4 text-xs text-muted">
        <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-allow" />Allowed</span>
        <span className="inline-flex items-center gap-1.5"><span className="size-2.5 rounded-sm bg-refuse" />Refused</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H + 22}`} className="h-auto w-full" role="img"
        aria-label={`Decisions by hour over the last 24 hours: ${total} in all`}>
        {[0.5, 1].map((f) => (
          <line key={f} x1="0" x2={W} y1={H - H * f} y2={H - H * f} stroke="var(--color-line)" strokeDasharray="2 4" />
        ))}
        {hours.map((h, i) => {
          const a = (h.allowed / max) * H;
          const r = (h.refused / max) * H;
          return (
            <g key={h.hour}>
              <title>{`${label(h.hour)}: ${h.allowed} allowed, ${h.refused} refused`}</title>
              <rect x={i * bar + 3} y={H - a} width={bar - 6} height={a} rx="2" fill="var(--color-allow)" opacity="0.85" />
              <rect x={i * bar + 3} y={H - a - r} width={bar - 6} height={r} rx="2" fill="var(--color-refuse)" />
              {i % 6 === 0 && (
                <text x={i * bar + bar / 2} y={H + 16} textAnchor="middle" fontSize="11" fill="var(--color-faint)">
                  {label(h.hour)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <table className="sr-only">
        <caption>Decisions by hour</caption>
        <thead><tr><th>Hour</th><th>Allowed</th><th>Refused</th></tr></thead>
        <tbody>{hours.map((h) => <tr key={h.hour}><td>{label(h.hour)}</td><td>{h.allowed}</td><td>{h.refused}</td></tr>)}</tbody>
      </table>
    </div>
  );
}
