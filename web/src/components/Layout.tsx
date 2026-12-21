import { useEffect, type ReactNode } from "react";
import { PAGES } from "../App";
import { useLoad } from "../hooks";
import { useSession } from "../state";
import { Gauge, Inbox, List, LogOut, Shield, Wrench } from "./icons";

const ICONS: Record<string, (p: { width?: number; height?: number }) => ReactNode> = {
  "/": Gauge,
  "/approvals": Inbox,
  "/activity": List,
  "/tools": Wrench,
};

/** Counts for the badges on Approvals (waiting) and Tools (changed definitions). */
function useCounts() {
  const { api, approvalsVersion, pinsVersion } = useSession();
  const { data: pending } = useLoad(() => api.approvals("pending"), [api, approvalsVersion]);
  const { data: pins } = useLoad(() => api.pins(), [api, pinsVersion]);
  return {
    waiting: pending?.filter((a) => Date.parse(a.expires_at) > Date.now()).length ?? 0,
    changed: pins?.pins.filter((p) => p.status === "changed").length ?? 0,
  };
}

function NavLink({ path, label, current, count, tone, compact = false }:
  { path: string; label: string; current: boolean; count: number; tone: "guard" | "pin"; compact?: boolean }) {
  const { navigate } = useSession();
  const Icon = ICONS[path]!;
  const badge = count > 0 && (
    <span className={`rounded-full px-1.5 py-px text-[11px] font-bold tabular-nums text-ink
      ${tone === "guard" ? "bg-guard" : "bg-pin"} ${compact ? "absolute -top-1 left-1/2 ml-1.5" : "ml-auto"}`}>
      {count}
    </span>
  );
  return (
    <a
      href={path}
      aria-current={current ? "page" : undefined}
      aria-label={count ? `${label}, ${count} ${tone === "guard" ? "waiting" : "to review"}` : undefined}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        navigate(path);
      }}
      className={compact
        ? `relative flex min-h-12 flex-1 flex-col items-center justify-center gap-0.5 text-[11px]
           ${current ? "text-guard" : "text-muted"}`
        : `flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors
           ${current ? "bg-white/[0.06] text-fg" : "text-muted hover:bg-white/[0.03] hover:text-fg"}`}
    >
      <span className={!compact && current ? "text-guard" : ""}><Icon width={20} height={20} /></span>
      {label}
      {badge}
    </a>
  );
}

export function Layout({ current, onSignOut, children }:
  { current: string; onSignOut: () => void; children: ReactNode }) {
  const { me, live } = useSession();
  const { waiting, changed } = useCounts();

  useEffect(() => {
    document.title = waiting ? `(${waiting}) AgentGuard` : "AgentGuard console";
  }, [waiting]);

  const count = (path: string) => (path === "/approvals" ? waiting : path === "/tools" ? changed : 0);
  const tone = (path: string) => (path === "/tools" ? "pin" : "guard") as "guard" | "pin";

  return (
    <div className="flex min-h-full flex-col md:flex-row">
      {/* The panel runs the page's full height; its contents stay in view as the page scrolls. */}
      <aside className="hidden shrink-0 border-r border-line bg-panel/60 md:block md:w-60">
        <div className="flex flex-col md:sticky md:top-0 md:h-screen">
        <div className="flex items-center gap-2.5 px-5 py-5">
          <span className="grid size-8 place-items-center rounded-lg bg-guard/10 text-guard ring-1 ring-guard/30">
            <Shield width={18} height={18} />
          </span>
          <div className="leading-tight">
            <p className="text-[15px] font-semibold tracking-tight">AgentGuard</p>
            <p className="text-xs text-faint">console</p>
          </div>
        </div>
        <nav aria-label="Pages" className="flex flex-col gap-1 px-3">
          {PAGES.map((p) => (
            <NavLink key={p.path} path={p.path} label={p.label} current={p.path === current}
              count={count(p.path)} tone={tone(p.path)} />
          ))}
        </nav>
        <div className="mt-auto border-t border-line p-4">
          <LiveDot live={live} />
          <div className="mt-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{me.name}</p>
              <p className="text-xs capitalize text-faint">{me.role}</p>
            </div>
            <button type="button" onClick={onSignOut} title="Sign out" aria-label="Sign out"
              className="rounded-md p-2 text-faint hover:bg-white/5 hover:text-fg">
              <LogOut width={18} height={18} />
            </button>
          </div>
        </div>
        </div>
      </aside>

      {/* Phones: a slim top bar, and the pages as a tab bar at the bottom. */}
      <header className="sticky top-0 z-20 flex items-center justify-between border-b border-line bg-ink/90 px-4 py-3
        backdrop-blur md:hidden">
        <div className="flex items-center gap-2">
          <span className="text-guard"><Shield width={18} height={18} /></span>
          <span className="text-sm font-semibold">AgentGuard</span>
        </div>
        <div className="flex items-center gap-3">
          <LiveDot live={live} />
          <button type="button" onClick={onSignOut} aria-label="Sign out" className="p-1.5 text-faint">
            <LogOut width={18} height={18} />
          </button>
        </div>
      </header>

      <main className="min-w-0 flex-1 px-4 pt-6 pb-24 md:px-10 md:py-9">
        <div className="mx-auto max-w-6xl">{children}</div>
      </main>

      <nav aria-label="Pages" className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-panel/95 backdrop-blur
        pb-[env(safe-area-inset-bottom)] md:hidden">
        {PAGES.map((p) => (
          <NavLink key={p.path} path={p.path} label={p.label} current={p.path === current}
            count={count(p.path)} tone={tone(p.path)} compact />
        ))}
      </nav>
    </div>
  );
}

function LiveDot({ live }: { live: boolean }) {
  return (
    <div className="flex items-center gap-2 text-xs text-muted" role="status">
      <span className={`size-2 rounded-full ${live ? "bg-allow animate-pulse-dot" : "bg-dim"}`} />
      {live ? "Live" : "Reconnecting…"}
    </div>
  );
}

export function PageHeader({ title, children, action }:
  { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {children && <p className="mt-1.5 max-w-2xl text-sm text-muted">{children}</p>}
      </div>
      {action}
    </div>
  );
}
