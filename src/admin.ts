/**
 * The admin API, on its own port: approvers see pending approvals and decide them;
 * approvers and auditors read the audit log. Keys come from AGENTGUARD_ADMIN_KEYS
 * (`secret:name:role`, role `approver` or `auditor`); the name is who decided.
 * Bound to localhost, with the same Host and Origin checks as the MCP endpoint.
 *
 *   GET  /admin/approvals?status=pending
 *   POST /admin/approvals/<id>/approve   {"note": "..."} optional
 *   POST /admin/approvals/<id>/deny      {"note": "..."} optional
 *   GET  /admin/audit?limit=100
 */
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Keys } from "./keys.js";
import type { Status, Store } from "./store.js";

const ROLES = new Set(["approver", "auditor"]);
const STATUSES = new Set(["pending", "approved", "denied", "expired", "cancelled"]);
const MAX_BODY_BYTES = 10_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AdminServer {
  server: HttpServer;
  port: number;
  close(): Promise<void>;
}

export async function serveAdmin(store: Store, keys: Keys, port: number): Promise<AdminServer> {
  let hosts = new Set<string>();
  const http = createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host ?? "")) return send(res, 403, { error: "unexpected Host header" });
      // Browsers send an Origin; nothing here is meant to be called from a page.
      if (req.headers.origin !== undefined) return send(res, 403, { error: "origin not allowed" });
      const found = keys.find(req.headers.authorization);
      if (!found || !ROLES.has(found.caller.role ?? "")) {
        return send(res, 401, { error: "missing or unknown admin key" }, { "www-authenticate": "Bearer" });
      }
      const who = found.caller;
      const url = new URL(req.url ?? "/", "http://x");
      if (req.method === "GET" && url.pathname === "/admin/approvals") {
        const status = url.searchParams.get("status");
        if (status !== null && !STATUSES.has(status)) return send(res, 400, { error: "unknown status" });
        return send(res, 200, { approvals: await store.approvals((status ?? undefined) as Status | undefined) });
      }
      if (req.method === "GET" && url.pathname === "/admin/audit") {
        const limit = Number(url.searchParams.get("limit") ?? 100);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
          return send(res, 400, { error: "limit must be 1 to 1000" });
        }
        return send(res, 200, { audit: await store.audit(limit) });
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

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, "127.0.0.1", () => {
      http.off("error", reject);
      resolve();
    });
  });
  const bound = (http.address() as AddressInfo).port;
  hosts = new Set([`127.0.0.1:${bound}`, `localhost:${bound}`]);
  return {
    server: http,
    port: bound,
    close: () => new Promise<void>((resolve) => {
      http.close(() => resolve());
      http.closeAllConnections();
    }),
  };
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
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}
