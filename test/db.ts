/** A Store in a schema of its own on the compose Postgres (docker compose up -d). */
import pg from "pg";
import { Store } from "../src/store.js";

export const DATABASE_URL = process.env.AGENTGUARD_TEST_DATABASE_URL
  ?? "postgresql://agentguard:agentguard_dev_password@127.0.0.1:5435/agentguard";

/** Whether Postgres answers; without it the database tests are skipped, unless
 * AGENTGUARD_REQUIRE_DB is set, which makes that a failure. */
export async function databaseAvailable(): Promise<boolean> {
  const client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.end();
    return true;
  } catch (error) {
    if (process.env.AGENTGUARD_REQUIRE_DB) throw error;
    return false;
  }
}

/** A fresh schema each time, dropped by `drop`: the audit table refuses DELETE and
 * TRUNCATE, so tests do not share one. */
export async function freshStore(relistenAfterMs?: number):
  Promise<{ store: Store; schema: string; drop: () => Promise<void> }> {
  const schema = `test_${Math.random().toString(36).slice(2, 10)}`;
  const store = Store.connect(DATABASE_URL, schema, undefined, relistenAfterMs);
  await store.open();
  return {
    store,
    schema,
    drop: async () => {
      await store.close().catch(() => {});      // a test may have closed it already
      const admin = new pg.Client({ connectionString: DATABASE_URL });
      await admin.connect();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
