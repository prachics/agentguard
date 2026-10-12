/**
 * Postgres: the approvals that write calls wait on, and the audit log.
 *
 * The audit log is append-only: triggers refuse UPDATE, DELETE and TRUNCATE on it,
 * so a decision, once written, stays as written. That holds against the gateway
 * and anything using its connection; the owner of the tables can drop the
 * triggers, which a separate, insert-only role for the gateway would prevent. An approval is pending until it is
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
  -- Past this, no approver may decide it: the call that asked has given up.
  expires_at   TIMESTAMPTZ NOT NULL,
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
  private closed = false;
  private readonly waiters = new Map<string, Set<() => void>>();

  /**
   * `schema`, for tests: every table lives in it, created if missing.
   * `relistenAfterMs`: how long to wait before replacing a lost listening connection.
   */
  constructor(private readonly pool: pg.Pool, private readonly schema?: string,
    private readonly log: (event: object) => void = () => {}, private readonly relistenAfterMs = 100) {
    // A connection the server closed: the pool drops it and opens another when one
    // is needed. Every connection gets its own handler too, since a lost one in use
    // reports the loss after its query has already failed, when nothing else is
    // listening; unhandled, that error would end the process.
    const lost = (error: Error) => log({ event: "database", error: error.message });
    pool.on("error", lost);
    pool.on("connect", (client) => client.on("error", lost));
  }

  static connect(url: string, schema?: string, log?: (event: object) => void,
    relistenAfterMs?: number): Store {
    const options = schema ? `-c search_path=${schema}` : undefined;
    return new Store(new pg.Pool({ connectionString: url, max: 5, options,
      application_name: schema ? `agentguard ${schema}` : "agentguard" }), schema, log, relistenAfterMs);
  }

  /** Create what is missing, expire what was left waiting, and listen for decisions. */
  async open(): Promise<void> {
    if (this.schema) await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
    await this.pool.query(SCHEMA);
    await this.expireOverdue();
    await this.listen();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listener?.release();
    this.listener = undefined;
    await this.pool.end();
  }

  /**
   * One connection is kept for LISTEN. If it is lost, another is opened (retrying
   * every second), and every waiting call is woken to read its approval again,
   * since a decision may have been announced while nobody was listening.
   */
  private async listen(): Promise<void> {
    const listener = await this.pool.connect();
    if (this.closed) {                       // closed while this was connecting
      listener.release();
      return;
    }
    listener.on("notification", (message) => {
      for (const wake of this.waiters.get(message.payload ?? "") ?? []) wake();
    });
    listener.on("error", (error) => {
      this.log({ event: "database", error: error.message, listening: false });
      listener.release(error);
      if (this.listener === listener) this.listener = undefined;
      void this.relisten();
    });
    await listener.query(`LISTEN ${CHANNEL}`);
    if (this.closed) {                       // closed while LISTEN was on its way
      listener.release();
      return;
    }
    this.listener = listener;
  }

  private async relisten(): Promise<void> {
    let wait = this.relistenAfterMs;
    while (!this.closed && !this.listener) {
      await new Promise((r) => setTimeout(r, wait));
      wait = 1000;
      try {
        await this.listen();
      } catch {
        continue;
      }
      for (const set of this.waiters.values()) for (const wake of set) wake();
    }
  }

  /** Pending approvals whose time is up are expired, also those a stopped process left. */
  async expireOverdue(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `UPDATE approvals SET status = 'expired', decided_at = now()
       WHERE status = 'pending' AND expires_at <= now()`);
    return rowCount ?? 0;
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

  async requestApproval(request: { tool: string; caller: string; role?: string; arguments: unknown },
    timeoutMs: number): Promise<Approval> {
    const { rows } = await this.pool.query(
      `INSERT INTO approvals (id, tool, caller, role, arguments, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', now() + $6 * interval '1 millisecond') RETURNING *`,
      [randomUUID(), request.tool, request.caller, request.role ?? null,
        JSON.stringify(request.arguments ?? {}), timeoutMs]);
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
    // One statement: the update and the notification commit together, and a lost
    // connection is the pool's to clean up, not a transaction left open here. An
    // approver may not decide what has run out of time; expiring and cancelling may.
    const { rows } = await this.pool.query(
      `WITH decided AS (
         UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), note = $4
         WHERE id = $1 AND status = 'pending'
           AND (expires_at > now() OR $2 IN ('expired', 'cancelled'))
         RETURNING *)
       SELECT decided.*, pg_notify($5, decided.id::text) AS notified FROM decided`,
      [id, status, by, note ?? null, CHANNEL]);
    if (!rows.length) return undefined;
    const { notified: _, ...approval } = rows[0];
    return approval as Approval;
  }

  /**
   * Wait until the approval is decided, the time runs out (it then expires) or the
   * signal aborts (it is then cancelled). Returns the approval as finally decided:
   * if a decision lands at the same moment as the timeout, the decision stands.
   */
  async waitForDecision(id: string, timeoutMs: number, signal?: AbortSignal): Promise<Approval> {
    const deadline = Date.now() + timeoutMs;
    // A nudge (a notification, a reconnect, the abort) between two reads is kept as
    // `nudged`, so one that lands before the wait starts is not lost.
    let nudged = false;
    let wake = () => {};
    const nudge = () => {
      nudged = true;
      wake();
    };
    const set = this.waiters.get(id) ?? new Set();
    set.add(nudge);
    this.waiters.set(id, set);
    signal?.addEventListener("abort", nudge);
    try {
      // Listening before this read, so a decision made in between is not missed.
      let current = await this.approval(id);
      while (current?.status === "pending" && !signal?.aborted && Date.now() < deadline) {
        if (!nudged) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, deadline - Date.now());
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        nudged = false;
        current = await this.approval(id);
      }
      if (current?.status !== "pending") return current as Approval;
      const ending = signal?.aborted ? "cancelled" : "expired";
      return (await this.decide(id, ending, null)) ?? (await this.approval(id)) as Approval;
    } finally {
      signal?.removeEventListener("abort", nudge);
      set.delete(nudge);
      if (!set.size) this.waiters.delete(id);
    }
  }
}
