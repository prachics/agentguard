import { useMemo, useState } from "react";
import type { DryRun, Pin, PolicyView, Rule } from "../api";
import { GateTrace } from "../components/GateTrace";
import { Alert, Check, Pin as PinIcon, Play } from "../components/icons";
import { PageHeader } from "../components/Layout";
import { Badge, Button, Card, Empty, ErrorNote, Field, JsonView, LayerChip, Skeleton, ToolName,
  inputClass } from "../components/ui";
import { diffLines, stableJson } from "../diff";
import { ago, visible } from "../format";
import { useLoad } from "../hooks";
import { useSession } from "../state";

export function Tools() {
  const { api, pinsVersion } = useSession();
  const policy = useLoad(() => api.policy(), [api]);
  const pins = useLoad(() => api.pins(), [api, pinsVersion]);
  const lint = useLoad(() => api.lint(), [api, pinsVersion]);
  const byTool = useMemo(() => new Map((pins.data?.pins ?? []).map((p) => [p.tool, p])), [pins.data]);
  const review = (pins.data?.pins ?? []).filter((p) => p.status === "changed");
  // One line for every definition never reviewed, rather than one per tool.
  const findings = useMemo(() => {
    if (!lint.data) return undefined;
    const unreviewed = lint.data.filter((f) => f.message.endsWith("definition has never been reviewed"));
    const rest = lint.data.filter((f) => !unreviewed.includes(f));
    return unreviewed.length
      ? [...rest, { severity: "note" as const, message: `${unreviewed.length} tool definition${unreviewed.length === 1 ? " has" : "s have"} never been reviewed: open a rule below to mark it reviewed` }]
      : rest;
  }, [lint.data]);

  return (
    <>
      <PageHeader title="Tools">
        What the agent can reach: each tool's rule, whether its definition was reviewed, and what to tighten.
        The policy itself lives in the config file.
      </PageHeader>

      {review.length > 0 && (
        <section aria-labelledby="review" className="mb-8">
          <h2 id="review" className="mb-3 flex items-center gap-2 text-sm font-semibold text-pin">
            <PinIcon width={16} height={16} /> {review.length} definition{review.length === 1 ? "" : "s"} changed
          </h2>
          <div className="space-y-4">{review.map((p) => <PinReview key={p.tool} pin={p} />)}</div>
        </section>
      )}

      <div className="mb-8 grid gap-4 lg:grid-cols-5 [&>*]:min-w-0">
        <TryACall policy={policy.data} className="lg:col-span-3" />
        <Card title="To tighten" className="lg:col-span-2">
          {!findings ? <Skeleton rows={3} /> : findings.length === 0 ? (
            <Empty icon={<Check width={24} height={24} />} title="Nothing to tighten" />
          ) : (
            <ul className="divide-y divide-line">
              {findings.map((f, i) => (
                <li key={i} className="flex gap-3 px-5 py-3 text-sm">
                  <span className={f.severity === "warning" ? "text-guard" : "text-faint"}>
                    <Alert width={16} height={16} />
                  </span>
                  <span className={f.severity === "warning" ? "text-fg" : "text-muted"}>{visible(f.message)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card title="Rules" action={policy.data?.error && <span className="text-xs text-refuse">{policy.data.error}</span>}>
        {policy.error && <div className="p-4"><ErrorNote>{policy.error}</ErrorNote></div>}
        {!policy.data ? <Skeleton rows={6} /> : policy.data.tools.length === 0 ? (
          <Empty title="No rules">Every tool is denied. Add rules under tools: in the config file.</Empty>
        ) : (
          <ul className="divide-y divide-line">
            {policy.data.tools.map((t) => <RuleRow key={t.name} tool={t} pin={byTool.get(t.name)}
              pinning={pins.data?.enabled ?? false} />)}
          </ul>
        )}
      </Card>

      {policy.data && policy.data.unruled.length > 0 && (
        <Card title="Offered, with no rule (denied)" className="mt-4">
          <ul className="divide-y divide-line">
            {policy.data.unruled.map((t) => (
              <li key={t.name} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-3">
                <ToolName name={t.name} />
                {t.description && <span className="text-sm text-faint">{visible(t.description)}</span>}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

function RuleRow({ tool, pin, pinning }: { tool: PolicyView["tools"][number]; pin?: Pin; pinning: boolean }) {
  const { rule } = tool;
  return (
    <li>
      <details className="group">
        <summary className="grid cursor-pointer grid-cols-1 gap-2 px-5 py-3.5 hover:bg-white/[0.02] md:grid-cols-[minmax(0,1.4fr)_minmax(0,2fr)] md:items-center">
          <div className="min-w-0">
            <ToolName name={tool.name} />
            {tool.offered === false && <span className="ml-2 text-xs text-refuse">not offered upstream</span>}
            {tool.description && <p className="mt-0.5 truncate text-xs text-faint">{visible(tool.description)}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {rule.allow ? <Badge tone="allow">Allowed</Badge> : <Badge tone="refuse">Denied</Badge>}
            <Badge tone="quiet">{rule.kind}</Badge>
            {rule.roles?.map((r) => <Badge key={r} tone="info">{r}</Badge>)}
            {rule.approval && <Badge tone="wait">needs approval</Badge>}
            {rule.untrusted && <Badge tone="taint">untrusted output</Badge>}
            {rule.after_untrusted && <Badge tone="taint">after untrusted: {rule.after_untrusted}</Badge>}
            {rule.rate && <Badge tone="quiet">{rule.rate.per_minute}/min</Badge>}
            {rule.args ? <Badge tone="quiet">schema</Badge> : rule.allow && <Badge tone="wait">no schema</Badge>}
            {pinning && pin && <PinBadge pin={pin} />}
          </div>
        </summary>
        <div className="grid gap-4 px-5 pb-5 md:grid-cols-2 [&>*]:min-w-0">
          <div>
            <p className="mb-1.5 text-xs font-medium text-faint">Argument schema</p>
            {rule.args ? <JsonView value={rule.args} /> : <p className="text-sm text-muted">None: any arguments pass.</p>}
          </div>
          <div>
            <p className="mb-1.5 text-xs font-medium text-faint">Rule</p>
            <JsonView value={Object.fromEntries(Object.entries(rule).filter(([k]) => k !== "args")) as Rule} />
          </div>
          {pinning && pin && pin.status === "unreviewed" && <MarkReviewed pin={pin} />}
        </div>
      </details>
    </li>
  );
}

/** Accept a definition seen for the first time, after reading it. */
function MarkReviewed({ pin }: { pin: Pin }) {
  const { api, me } = useSession();
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <div className="md:col-span-2">
      <p className="mb-1.5 text-xs font-medium text-faint">Definition the agent reads (never reviewed)</p>
      <JsonView value={pin.definition} />
      {me.role === "approver" && (
        <div className="mt-3 flex items-center gap-3">
          <Button tone="pin" onClick={() => api.acceptPin(pin.tool, pin.hash).catch((e: unknown) =>
            setError(e instanceof Error ? e.message : String(e)))}>
            <Check width={16} height={16} />Mark reviewed
          </Button>
          {error && <span className="text-sm text-refuse">{error}</span>}
        </div>
      )}
    </div>
  );
}

function PinBadge({ pin }: { pin: Pin }) {
  if (pin.status === "changed") return <Badge tone="pin"><PinIcon width={12} height={12} />changed, held</Badge>;
  if (pin.status === "unreviewed") return <Badge tone="quiet"><PinIcon width={12} height={12} />not reviewed</Badge>;
  return <Badge tone="quiet"><PinIcon width={12} height={12} />reviewed by {visible(pin.accepted_by ?? "")}</Badge>;
}

/** A changed definition, old and new side by side, to accept or leave blocked. */
function PinReview({ pin }: { pin: Pin }) {
  const { api, me } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const lines = useMemo(() => diffLines(visible(stableJson(pin.definition)), visible(stableJson(pin.pending_definition))),
    [pin.definition, pin.pending_definition]);
  const before = describe(pin.definition);
  const after = describe(pin.pending_definition);

  async function accept() {
    setBusy(true);
    setError(undefined);
    try {
      await api.acceptPin(pin.tool, pin.pending_hash!);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <article className="overflow-hidden rounded-xl border border-pin/35 bg-panel">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <ToolName name={pin.tool} className="text-[15px]" />
          <p className="mt-1 text-sm text-muted">
            Its definition changed {pin.changed_at ? ago(pin.changed_at) : ""}. The agent cannot see or call it until
            someone accepts the change.
          </p>
        </div>
        <Badge tone="pin"><PinIcon width={12} height={12} />Definition changed</Badge>
      </header>
      {after.length > before.length + 40 && (
        <p className="border-b border-line bg-pin/[0.06] px-5 py-2.5 text-sm text-pin">
          The description grew from {before.length} to {after.length} characters. New text in a description is read by
          the agent as an instruction.
        </p>
      )}
      <div className="grid gap-px bg-line md:grid-cols-2 [&>*]:min-w-0">
        <DiffSide title="Pinned (what was accepted)" lines={lines.filter((l) => l.kind !== "add")} />
        <DiffSide title="Offered now" lines={lines.filter((l) => l.kind !== "remove")} />
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-5 py-4">
        {error && <span className="mr-auto text-sm text-refuse">{error}</span>}
        {me.role === "approver" ? (
          <>
            <span className="mr-auto text-xs text-faint">Leaving it keeps the tool blocked.</span>
            <Button tone="pin" onClick={accept} disabled={busy}>{busy ? "Accepting…" : "Accept new definition"}</Button>
          </>
        ) : <span className="text-xs text-faint">Only an approver can accept a change.</span>}
      </footer>
    </article>
  );
}

function describe(definition: unknown): string {
  const d = (definition ?? {}) as { description?: string | null };
  return d.description ?? "";
}

function DiffSide({ title, lines }: { title: string; lines: ReturnType<typeof diffLines> }) {
  return (
    <div className="min-w-0 bg-panel">
      <p className="border-b border-line px-4 py-2 text-xs font-medium text-faint">{title}</p>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words p-3 font-mono text-[12px] leading-relaxed">
        {lines.map((l, i) => {
          if (l.kind === "same") return <div key={i} className="text-muted"><span className="select-none text-dim">  </span>{l.text}</div>;
          const Tag = l.kind === "add" ? "ins" : "del";
          return (
            <Tag key={i} className={`block no-underline ${l.kind === "add" ? "bg-allow/10 text-allow" : "bg-refuse/10 text-refuse"}`}>
              <span className="select-none">{l.kind === "add" ? "+ " : "- "}</span>{l.text}
            </Tag>
          );
        })}
      </pre>
    </div>
  );
}

/** A dry run: what the gateway would do with a call, without making it. */
function TryACall({ policy, className }: { policy?: PolicyView; className?: string }) {
  const { api } = useSession();
  const names = policy?.tools.map((t) => t.name) ?? [];
  const [tool, setTool] = useState("");
  const [role, setRole] = useState("");
  const [args, setArgs] = useState("{}");
  const [tainted, setTainted] = useState(false);
  const [result, setResult] = useState<DryRun | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const chosen = tool || names[0] || "";

  async function run(e: React.FormEvent) {
    e.preventDefault();
    setError(undefined);
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      setError("The arguments are not valid JSON, like {\"path\": \"notes/a.md\"}.");
      return;
    }
    try {
      setResult(await api.check({ tool: chosen, ...(role.trim() ? { role: role.trim() } : {}), arguments: parsed, tainted }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const state = result?.outcome === "allowed" ? "allowed" : result?.outcome === "held" ? "held" : result ? "refused" : "idle";
  return (
    <Card title="Try a call" className={className}
      action={<span className="text-xs text-faint">A dry run: nothing reaches the tool</span>}>
      <form onSubmit={run} className="grid gap-3 p-5 sm:grid-cols-2">
        <Field label="Tool">
          <select className={`${inputClass} font-mono`} value={chosen} onChange={(e) => setTool(e.target.value)}>
            {names.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </Field>
        <Field label="Caller's role" hint="Empty: a caller with no role">
          <input className={inputClass} value={role} onChange={(e) => setRole(e.target.value)} placeholder="writer" />
        </Field>
        <div className="sm:col-span-2">
          <Field label="Arguments (JSON)">
            <textarea className={`${inputClass} min-h-24 font-mono text-[13px]`} value={args} spellCheck={false}
              onChange={(e) => setArgs(e.target.value)} />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted sm:col-span-2">
          <input type="checkbox" checked={tainted} onChange={(e) => setTainted(e.target.checked)}
            className="size-4 accent-[var(--color-taint)]" />
          The session has already read untrusted content (a web page, an email)
        </label>
        {error && <div className="sm:col-span-2"><ErrorNote>{error}</ErrorNote></div>}
        <div className="sm:col-span-2">
          <Button type="submit" tone="guard" disabled={!chosen}><Play width={16} height={16} />Check</Button>
        </div>
      </form>
      {result && (
        <div className="border-t border-line p-5" aria-live="polite">
          <div className="flex flex-wrap items-center gap-3">
            <GateTrace state={state} tainted={tainted} />
            <span className={`text-sm font-semibold ${state === "allowed" ? "text-allow" : state === "held" ? "text-guard" : "text-refuse"}`}>
              {result.outcome === "allowed" ? "Would be allowed" : result.outcome === "held" ? "Would be held" : "Would be refused"}
            </span>
            <LayerChip layer={result.layer} />
          </div>
          <p className="mt-2 text-sm text-muted">{visible(result.reason)}</p>
          <ol className="mt-4 space-y-1.5">
            {result.steps.map((s, i) => (
              <li key={i} className="flex items-start gap-3 text-sm">
                <span className={`mt-0.5 w-14 shrink-0 text-xs font-semibold uppercase tracking-wide ${{
                  pass: "text-allow", hold: "text-guard", refuse: "text-refuse", skip: "text-faint" }[s.outcome]}`}>
                  {s.outcome}
                </span>
                <span className="w-20 shrink-0 text-faint">{s.layer}</span>
                <span className="text-muted">{visible(s.note)}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </Card>
  );
}
