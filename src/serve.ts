/**
 * Serving the gateway over Streamable HTTP: one gateway session per client,
 * created on its initialize request. With API keys, every request must carry one,
 * and a session belongs to the key that opened it. Bound to localhost by default.
 *
 * Loopback alone does not keep browsers out: a page can rebind its own hostname to
 * 127.0.0.1 and call the server with that hostname in Host, or call it directly
 * with its own Origin. Requests are accepted only with this server's own Host, and,
 * when they carry an Origin (browsers always do), an allowed one.
 */
import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Keys } from "./keys.js";
import type { Caller } from "./policy.js";

const MAX_BODY_BYTES = 1_000_000;
/** How long a stopping server waits for connections to end before cutting them. */
const CLOSE_GRACE_MS = 2_000;

export interface HttpOptions {
  host?: string;
  /** Origins allowed besides this server's own (http://127.0.0.1:<port>, http://localhost:<port>). */
  allowedOrigins?: string[];
  /** A session unused this long is closed. */
  idleSeconds?: number;
  maxSessions?: number;
  /** Without keys every caller is anonymous, with no role. */
  keys?: Keys;
}

const ANONYMOUS: Caller = { name: "anonymous" };

export interface HttpGateway {
  server: HttpServer;
  port: number;
  /** Ends every session, then stops the server. */
  close(): Promise<void>;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  caller: Caller;
  lastSeen: number;
}

export async function serveHttp(
  makeServer: (caller: Caller) => Server,
  port: number,
  options: HttpOptions = {},
): Promise<HttpGateway> {
  const { host = "127.0.0.1", idleSeconds = 1800, maxSessions = 100 } = options;
  const sessions = new Map<string, Session>();
  let hosts = new Set<string>();
  let origins = new Set<string>();

  const http = createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host ?? "")) return reply(res, 403, "unexpected Host header");
      const origin = req.headers.origin;
      if (origin !== undefined && !origins.has(origin)) return reply(res, 403, "origin not allowed");
      if (new URL(req.url ?? "/", "http://x").pathname !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      let caller = ANONYMOUS;
      if (options.keys) {
        const found = options.keys.find(req.headers.authorization);
        if (!found) return reply(res, 401, "missing or unknown API key", { "www-authenticate": "Bearer" });
        caller = found;
      }
      const body = req.method === "POST" ? await readJson(req) : undefined;
      const id = req.headers["mcp-session-id"];
      let session = typeof id === "string" ? sessions.get(id) : undefined;
      // An unknown session ID is a session that ended or expired: 404 tells the client
      // to initialize again without it (MCP Streamable HTTP, session management).
      if (id !== undefined && !session) return reply(res, 404, "session not found");
      // Another key may not use a session: it would act with that session's role.
      if (session && (session.caller.name !== caller.name || session.caller.role !== caller.role)) {
        return reply(res, 403, "the session belongs to another API key");
      }
      if (!session) {
        if (req.method !== "POST" || !isInitializeRequest(body)) {
          return reply(res, 400, "no such session; start with an initialize request");
        }
        if (sessions.size >= maxSessions) return reply(res, 503, "too many open sessions");
        const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sessionId) => {
            sessions.set(sessionId, { transport, caller, lastSeen: Date.now() });
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        await makeServer(caller).connect(transport);
        session = { transport, caller, lastSeen: Date.now() };
      }
      session.lastSeen = Date.now();
      await session.transport.handleRequest(req, res, body);
    } catch (error) {
      if (!res.headersSent) reply(res, error instanceof BodyError ? 413 : 400, String(error));
    }
  });

  // Clients that stop without ending their session (the SDK's close() does not)
  // would otherwise be kept forever.
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - idleSeconds * 1000;
    for (const [id, session] of sessions) {
      if (session.lastSeen < cutoff) {
        sessions.delete(id);
        void session.transport.close();
      }
    }
  }, Math.min(60_000, idleSeconds * 500)).unref();

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const bound = (http.address() as AddressInfo).port;
  const names = host === "127.0.0.1" || host === "localhost" ? ["127.0.0.1", "localhost"] : [host];
  hosts = new Set(names.map((n) => `${n}:${bound}`));
  origins = new Set([...names.map((n) => `http://${n}:${bound}`), ...(options.allowedOrigins ?? [])]);

  async function close(): Promise<void> {
    clearInterval(sweeper);
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    // An open event stream holds its connection, and http.close() waits for every
    // connection: the sessions have to end first.
    await Promise.allSettled([...sessions.values()].map((s) => s.transport.close()));
    sessions.clear();
    http.closeIdleConnections();
    const cut = setTimeout(() => http.closeAllConnections(), CLOSE_GRACE_MS).unref();
    await closed;
    clearTimeout(cut);
  }

  return { server: http, port: bound, close };
}

class BodyError extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyError("request body too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function reply(res: ServerResponse, status: number, message: string,
  headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }),
  );
}
