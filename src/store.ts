/**
 * Postgres: the approvals that write calls wait on, and the audit log.
 *
 * The audit log is append-only: triggers refuse UPDATE, DELETE and TRUNCATE on it,
 * so a decision, once written, stays as written. An approval is pending until it is
 * decided exactly once (approved or denied by a named approver, or expired, or
 * cancelled by the agent); the decision is made with a conditional UPDATE, so two
 * decisions cannot both land, and announced with NOTIFY to the call waiting on it.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { AuditEvent } from "./gateway.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS approvals (
  id           UUID        PRIMARY KEY,
  tool         TEXT        NOT NULL,
  caller       TEXT        NOT NULL,
  role         TEXT,
  arguments    JSONB       NOT NULL,
  status       TEXT        NOT NULL
               CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by   TEXT,
  decided_at   TIMESTAMPTZ,
  note         TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX IF NOT EXISTS approvals_pending ON approvals (requested_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS audit (
  id          BIGSERIAL   PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL,
  tool        TEXT        NOT NULL,
  caller      TEXT        NOT NULL,
  role        TEXT,
  allow       BOOLEAN     NOT NULL,
  reason      TEXT        NOT NULL,
  approval_id UUID        REFERENCES approvals (id)
);

CREATE OR REPLACE FUNCTION audit_is_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'the audit log is append-only';
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_no_change ON audit;
CREATE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit
  FOR EACH ROW EXECUTE FUNCTION audit_is_append_only();
DROP TRIGGER IF EXISTS audit_no_truncate ON audit;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit
  FOR EACH STATEMENT EXECUTE FUNCTION audit_is_append_only();
`;

const CHANNEL = "agentguard_approvals";

export type Status = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface Approval {
  id: string;
  tool: string;
  caller: string;
  role: string | null;
  arguments: unknown;
  status: Status;
  requested_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  note: string | null;
}

export interface AuditRow extends AuditEvent {
  id: string;
}

export class Store {
  private listener: pg.PoolClient | undefined;
  private readonly waiters = new Map<string, Set<() => void>>();

  /** `schema`, for tests: every table lives in it, created if missing. */
  constructor(private readonly pool: pg.Pool, private readonly schema?: string) {}

  static connect(url: string, schema?: string): Store {
    const options = schema ? `-c search_path=${schema}` : undefined;
    return new Store(new pg.Pool({ connectionString: url, max: 5, options }), schema);
  }

  /** Create what is missing, and start listening for decisions. */
  async open(): Promise<void> {
    if (this.schema) await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
    await this.pool.query(SCHEMA);
    // One connection kept for LISTEN; notifications wake the calls waiting on them.
    const listener = await this.pool.connect();
    listener.on("notification", (message) => {
      for (const wake of this.waiters.get(message.payload ?? "") ?? []) wake();
    });
    await listener.query(`LISTEN ${CHANNEL}`);
    this.listener = listener;
  }

  async close(): Promise<void> {
    this.listener?.release();
    this.listener = undefined;
    await this.pool.end();
  }

  async recordAudit(event: AuditEvent): Promise<void> {
    await this.pool.query(
      "INSERT INTO audit (at, tool, caller, role, allow, reason, approval_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [event.at, event.tool, event.caller, event.role ?? null, event.allow, event.reason,
        event.approval ?? null],
    );
  }

  async audit(limit = 100): Promise<AuditRow[]> {
    const { rows } = await this.pool.query(
      `SELECT id::text, at, tool, caller, role, allow, reason, approval_id AS approval
       FROM audit ORDER BY id DESC LIMIT $1`, [limit]);
    return rows.map((r) => ({ ...r, at: (r.at as Date).toISOString(), role: r.role ?? undefined,
      approval: r.approval ?? undefined }));
  }

  async requestApproval(request: { tool: string; caller: string; role?: string; arguments: unknown }):
    Promise<Approval> {
    const { rows } = await this.pool.query(
      `INSERT INTO approvals (id, tool, caller, role, arguments, status)
       VALUES ($1, $2, $3, $4, $5, 'pending') RETURNING *`,
      [randomUUID(), request.tool, request.caller, request.role ?? null,
        JSON.stringify(request.arguments ?? {})]);
    return rows[0];
  }

  async approval(id: string): Promise<Approval | undefined> {
    const { rows } = await this.pool.query("SELECT * FROM approvals WHERE id = $1", [id]);
    return rows[0];
  }

  async approvals(status?: Status): Promise<Approval[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM approvals WHERE $1::text IS NULL OR status = $1 ORDER BY requested_at`,
      [status ?? null]);
    return rows;
  }

  /**
   * Decide a pending approval. Returns it decided, or undefined if it was not
   * pending (already decided, or no such approval): a decision is made once.
   */
  async decide(id: string, status: Exclude<Status, "pending">, by: string | null,
    note?: string): Promise<Approval | undefined> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), note = $4
         WHERE id = $1 AND status = 'pending' RETURNING *`, [id, status, by, note ?? null]);
      if (rows.length) await client.query("SELECT pg_notify($1, $2)", [CHANNEL, id]);
      await client.query("COMMIT");          // the notification goes out with the commit
      return rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Wait until the approval is decided, the time runs out (it then expires) or the
   * signal aborts (it is then cancelled). Returns the approval as finally decided:
   * if a decision lands at the same moment as the timeout, the decision stands.
   */
  async waitForDecision(id: string, timeoutMs: number, signal?: AbortSignal): Promise<Approval> {
    let wake = () => {};
    const woken = new Promise<void>((resolve) => { wake = resolve; });
    const set = this.waiters.get(id) ?? new Set();
    set.add(wake);
    this.waiters.set(id, set);
    const timer = setTimeout(wake, timeoutMs);
    const onAbort = () => wake();
    signal?.addEventListener("abort", onAbort);
    try {
      // Listening before this read, so a decision made in between is not missed.
      let current = await this.approval(id);
      if (current?.status === "pending") {
        await woken;
        current = await this.approval(id);
      }
      if (current?.status !== "pending") return current as Approval;
      const ending = signal?.aborted ? "cancelled" : "expired";
      return (await this.decide(id, ending, null)) ?? (await this.approval(id)) as Approval;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      set.delete(wake);
      if (!set.size) this.waiters.delete(id);
    }
  }
}
