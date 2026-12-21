import { useEffect, useMemo, useState } from "react";
import type { AuditQuery, AuditRow } from "../api";
import { GateTrace } from "../components/GateTrace";
import { Link, List, Shield } from "../components/icons";
import { PageHeader } from "../components/Layout";
import { Button, Card, Drawer, Empty, ErrorNote, Field, JsonView, LayerChip, Outcome, Segmented, Skeleton,
  ToolName, inputClass } from "../components/ui";
import { ago, clock, LAYERS, visible } from "../format";
import { useLoad } from "../hooks";
import { useSession } from "../state";

const PAGE = 50;

export function Activity() {
  const { api, auditVersion, location, navigate } = useSession();
  const q = location.query;
  const query: AuditQuery = useMemo(() => ({
    ...(q.get("allow") ? { allow: q.get("allow") === "true" } : {}),
    ...(q.get("layer") ? { layer: q.get("layer")! } : {}),
    ...(q.get("tool") ? { tool: q.get("tool")! } : {}),
    ...(q.get("caller") ? { caller: q.get("caller")! } : {}),
    ...(q.get("session") ? { session: q.get("session")! } : {}),
  }), [q]);
  const key = JSON.stringify(query);

  const [rows, setRows] = useState<AuditRow[] | undefined>(undefined);
  const [waiting, setWaiting] = useState<AuditRow[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [more, setMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [open, setOpen] = useState<AuditRow | undefined>(undefined);
  const { data: policy } = useLoad(() => api.policy(), [api]);

  // A new filter: start again from the newest rows.
  useEffect(() => {
    let current = true;
    setRows(undefined);
    setWaiting([]);
    api.audit({ ...query, limit: PAGE }).then(
      (page) => { if (current) { setRows(page); setMore(page.length === PAGE); setError(undefined); } },
      (e: unknown) => { if (current) setError(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, key]);

  // New rows wait behind a pill instead of moving the table under the reader's eyes.
  useEffect(() => {
    if (!rows || auditVersion === 0) return;
    let current = true;
    const top = rows[0]?.id ?? "0";
    api.audit({ ...query, limit: PAGE }).then((page) => {
      if (!current) return;
      const fresh = page.filter((r) => BigInt(r.id) > BigInt(top));
      if (fresh.length) setWaiting(fresh);
    }, () => {});
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auditVersion]);

  function set(name: string, value: string | undefined) {
    const next = new URLSearchParams(q);
    if (value) next.set(name, value); else next.delete(name);
    const search = next.toString();
    navigate(`/activity${search ? `?${search}` : ""}`);
  }

  async function older() {
    if (!rows?.length) return;
    setLoadingOlder(true);
    try {
      const page = await api.audit({ ...query, limit: PAGE, before: rows[rows.length - 1]!.id });
      setRows([...rows, ...page]);
      setMore(page.length === PAGE);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingOlder(false);
    }
  }

  const filtered = Object.keys(query).length > 0;
  const tools = policy ? [...policy.tools.map((t) => t.name), ...policy.unruled.map((t) => t.name)].sort() : [];

  return (
    <>
      <PageHeader title="Activity">
        Every decision the gateway made, newest first: what was called, by whom, and which check decided.
      </PageHeader>

      <Card className="mb-4 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <Segmented label="Outcome" value={q.get("allow") ?? "all"}
            options={[{ value: "all", label: "All" }, { value: "true", label: "Allowed" }, { value: "false", label: "Refused" }]}
            onChange={(v) => set("allow", v === "all" ? undefined : v)} />
          <div className="w-40">
            <Field label="Check">
              <select className={inputClass} value={q.get("layer") ?? ""} onChange={(e) => set("layer", e.target.value)}>
                <option value="">Any check</option>
                {Object.entries(LAYERS).filter(([k]) => k !== "unknown").map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </Field>
          </div>
          <div className="w-56">
            <Field label="Tool">
              <select className={`${inputClass} font-mono`} value={q.get("tool") ?? ""} onChange={(e) => set("tool", e.target.value)}>
                <option value="">Any tool</option>
                {tools.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </Field>
          </div>
          <div className="w-40">
            <Field label="Caller">
              <input className={inputClass} defaultValue={q.get("caller") ?? ""} placeholder="Any caller"
                onKeyDown={(e) => { if (e.key === "Enter") set("caller", (e.target as HTMLInputElement).value.trim()); }}
                onBlur={(e) => { if (e.target.value.trim() !== (q.get("caller") ?? "")) set("caller", e.target.value.trim()); }} />
            </Field>
          </div>
          {q.get("session") && (
            <div className="flex items-center gap-2 rounded-lg bg-info/10 px-3 py-2 text-sm text-info ring-1 ring-info/25">
              One session <span className="font-mono text-xs">{q.get("session")!.slice(0, 8)}</span>
              <button type="button" onClick={() => set("session", undefined)} aria-label="Show all sessions"
                className="text-info/70 hover:text-info">✕</button>
            </div>
          )}
          {filtered && <Button onClick={() => navigate("/activity")} className="ml-auto">Clear filters</Button>}
        </div>
      </Card>

      {error && <div className="mb-4"><ErrorNote onRetry={() => navigate(location.path + (q.toString() ? `?${q}` : ""))}>{error}</ErrorNote></div>}

      <Card className="overflow-hidden">
        {waiting.length > 0 && (
          <button type="button" onClick={() => { setRows([...waiting, ...(rows ?? [])]); setWaiting([]); }}
            className="flex w-full items-center justify-center gap-2 border-b border-line bg-info/10 py-2 text-sm
              font-medium text-info hover:bg-info/15">
            {waiting.length} new — show
          </button>
        )}
        {!rows ? <Skeleton rows={8} /> : rows.length === 0 ? (
          <Empty icon={<List width={28} height={28} />} title={filtered ? "No calls match" : "No calls yet"}>
            {filtered ? <Button onClick={() => navigate("/activity")} className="mt-3">Clear filters</Button>
              : "Point an agent at the gateway and its calls appear here as they happen."}
          </Empty>
        ) : (
          <table className="w-full text-sm">
            <caption className="sr-only">Audit log</caption>
            <thead className="hidden border-b border-line text-left text-xs text-faint md:table-header-group">
              <tr>
                <th className="px-5 py-2.5 font-medium">Time</th>
                <th className="px-3 py-2.5 font-medium">Outcome</th>
                <th className="px-3 py-2.5 font-medium">Tool</th>
                <th className="px-3 py-2.5 font-medium">Caller</th>
                <th className="px-3 py-2.5 font-medium">Why</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((row) => (
                <tr key={row.id} onClick={() => setOpen(row)} className="grid cursor-pointer grid-cols-[auto_1fr] gap-x-3
                  gap-y-1 px-4 py-3 hover:bg-white/[0.025] md:table-row md:p-0">
                  <td className="font-mono text-xs text-faint tabular-nums md:px-5 md:py-2.5" title={row.at}>{clock(row.at)}</td>
                  <td className="justify-self-end md:px-3 md:py-2.5"><Outcome outcome={row.allow ? "allowed" : "refused"} /></td>
                  <td className="md:px-3 md:py-2.5">
                    <button type="button" className="text-left" onClick={(e) => { e.stopPropagation(); setOpen(row); }}>
                      <ToolName name={row.tool} />
                    </button>
                  </td>
                  <td className="justify-self-end text-muted md:px-3 md:py-2.5">
                    {visible(row.caller)}{row.role && <span className="text-faint"> · {visible(row.role)}</span>}
                  </td>
                  <td className="col-span-2 flex min-w-0 items-center gap-2 md:table-cell md:max-w-md md:px-3 md:py-2.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <LayerChip layer={row.layer} />
                      <span className="truncate text-muted" title={row.reason}>{visible(row.reason)}</span>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rows && rows.length > 0 && (
          <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
            <ChainStatus />
            {more && <Button onClick={older} disabled={loadingOlder}>{loadingOlder ? "Loading…" : "Load older"}</Button>}
          </footer>
        )}
      </Card>

      <Drawer open={Boolean(open)} onClose={() => setOpen(undefined)}
        title={open ? <ToolName name={open.tool} /> : ""}>
        {open && <RowDetail row={open} onSession={(s) => { setOpen(undefined); set("session", s); }} />}
      </Drawer>
    </>
  );
}

function RowDetail({ row, onSession }: { row: AuditRow; onSession: (session: string) => void }) {
  return (
    <div className="space-y-5 text-sm">
      <div className="flex items-center gap-3">
        <GateTrace state={row.allow ? "allowed" : "refused"} tainted={row.layer === "flow"} />
        <Outcome outcome={row.allow ? "allowed" : "refused"} />
        <LayerChip layer={row.layer} />
      </div>
      <p className="whitespace-pre-wrap break-words text-fg">{visible(row.reason)}</p>
      <dl className="grid grid-cols-[7rem_1fr] gap-x-4 gap-y-2">
        <dt className="text-faint">When</dt><dd>{new Date(row.at).toLocaleString()} <span className="text-faint">({ago(row.at)})</span></dd>
        <dt className="text-faint">Caller</dt><dd>{visible(row.caller)}{row.role && ` · ${visible(row.role)}`}</dd>
        {row.session && (<>
          <dt className="text-faint">Session</dt>
          <dd><button type="button" onClick={() => onSession(row.session!)} className="inline-flex items-center gap-1 font-mono
            text-xs text-info hover:underline"><Link width={14} height={14} />{row.session.slice(0, 13)}… view session</button></dd>
        </>)}
        {row.approval && (<><dt className="text-faint">Approval</dt><dd className="font-mono text-xs">{row.approval}</dd></>)}
        <dt className="text-faint">Row</dt><dd className="font-mono text-xs">#{row.id}</dd>
        {row.hash && (<><dt className="text-faint">Chain hash</dt><dd className="break-all font-mono text-xs text-muted">{row.hash}</dd></>)}
      </dl>
      {row.arguments !== undefined && (
        <div>
          <p className="mb-1.5 text-xs font-medium text-faint">Arguments, secrets masked</p>
          <JsonView value={row.arguments} />
        </div>
      )}
      <Button onClick={() => void navigator.clipboard?.writeText(JSON.stringify(row, null, 2))}>Copy as JSON</Button>
    </div>
  );
}

function ChainStatus() {
  const { api, auditVersion } = useSession();
  const { data, error } = useLoad(() => api.verify(), [api, auditVersion]);
  if (error) return <span className="text-xs text-faint">Chain not checked: {error}</span>;
  if (!data) return <span className="text-xs text-faint">Checking the chain…</span>;
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs ${data.ok ? "text-allow" : "text-refuse"}`}>
      <Shield width={15} height={15} />
      {data.ok
        ? `Append-only, hash chain verified (${data.rows - data.unchained} rows)`
        : `Hash chain broken at row #${data.brokenAt}: a row was changed or removed`}
    </span>
  );
}
