/** The admin API, as the console uses it. Every request carries the admin key. */

export type Role = "approver" | "auditor";
export type Status = "pending" | "approved" | "denied" | "expired" | "cancelled";
export type Layer = "rule" | "role" | "schema" | "secret" | "flow" | "pin" | "upstream" | "approval" | "rate"
  | "audit" | "cancelled";
export type Change = "approval" | "audit" | "pin";

export interface Me {
  name: string;
  role: Role;
  approvalTimeoutSeconds: number | null;
}

export interface Approval {
  id: string;
  tool: string;
  caller: string;
  role: string | null;
  arguments: unknown;
  status: Status;
  requested_at: string;
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  note: string | null;
  reason: string | null;
  session: string | null;
}

export interface AuditRow {
  id: string;
  at: string;
  tool: string;
  caller: string;
  role?: string;
  allow: boolean;
  reason: string;
  approval?: string;
  session?: string;
  layer?: Layer;
  arguments?: unknown;
  hash?: string;
}

export interface Overview {
  allowed: number;
  refused: number;
  pending: number;
  hours: Array<{ hour: string; allowed: number; refused: number }>;
  topRefused: Array<{ tool: string; count: number }>;
  byLayer: Array<{ layer: string; count: number }>;
  callers: Array<{ caller: string; allowed: number; refused: number }>;
}

export interface Rule {
  allow: boolean;
  kind: "read" | "write";
  roles?: string[];
  args?: Record<string, unknown>;
  rate?: { per_minute: number; burst?: number };
  approval?: boolean;
  untrusted?: boolean;
  after_untrusted?: "approve" | "deny";
}

export interface PolicyView {
  tools: Array<{ name: string; rule: Rule; offered: boolean | null; description: string | null }>;
  unruled: Array<{ name: string; description: string | null }>;
  error?: string;
}

export type PinStatus = "accepted" | "unreviewed" | "changed";

export interface Pin {
  tool: string;
  hash: string;
  definition: unknown;
  first_seen: string;
  accepted_by: string | null;
  accepted_at: string | null;
  pending_hash: string | null;
  pending_definition: unknown;
  changed_at: string | null;
  status: PinStatus;
}

export interface Finding {
  severity: "warning" | "note";
  tool?: string;
  message: string;
}

export interface DryRun {
  outcome: "allowed" | "held" | "refused";
  reason: string;
  layer?: Layer;
  steps: Array<{ layer: Layer; outcome: "pass" | "hold" | "refuse" | "skip"; note: string }>;
}

export interface Chain {
  rows: number;
  unchained: number;
  ok: boolean;
  brokenAt?: string;
  head?: string;
}

export interface AuditQuery {
  allow?: boolean;
  tool?: string;
  caller?: string;
  session?: string;
  layer?: string;
  before?: string;
  limit?: number;
}

/** A request the API refused, with its own words for why. */
export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class Api {
  constructor(private readonly key: string, private readonly base = "", private readonly onUnauthorized?: () => void) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${this.key}`, ...(init.body ? { "content-type": "application/json" } : {}) },
      });
    } catch {
      throw new ApiError(0, "Can't reach the gateway. Is it still running with --admin?");
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(res.status, body.error ?? `the server answered ${res.status}`);
    return body as T;
  }

  me(): Promise<Me> {
    return this.request("/admin/me");
  }

  async overview(): Promise<Overview> {
    return (await this.request<{ overview: Overview }>("/admin/overview")).overview;
  }

  async approvals(status?: Status, limit = 200): Promise<Approval[]> {
    const query = new URLSearchParams({ limit: String(limit), ...(status ? { status } : {}) });
    return (await this.request<{ approvals: Approval[] }>(`/admin/approvals?${query}`)).approvals;
  }

  async decide(id: string, verb: "approve" | "deny", note?: string): Promise<Approval> {
    return (await this.request<{ approval: Approval }>(`/admin/approvals/${encodeURIComponent(id)}/${verb}`, {
      method: "POST",
      body: JSON.stringify(note ? { note } : {}),
    })).approval;
  }

  async audit(query: AuditQuery = {}): Promise<AuditRow[]> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") params.set(key, String(value));
    }
    return (await this.request<{ audit: AuditRow[] }>(`/admin/audit?${params}`)).audit;
  }

  async verify(): Promise<Chain> {
    return (await this.request<{ chain: Chain }>("/admin/audit/verify")).chain;
  }

  policy(): Promise<PolicyView> {
    return this.request("/admin/policy");
  }

  pins(): Promise<{ enabled: boolean; pins: Pin[] }> {
    return this.request("/admin/pins");
  }

  async acceptPin(tool: string, hash: string): Promise<Pin> {
    return (await this.request<{ pin: Pin }>("/admin/pins/accept", {
      method: "POST", body: JSON.stringify({ tool, hash }) })).pin;
  }

  async lint(): Promise<Finding[]> {
    return (await this.request<{ findings: Finding[] }>("/admin/lint")).findings;
  }

  async check(input: { tool: string; role?: string; arguments: unknown; tainted: boolean }): Promise<DryRun> {
    return (await this.request<{ result: DryRun }>("/admin/check", { method: "POST", body: JSON.stringify(input) }))
      .result;
  }

  /**
   * Calls `onChange` with what changed whenever the gateway says so, and
   * `onLive(true|false)` as the stream connects and drops. Reconnects until
   * the returned function is called. EventSource cannot send the key, so the
   * stream is read with fetch.
   */
  events(onChange: (change: Change) => void, onLive: (live: boolean) => void): () => void {
    const stop = new AbortController();
    void (async () => {
      let wait = 1000;
      while (!stop.signal.aborted) {
        try {
          const res = await fetch(`${this.base}/admin/events`, {
            headers: { authorization: `Bearer ${this.key}` }, signal: stop.signal });
          if (!res.ok || !res.body) throw new Error(String(res.status));
          onLive(true);
          wait = 1000;
          // Changes missed while disconnected: read everything again.
          onChange("approval");
          onChange("audit");
          onChange("pin");
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let end: number;
            while ((end = buffer.indexOf("\n\n")) >= 0) {
              const event = /^event: (approval|audit|pin)$/m.exec(buffer.slice(0, end));
              buffer = buffer.slice(end + 2);
              if (event) onChange(event[1] as Change);
            }
          }
        } catch {
          // Dropped or refused: try again after a pause, unless we were stopped.
        }
        if (stop.signal.aborted) break;
        onLive(false);
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 15_000);
      }
    })();
    return () => stop.abort();
  }
}
