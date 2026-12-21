import { useState } from "react";
import { GateTrace } from "../components/GateTrace";
import { Key } from "../components/icons";
import { Button } from "../components/ui";

export function SignIn({ onSignIn, checking, rejected }:
  { onSignIn: (key: string) => Promise<string | undefined>; checking: boolean; rejected: boolean }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const shown = error ?? (rejected ? "Your key was refused. Sign in again with a key from AGENTGUARD_ADMIN_KEYS." : undefined);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(await onSignIn(key.trim()));
    setBusy(false);
  }

  return (
    <div className="relative grid min-h-full place-items-center overflow-hidden px-4 py-16">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0
        bg-[radial-gradient(60rem_30rem_at_50%_-10%,color-mix(in_oklab,var(--color-guard)_9%,transparent),transparent)]" />
      <div className="relative w-full max-w-sm">
        <div className="mb-8 flex flex-col items-center text-center">
          <GateTrace state="held" width={176} />
          <h1 className="mt-5 text-xl font-semibold tracking-tight">AgentGuard console</h1>
          <p className="mt-1.5 text-sm text-muted">
            Decide held tool calls, see why every call was allowed or refused, and review your tools.
          </p>
        </div>

        <form onSubmit={submit} className="rounded-xl border border-line bg-panel p-5">
          <label htmlFor="key" className="text-sm font-medium">Admin key</label>
          <div className="relative mt-2">
            <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint">
              <Key width={16} height={16} />
            </span>
            <input
              id="key"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={key}
              onChange={(e) => setKey(e.target.value)}
              aria-invalid={shown ? true : undefined}
              aria-describedby={shown ? "key-error" : "key-hint"}
              className="w-full rounded-lg border border-line-strong bg-ink py-2.5 pr-3 pl-9 font-mono text-sm
                focus:border-guard focus:outline-none"
            />
          </div>
          {shown
            ? <p id="key-error" role="alert" className="mt-2 text-sm text-refuse">{shown}</p>
            : <p id="key-hint" className="mt-2 text-xs text-faint">Kept in this tab only, and forgotten when you close it.</p>}
          <Button type="submit" tone="guard" disabled={!key.trim() || busy || checking} className="mt-5 w-full">
            {busy || checking ? "Checking…" : "Sign in"}
          </Button>
          <details className="mt-4 text-sm text-muted">
            <summary className="cursor-pointer text-xs text-faint hover:text-muted">Where do I find my key?</summary>
            <p className="mt-2 text-xs leading-relaxed">
              The gateway reads admin keys from <code className="font-mono text-fg">AGENTGUARD_ADMIN_KEYS</code> as
              {" "}<code className="font-mono text-fg">secret:name:role</code>. Use the secret part. Approvers decide
              held calls and accept tool changes; auditors can only read.
            </p>
          </details>
        </form>
      </div>
    </div>
  );
}
