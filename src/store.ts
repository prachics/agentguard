/**
 * Postgres: the approvals that write calls wait on, and the audit log.
 *
 * The audit log is append-only: triggers refuse UPDATE, DELETE and TRUNCATE, which
 * binds the gateway's connections; the tables' owner can drop them, which a
 * separate, insert-only role for the gateway would prevent. An approval is pending until it is
 * decided exactly once (approved or denied by a named approver, or expired, or
 * cancelled by the agent); the decision is made with a conditional UPDATE, so two
 * decisions cannot both land, and announced with NOTIFY to the call waiting on it.
 */
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import type { AuditEvent } from "./gateway.js";
import type { Pin, PinStore } from "./pins.js";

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

-- Added after the first release: a database from then gains them, empty for old rows.
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS session TEXT;
ALTER TABLE audit ADD COLUMN IF NOT EXISTS session   TEXT;
ALTER TABLE audit ADD COLUMN IF NOT EXISTS layer     TEXT;
ALTER TABLE audit ADD COLUMN IF NOT EXISTS arguments JSONB;
ALTER TABLE audit ADD COLUMN IF NOT EXISTS hash      TEXT;
CREATE INDEX IF NOT EXISTS audit_session ON audit (session) WHERE session IS NOT NULL;

CREATE TABLE IF NOT EXISTS tool_pins (
  tool               TEXT        PRIMARY KEY,
  hash               TEXT        NOT NULL,
  definition         JSONB       NOT NULL,
  first_seen         TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_by        TEXT,
  accepted_at        TIMESTAMPTZ,
  pending_hash       TEXT,
  pending_definition JSONB,
  changed_at         TIMESTAMPTZ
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
/** Announces new approvals and audit rows, for the console's live view. */
const EVENTS = "agentguard_events";

/** What changed, as the console is told: it reads the rows again itself. */
export type Change = "approval" | "audit" | "pin";

export type Status = "pending" | "approved" | "denied" | "expired" | "cancelled";

export interface Approval {
  id: string;
  tool: string;
  caller: string;
  role: string | null;
  arguments: unknown;
  status: Status;
  requested_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  note: string | null;
  /** Why the call was held beyond its rule, such as a flow rule; shown to the approver. */
  reason: string | null;
  /** The agent session it came from, to show the approver what that session did before. */
  session: string | null;
}

export interface AuditRow extends AuditEvent {
  id: string;
  /** This row's link in the chain (see chainHash), absent on rows from before it. */
  hash?: string;
}

/** What verifyAudit found: the chain is intact up to `checked` rows, or broken at a row. */
export interface ChainReport {
  rows: number;
  /** Rows written before the chain existed, which carry no hash. */
  unchained: number;
  ok: boolean;
  /** The first row whose hash does not match what came before it. */
  brokenAt?: string;
  /** The newest row's hash: kept somewhere else, it also shows rows removed from the end. */
  head?: string;
}

/**
 * The hash that links an audit row to the one before it: SHA-256 of the previous
 * row's hash and the row's content as canonical JSON (keys sorted). Changing,
 * removing or reordering any earlier row changes every hash after it.
 */
export function chainHash(previous: string | null, row: AuditEvent): string {
  const content = canonical({ at: new Date(row.at).toISOString(), tool: row.tool, caller: row.caller,
    role: row.role ?? null, allow: row.allow, reason: row.reason, approval: row.approval ?? null,
    session: row.session ?? null, layer: row.layer ?? null, arguments: row.arguments ?? null });
  return createHash("sha256").update(`${previous ?? ""}\n${content}`).digest("hex");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) =>
      `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A caller already has as many calls waiting for approval as it may. */
export class TooManyPending extends Error {
  constructor(readonly pending: number) {
    super(`${pending} calls already wait for approval`);
  }
}

/** Chained audit writes take this lock, so each reads the hash of the row before it. */
const AUDIT_LOCK = 4_242_001;

/** Which audit rows to read: newest first, older than `before` (an id) if given. */
export interface AuditFilter {
  allow?: boolean;
  tool?: string;
  caller?: string;
  session?: string;
  layer?: string;
  before?: string;
}

/** The last 24 hours at a glance, for the console. */
export interface Overview {
  allowed: number;
  refused: number;
  pending: number;
  /** Decisions per hour, oldest first, 24 entries ending with the current hour. */
  hours: Array<{ hour: string; allowed: number; refused: number }>;
  topRefused: Array<{ tool: string; count: number }>;
  /** Refusals by the check that made them. */
  byLayer: Array<{ layer: string; count: number }>;
  callers: Array<{ caller: string; allowed: number; refused: number }>;
}

export class Store implements PinStore {
  private listener: pg.PoolClient | undefined;
  private releaseListener: ((error?: Error) => void) | undefined;
  private reconnecting = false;
  private closed = false;
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly watchers = new Set<(change: Change) => void>();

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
    this.releaseListener?.();
    this.listener = this.releaseListener = undefined;
    await this.pool.end();
  }

  /**
   * One connection is kept for LISTEN. If it is lost, one reconnect loop replaces
   * it, and every waiting call is woken to read its approval again, since a
   * decision may have been announced while nobody listened. Each connection taken
   * for listening is released exactly once, whatever fails.
   */
  private async listen(): Promise<void> {
    const client = await this.pool.connect();
    let released = false;
    const release = (error?: Error) => {
      if (!released) {
        released = true;
        client.release(error);
      }
    };
    client.on("notification", (message) => {
      if (message.channel === EVENTS) {
        const change = message.payload as Change;
        for (const watch of this.watchers) watch(change);
        return;
      }
      for (const wake of this.waiters.get(message.payload ?? "") ?? []) wake();
      for (const watch of this.watchers) watch("approval");
    });
    client.on("error", (error) => {
      this.log({ event: "database", error: error.message, listening: false });
      release(error);
      if (this.listener === client) {
        this.listener = this.releaseListener = undefined;
        void this.relisten();
      }
    });
    try {
      await client.query(`LISTEN ${CHANNEL}; LISTEN ${EVENTS}`);
    } catch (error) {
      release(error as Error);
      throw error;
    }
    if (this.closed || released) {           // closed, or lost, while LISTEN was on its way
      release();
      if (!this.closed) throw new Error("the listening connection was lost");
      return;
    }
    this.listener = client;
    this.releaseListener = release;
  }

  private async relisten(): Promise<void> {
    if (this.reconnecting) return;          // one loop at a time
    this.reconnecting = true;
    try {
      let wait = this.relistenAfterMs;
      while (!this.closed && !this.listener) {
        await new Promise((r) => setTimeout(r, wait));
        wait = 1000;
        if (this.closed || this.listener) break;
        try {
          await this.listen();
        } catch {
          continue;
        }
        for (const set of this.waiters.values()) for (const wake of set) wake();
        // Changes announced while nobody listened: the console reads everything again.
        for (const watch of this.watchers) watch("approval");
        for (const watch of this.watchers) watch("audit");
      }
    } finally {
      this.reconnecting = false;
    }
  }

  /** Pending approvals whose time is up are expired, also those a stopped process left. */
  async expireOverdue(): Promise<number> {
    const { rowCount } = await this.pool.query(
      `UPDATE approvals SET status = 'expired', decided_at = now()
       WHERE status = 'pending' AND expires_at <= now()`);
    if (rowCount) await this.pool.query("SELECT pg_notify($1, 'approval')", [EVENTS]);
    return rowCount ?? 0;
  }

  /** Called with each change announced, in this process or another, until unsubscribed. */
  watch(fn: (change: Change) => void): () => void {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  /** Appends a row to the chain and announces it, in one transaction. */
  async recordAudit(event: AuditEvent): Promise<void> {
    // Stored and hashed in the form it is read back in: JSON values as JSON parses them.
    const at = new Date(event.at).toISOString();
    const args = event.arguments === undefined ? null : JSON.parse(JSON.stringify(event.arguments));
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [AUDIT_LOCK]);
      const { rows: [last] } = await client.query(
        "SELECT hash FROM audit WHERE hash IS NOT NULL ORDER BY id DESC LIMIT 1");
      const hash = chainHash(last?.hash ?? null, { ...event, at, arguments: args ?? undefined });
      await client.query(
        `INSERT INTO audit (at, tool, caller, role, allow, reason, approval_id, session, layer, arguments, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [at, event.tool, event.caller, event.role ?? null, event.allow, event.reason, event.approval ?? null,
          event.session ?? null, event.layer ?? null, args === null ? null : JSON.stringify(args), hash]);
      await client.query("SELECT pg_notify($1, 'audit')", [EVENTS]);
      await client.query("COMMIT");
    } catch (error) {
      failure = error as Error;
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release(failure);
    }
  }

  /** Recomputes the chain from the first hashed row, a page at a time. */
  async verifyAudit(): Promise<ChainReport> {
    const { rows: [counts] } = await this.pool.query(
      "SELECT count(*)::int AS rows, count(*) FILTER (WHERE hash IS NULL)::int AS unchained FROM audit");
    let previous: string | null = null;
    let after = "0";
    for (;;) {
      const { rows } = await this.pool.query(
        `SELECT id::text, at, tool, caller, role, allow, reason, approval_id AS approval, session, layer,
                arguments, hash
         FROM audit WHERE hash IS NOT NULL AND id > $1 ORDER BY audit.id LIMIT 1000`, [after]);
      if (!rows.length) break;
      for (const r of rows) {
        const expected = chainHash(previous, { ...r, at: (r.at as Date).toISOString(),
          role: r.role ?? undefined, approval: r.approval ?? undefined, session: r.session ?? undefined,
          layer: r.layer ?? undefined, arguments: r.arguments ?? undefined });
        if (expected !== r.hash) return { ...counts, ok: false, brokenAt: r.id, ...(previous ? { head: previous } : {}) };
        previous = r.hash;
        after = r.id;
      }
    }
    return { ...counts, ok: true, ...(previous ? { head: previous } : {}) };
  }

  async audit(limit = 100, filter: AuditFilter = {}): Promise<AuditRow[]> {
    const { rows } = await this.pool.query(
      `SELECT id::text, at, tool, caller, role, allow, reason, approval_id AS approval, session, layer,
              arguments, hash
       FROM audit
       WHERE ($2::boolean IS NULL OR allow = $2)
         AND ($3::text IS NULL OR tool = $3)
         AND ($4::text IS NULL OR caller = $4)
         AND ($5::bigint IS NULL OR id < $5)
         AND ($6::text IS NULL OR session = $6)
         AND ($7::text IS NULL OR layer = $7)
       ORDER BY audit.id DESC LIMIT $1`,
      [limit, filter.allow ?? null, filter.tool ?? null, filter.caller ?? null, filter.before ?? null,
        filter.session ?? null, filter.layer ?? null]);
    // Absent, not null, for what a row does not have: the shape of an AuditEvent.
    return rows.map((r) => Object.fromEntries(Object.entries({ ...r, at: (r.at as Date).toISOString() })
      .filter(([, v]) => v !== null)) as unknown as AuditRow);
  }

  /**
   * Opens a pending approval, unless the caller already has `maxPending` waiting:
   * then it throws TooManyPending. The count and the insert happen under a lock per caller, so
   * concurrent calls cannot pass the cap together.
   */
  async requestApproval(request: { tool: string; caller: string; role?: string; arguments: unknown;
    reason?: string; session?: string },
    timeoutMs: number, maxPending = Infinity): Promise<Approval> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`approvals:${request.caller}`]);
      const { rows: [{ n }] } = await client.query(
        "SELECT count(*)::int AS n FROM approvals WHERE caller = $1 AND status = 'pending' AND expires_at > now()",
        [request.caller]);
      if (n >= maxPending) {
        await client.query("ROLLBACK");
        throw new TooManyPending(n);
      }
      const { rows } = await client.query(
        `INSERT INTO approvals (id, tool, caller, role, arguments, status, expires_at, reason, session)
         VALUES ($1, $2, $3, $4, $5, 'pending', now() + $6 * interval '1 millisecond', $7, $8) RETURNING *`,
        [randomUUID(), request.tool, request.caller, request.role ?? null,
          JSON.stringify(request.arguments ?? {}), timeoutMs, request.reason ?? null, request.session ?? null]);
      await client.query("SELECT pg_notify($1, 'approval')", [EVENTS]);
      await client.query("COMMIT");
      return rows[0];
    } catch (error) {
      failure = error as Error;
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release(failure);
    }
  }

  /** Tool pins (src/pins.ts). A definition differing from the pinned one is kept as
   * pending, and announced the first time it is seen. */
  async see(tool: string, hash: string, definition: unknown): Promise<Pin> {
    const json = JSON.stringify(definition);
    await this.pool.query(
      "INSERT INTO tool_pins (tool, hash, definition) VALUES ($1, $2, $3) ON CONFLICT (tool) DO NOTHING",
      [tool, hash, json]);
    const { rows: [changed] } = await this.pool.query(
      `UPDATE tool_pins SET pending_hash = $2, pending_definition = $3, changed_at = now()
       WHERE tool = $1 AND hash <> $2 AND pending_hash IS DISTINCT FROM $2 RETURNING tool`, [tool, hash, json]);
    if (changed) {
      await this.pool.query("SELECT pg_notify($1, 'pin')", [EVENTS]);
    } else {
      // The definition is back to the pinned one: nothing waits any more.
      await this.pool.query(
        `UPDATE tool_pins SET pending_hash = NULL, pending_definition = NULL, changed_at = NULL
         WHERE tool = $1 AND hash = $2 AND pending_hash IS NOT NULL`, [tool, hash]);
    }
    const { rows: [pin] } = await this.pool.query("SELECT * FROM tool_pins WHERE tool = $1", [tool]);
    return pinRow(pin);
  }

  async accept(tool: string, hash: string, by: string): Promise<Pin | undefined> {
    const { rows: [pin] } = await this.pool.query(
      `UPDATE tool_pins SET
         hash = $2, definition = COALESCE(CASE WHEN pending_hash = $2 THEN pending_definition END, definition),
         pending_hash = NULL, pending_definition = NULL, changed_at = NULL,
         accepted_by = $3, accepted_at = now()
       WHERE tool = $1 AND (pending_hash = $2 OR (pending_hash IS NULL AND hash = $2)) RETURNING *`,
      [tool, hash, by]);
    if (pin) await this.pool.query("SELECT pg_notify($1, 'pin')", [EVENTS]);
    return pin ? pinRow(pin) : undefined;
  }

  async pins(): Promise<Pin[]> {
    const { rows } = await this.pool.query("SELECT * FROM tool_pins ORDER BY tool");
    return rows.map(pinRow);
  }

  async overview(): Promise<Overview> {
    const since = "now() - interval '24 hours'";
    const [totals, hours, top, callers, pending, layers] = await Promise.all([
      this.pool.query(`SELECT count(*) FILTER (WHERE allow)::int AS allowed,
                              count(*) FILTER (WHERE NOT allow)::int AS refused
                       FROM audit WHERE at > ${since}`),
      this.pool.query(`SELECT to_char(h, 'YYYY-MM-DD"T"HH24:00:00"Z"') AS hour,
                              count(a.id) FILTER (WHERE a.allow)::int AS allowed,
                              count(a.id) FILTER (WHERE NOT a.allow)::int AS refused
                       FROM generate_series(date_trunc('hour', now() AT TIME ZONE 'UTC') - interval '23 hours',
                                            date_trunc('hour', now() AT TIME ZONE 'UTC'), interval '1 hour') h
                       LEFT JOIN audit a ON date_trunc('hour', a.at AT TIME ZONE 'UTC') = h
                       GROUP BY h ORDER BY h`),
      this.pool.query(`SELECT tool, count(*)::int AS count FROM audit
                       WHERE NOT allow AND at > ${since} GROUP BY tool ORDER BY count DESC, tool LIMIT 5`),
      this.pool.query(`SELECT caller, count(*) FILTER (WHERE allow)::int AS allowed,
                              count(*) FILTER (WHERE NOT allow)::int AS refused
                       FROM audit WHERE at > ${since} GROUP BY caller ORDER BY count(*) DESC, caller LIMIT 10`),
      this.pool.query("SELECT count(*)::int AS n FROM approvals WHERE status = 'pending' AND expires_at > now()"),
      this.pool.query(`SELECT COALESCE(layer, 'unknown') AS layer, count(*)::int AS count FROM audit
                       WHERE NOT allow AND at > ${since} GROUP BY 1 ORDER BY count DESC, layer`),
    ]);
    return { ...totals.rows[0], pending: pending.rows[0].n, hours: hours.rows, topRefused: top.rows,
      callers: callers.rows, byLayer: layers.rows };
  }

  async approval(id: string): Promise<Approval | undefined> {
    const { rows } = await this.pool.query("SELECT * FROM approvals WHERE id = $1", [id]);
    return rows[0];
  }

  /** The newest `limit` approvals (with this status), oldest first. */
  async approvals(status?: Status, limit = 100): Promise<Approval[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM (SELECT * FROM approvals WHERE $1::text IS NULL OR status = $1
                      ORDER BY requested_at DESC LIMIT $2) newest ORDER BY requested_at`,
      [status ?? null, limit]);
    return rows;
  }

  /**
   * Decide a pending approval. Returns it decided, or undefined if it was not
   * pending (already decided, or no such approval): a decision is made once.
   */
  async decide(id: string, status: Exclude<Status, "pending">, by: string | null,
    note?: string): Promise<Approval | undefined> {
    const client = await this.pool.connect();
    let failure: Error | undefined;
    try {
      await client.query("BEGIN");
      // The row is locked first and the deadline read after, with the clock as it
      // is then: a decision kept waiting by a lock is judged by when it got the row.
      // An approver may not decide what has run out of time; expiring and
      // cancelling may.
      // Two statements: within one, the clock is read before the lock is granted.
      await client.query("SELECT 1 FROM approvals WHERE id = $1 FOR UPDATE", [id]);
      const { rows: [row] } = await client.query(
        "SELECT status, expires_at > clock_timestamp() AS open FROM approvals WHERE id = $1", [id]);
      if (!row || row.status !== "pending" || (!row.open && status !== "expired" && status !== "cancelled")) {
        await client.query("ROLLBACK");
        return undefined;
      }
      const { rows } = await client.query(
        `UPDATE approvals SET status = $2, decided_by = $3, decided_at = clock_timestamp(), note = $4
         WHERE id = $1 RETURNING *`, [id, status, by, note ?? null]);
      await client.query("SELECT pg_notify($1, $2)", [CHANNEL, id]);
      await client.query("COMMIT");          // the notification goes out with the commit
      return rows[0];
    } catch (error) {
      failure = error as Error;
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release(failure);               // a connection that failed is not reused
    }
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

function pinRow(row: Record<string, unknown>): Pin {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
  return { ...(row as unknown as Pin), first_seen: iso(row.first_seen)!, accepted_at: iso(row.accepted_at),
    changed_at: iso(row.changed_at) };
}
