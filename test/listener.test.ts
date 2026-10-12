/** The store's listening connection, against a pool whose connections the test
 * controls: when LISTEN fails, when a connection is lost while LISTEN is under
 * way, and when the store closes while a connection is being opened. */
import { EventEmitter } from "node:events";
import type pg from "pg";
import { describe, expect, it } from "vitest";
import { Store } from "../src/store.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class FakeClient extends EventEmitter {
  released: Array<Error | undefined> = [];
  listen = deferred();

  query(sql: string): Promise<unknown> {
    return sql.startsWith("LISTEN") ? this.listen.promise : Promise.resolve({ rows: [] });
  }

  release(error?: Error): void {
    this.released.push(error);
  }
}

class FakePool extends EventEmitter {
  clients: FakeClient[] = [];
  pending: Array<(client: FakeClient) => void> = [];
  ended = false;

  query(): Promise<unknown> {
    return Promise.resolve({ rows: [], rowCount: 0 });
  }

  /** A connection the test hands over with give(). */
  connect(): Promise<FakeClient> {
    return new Promise((resolve) => this.pending.push(resolve));
  }

  give(): FakeClient {
    const client = new FakeClient();
    this.clients.push(client);
    this.pending.shift()!(client);
    return client;
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));

async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await tick();
  expect(check()).toBe(true);
}

async function opened(pool: FakePool) {
  const store = new Store(pool as unknown as pg.Pool, undefined, () => {}, 0);
  const opening = store.open();
  await until(() => pool.pending.length === 1);
  const first = pool.give();
  first.listen.resolve();
  await opening;
  return { store, first };
}

describe("the listening connection", () => {
  it("releases a connection whose LISTEN fails, once, and listens on the next", async () => {
    const pool = new FakePool();
    const { first } = await opened(pool);
    first.emit("error", new Error("terminated"));          // the listener is lost
    await until(() => pool.pending.length === 1);
    const refused = pool.give();
    refused.listen.reject(new Error("LISTEN refused"));     // no error event, only the rejection
    await until(() => pool.pending.length === 1);
    const next = pool.give();
    next.listen.resolve();
    await tick();
    expect(first.released).toHaveLength(1);
    expect(refused.released).toHaveLength(1);
    expect(next.released).toHaveLength(0);
    expect(pool.pending).toHaveLength(0);                  // nothing more asked for
  });

  it("runs one reconnect loop when the replacement is lost during LISTEN", async () => {
    const pool = new FakePool();
    const { first } = await opened(pool);
    first.emit("error", new Error("terminated"));
    await until(() => pool.pending.length === 1);
    const lost = pool.give();
    await tick();                                          // LISTEN sent
    lost.emit("error", new Error("terminated again"));     // lost before LISTEN answered
    lost.listen.reject(new Error("connection lost"));
    await until(() => pool.pending.length === 1);
    expect(pool.pending).toHaveLength(1);                  // one loop, asking once
    const next = pool.give();
    next.listen.resolve();
    await tick();
    expect(lost.released).toHaveLength(1);
    expect(pool.pending).toHaveLength(0);
  });

  it("closes while a replacement is being opened, and releases it when it arrives", async () => {
    const pool = new FakePool();
    const { store, first } = await opened(pool);
    first.emit("error", new Error("terminated"));
    await until(() => pool.pending.length === 1);
    await store.close();
    expect(pool.ended).toBe(true);
    const late = pool.give();                               // the connection arrives after close
    late.listen.resolve();
    await until(() => late.released.length === 1);
    expect(pool.pending).toHaveLength(0);
  });
});
