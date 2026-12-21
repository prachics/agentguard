/**
 * The admin API (routes in the README) and the console that uses it, on their own
 * port and bound to localhost: approvers decide approvals, approvers and auditors
 * read them, the audit log and the policy.
 *
 * Every API request carries an admin key in `Authorization: Bearer`, never a
 * cookie, so another site's page cannot make one on an approver's behalf. Requests
 * are accepted only with this server's own Host (a page rebinding its hostname to
 * 127.0.0.1 is refused) and, when they carry an Origin, its own: the console is
 * served from here, and no other page may call the API.
 */
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Rule } from "./config.js";
import type { Keys } from "./keys.js";
import { dryRun, lint } from "./check.js";
import type { SecretGuard } from "./gateway.js";
import { status as pinStatus } from "./pins.js";
import type { Policy } from "./policy.js";
import type { AuditFilter, Status, Store } from "./store.js";

const ROLES = new Set(["approver", "auditor"]);
const STATUSES = new Set(["pending", "approved", "denied", "expired", "cancelled"]);
const MAX_BODY_BYTES = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A comment line on an open event stream this often, so proxies and browsers keep it. */
const HEARTBEAT_MS = 15_000;

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

/** The console's pages may load only what this server serves, and no page may frame them. */
const PAGE_HEADERS = {
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

export interface AdminServer {
  server: HttpServer;
  port: number;
  close(): Promise<void>;
}

/** What the console shows besides the database: the policy and the upstreams' tools. */
export interface AdminContext {
  rules?: Record<string, Rule>;
  /** Every tool the upstreams offer now, under its exposed name. */
  catalog?: () => Promise<Tool[]>;
  /** The built console (web/dist); without it only the API is served. */
  consoleDir?: string;
  /** How long a held call waits, for the console's countdown. */
  approvalTimeoutSeconds?: number;
  /** Whether tool pinning is on (its pins are kept in the store). */
  pinning?: boolean;
  newTools?: "trust" | "hold";
  /** For dry runs: the gateway's own policy and secret guard. */
  policy?: Policy;
  secrets?: SecretGuard;
}

export async function serveAdmin(store: Store, keys: Keys, port: number,
  context: AdminContext = {}): Promise<AdminServer> {
  let hosts = new Set<string>();
  let origins = new Set<string>();
  const streams = new Set<ServerResponse>();
  const http = createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host ?? "")) return send(res, 403, { error: "unexpected Host header" });
      if (req.headers.origin !== undefined && !origins.has(req.headers.origin)) {
        return send(res, 403, { error: "origin not allowed" });
      }
      const url = new URL(req.url ?? "/", "http://x");
      if (!url.pathname.startsWith("/admin/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method not allowed" });
        return serveConsole(res, context.consoleDir, url.pathname);
      }
      const found = keys.find(req.headers.authorization);
      if (!found || !ROLES.has(found.caller.role ?? "")) {
        return send(res, 401, { error: "missing or unknown admin key" }, { "www-authenticate": "Bearer" });
      }
      const who = found.caller;
      if (req.method === "GET" && url.pathname === "/admin/me") {
        return send(res, 200, { name: who.name, role: who.role,
          approvalTimeoutSeconds: context.approvalTimeoutSeconds ?? null });
      }
      if (req.method === "GET" && url.pathname === "/admin/approvals") {
        await store.expireOverdue();
        const status = url.searchParams.get("status");
        if (status !== null && !STATUSES.has(status)) return send(res, 400, { error: "unknown status" });
        const limit = readLimit(url);
        if (limit === undefined) return send(res, 400, { error: "limit must be 1 to 1000" });
        return send(res, 200,
          { approvals: await store.approvals((status ?? undefined) as Status | undefined, limit) });
      }
      if (req.method === "GET" && url.pathname === "/admin/audit") {
        const limit = readLimit(url);
        if (limit === undefined) return send(res, 400, { error: "limit must be 1 to 1000" });
        const filter: AuditFilter = {};
        const allow = url.searchParams.get("allow");
        if (allow !== null) {
          if (allow !== "true" && allow !== "false") return send(res, 400, { error: "allow must be true or false" });
          filter.allow = allow === "true";
        }
        const before = url.searchParams.get("before");
        if (before !== null) {
          if (!/^\d{1,18}$/.test(before)) return send(res, 400, { error: "before must be an audit row id" });
          filter.before = before;
        }
        for (const key of ["tool", "caller", "session", "layer"] as const) {
          const value = url.searchParams.get(key);
          if (value !== null) filter[key] = value.slice(0, 200);
        }
        return send(res, 200, { audit: await store.audit(limit, filter) });
      }
      if (req.method === "GET" && url.pathname === "/admin/audit/verify") {
        return send(res, 200, { chain: await store.verifyAudit() });
      }
      if (req.method === "GET" && url.pathname === "/admin/overview") {
        await store.expireOverdue();
        return send(res, 200, { overview: await store.overview() });
      }
      if (req.method === "GET" && url.pathname === "/admin/policy") {
        return send(res, 200, await policyView(context));
      }
      if (req.method === "GET" && url.pathname === "/admin/pins") {
        if (!context.pinning) return send(res, 200, { enabled: false, pins: [] });
        const pins = await store.pins();
        return send(res, 200, { enabled: true, pins: pins.map((p) => ({ ...p, status: pinStatus(p) })) });
      }
      if (req.method === "POST" && url.pathname === "/admin/pins/accept") {
        if (who.role !== "approver") return send(res, 403, { error: "only an approver may accept a tool" });
        if (!context.pinning) return send(res, 404, { error: "tool pinning is off" });
        const body = await readJson(req);
        if (typeof body?.tool !== "string" || typeof body?.hash !== "string") {
          return send(res, 400, { error: "send the tool and the hash of the definition you reviewed" });
        }
        const accepted = await store.accept(body.tool, body.hash, who.name);
        if (!accepted) {
          return send(res, 409, { error: "that definition is not the one waiting for review; reload and look again" });
        }
        await store.recordAudit({ tool: body.tool, caller: who.name, role: who.role, allow: true, layer: "pin",
          reason: `${who.name} accepted the definition ${body.hash.slice(0, 12)}`, at: new Date().toISOString() });
        return send(res, 200, { pin: { ...accepted, status: pinStatus(accepted) } });
      }
      if (req.method === "POST" && url.pathname === "/admin/check") {
        if (!context.policy) return send(res, 404, { error: "dry runs need the gateway's policy" });
        const body = await readJson(req);
        if (typeof body?.tool !== "string") return send(res, 400, { error: "send the tool to check" });
        const role = typeof body.role === "string" && body.role ? body.role : undefined;
        const pin = context.pinning ? (await store.pins()).find((p) => p.tool === body.tool) : undefined;
        return send(res, 200, { result: dryRun(context.policy, {
          tool: body.tool,
          caller: { name: "dry run", ...(role ? { role } : {}) },
          arguments: body.arguments ?? {},
          tainted: body.tainted === true,
        }, { ...(context.secrets ? { secrets: context.secrets } : {}), ...(pin ? { pin } : {}),
          ...(context.newTools ? { newTools: context.newTools } : {}) }) });
      }
      if (req.method === "GET" && url.pathname === "/admin/lint") {
        let offered: Tool[] | undefined;
        try {
          offered = await context.catalog?.();
        } catch {
          offered = undefined;
        }
        return send(res, 200, { findings: lint(context.rules ?? {}, offered,
          context.pinning ? await store.pins() : []) });
      }
      if (req.method === "GET" && url.pathname === "/admin/events") {
        return openStream(req, res);
      }
      const decision = /^\/admin\/approvals\/([^/]+)\/(approve|deny)$/.exec(url.pathname);
      if (req.method === "POST" && decision) {
        if (who.role !== "approver") return send(res, 403, { error: "only an approver may decide" });
        const [, id, verb] = decision as unknown as [string, string, "approve" | "deny"];
        if (!UUID.test(id)) return send(res, 404, { error: "no such approval" });
        const body = await readJson(req);
        const note = typeof body?.note === "string" ? body.note.slice(0, 500) : undefined;
        const decided = await store.decide(id, verb === "approve" ? "approved" : "denied", who.name, note);
        if (decided) return send(res, 200, { approval: decided });
        const existing = await store.approval(id);
        return existing
          ? send(res, 409, { error: `already ${existing.status}`, approval: existing })
          : send(res, 404, { error: "no such approval" });
      }
      return send(res, 404, { error: "not found" });
    } catch (error) {
      if (!res.headersSent) send(res, 400, { error: String(error instanceof Error ? error.message : error) });
    }
  });

  /** Server-sent events: `approval` or `audit` when one changes; the console reads it again. */
  function openStream(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store",
      connection: "keep-alive" });
    res.write("retry: 2000\n\n");
    streams.add(res);
    const unwatch = store.watch((change) => res.write(`event: ${change}\ndata: {}\n\n`));
    const beat = setInterval(() => res.write(": still here\n\n"), HEARTBEAT_MS);
    const end = () => {
      clearInterval(beat);
      unwatch();
      streams.delete(res);
    };
    req.on("close", end);
    res.on("close", end);
  }

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", () => {
      http.off("error", reject);
      resolve();
    });
  });
  const bound = (http.address() as AddressInfo).port;
  hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`]);
  origins = new Set([`http://127.0.0.1:${bound}`, `http://localhost:${bound}`]);
  return {
    server: http,
    port: bound,
    close: () => new Promise<void>((resolve) => {
      for (const stream of streams) stream.end();
      http.close(() => resolve());
      http.closeAllConnections();
    }),
  };
}

/** Each rule, with whether an upstream offers its tool now and that tool's description,
 * and the tools upstreams offer that no rule names (denied by default). */
async function policyView(context: AdminContext) {
  const rules = context.rules ?? {};
  let offered: Tool[] | undefined;
  let error: string | undefined;
  try {
    offered = await context.catalog?.();
  } catch (e) {
    error = `could not list the upstreams' tools: ${e instanceof Error ? e.message : String(e)}`;
  }
  const byName = new Map((offered ?? []).map((t) => [t.name, t]));
  const tools = Object.entries(rules).map(([name, rule]) => ({
    name,
    rule,
    offered: offered ? byName.has(name) : null,
    description: byName.get(name)?.description ?? null,
  }));
  const unruled = (offered ?? []).filter((t) => !(t.name in rules))
    .map((t) => ({ name: t.name, description: t.description ?? null }));
  return { tools, unruled, ...(error ? { error } : {}) };
}

function readLimit(url: URL): number | undefined {
  const limit = Number(url.searchParams.get("limit") ?? 100);
  return Number.isInteger(limit) && limit >= 1 && limit <= 1000 ? limit : undefined;
}

/** A file of the built console, or its index.html for any path that is not one (the
 * console routes in the browser). Paths are kept inside the console's folder. */
async function serveConsole(res: ServerResponse, dir: string | undefined, path: string): Promise<void> {
  if (!dir) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...PAGE_HEADERS })
      .end("The console is not built: run npm run build:web.\n");
    return;
  }
  const root = normalize(dir + sep);
  let file = normalize(join(root, decodeURIComponent(path)));
  if (!file.startsWith(root)) {
    res.writeHead(404).end();
    return;
  }
  const isFile = await stat(file).then((s) => s.isFile(), () => false);
  if (!isFile) {
    // A missing asset is a 404; anything else is a page of the console.
    if (path.startsWith("/assets/")) {
      res.writeHead(404).end();
      return;
    }
    file = join(root, "index.html");
  }
  const body = await readFile(file);
  // Built assets carry a content hash in their names; the page itself must be fresh.
  const cache = file.startsWith(join(root, "assets") + sep) ? "public, max-age=31536000, immutable" : "no-cache";
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": cache, ...PAGE_HEADERS }).end(body);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return undefined;
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("expected a JSON object");
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
    .end(JSON.stringify(body));
}
