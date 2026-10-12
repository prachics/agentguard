/**
 * API keys for HTTP callers, from AGENTGUARD_KEYS: comma-separated `secret:name:role`
 * entries. The name identifies the caller in the audit log and in rate limits; the
 * role decides which tools it may use. Secrets are kept and compared only as
 * SHA-256 digests, in constant time.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Caller } from "./policy.js";

const MIN_SECRET = 16;

interface Entry {
  digest: Buffer;
  caller: Caller;
  id: string;
}

/** The caller a key names, and which key it was: two keys may share a name and role
 * (during a rotation, say), but a session belongs to one key. */
export interface Found {
  caller: Caller;
  key: string;
}

export class Keys {
  private constructor(private readonly entries: Entry[]) {}

  static parse(spec: string): Keys {
    const entries: Entry[] = [];
    const parts = spec.split(",").map((e) => e.trim()).filter(Boolean);
    parts.forEach((entry, i) => {
      const fields = entry.split(":");
      // An entry holds a secret, so a bad one is named by its position only.
      if (fields.length !== 3 || fields.some((f) => !f)) {
        throw new Error(`AGENTGUARD_KEYS entry ${i + 1} must be secret:name:role`);
      }
      const [secret, name, role] = fields as [string, string, string];
      if (secret.length < MIN_SECRET) {
        throw new Error(`AGENTGUARD_KEYS entry ${i + 1}: the secret needs ${MIN_SECRET} characters or more`);
      }
      const digest = sha256(secret);
      if (entries.some((e) => timingSafeEqual(e.digest, digest))) {
        throw new Error(`AGENTGUARD_KEYS entry ${i + 1} repeats an earlier secret`);
      }
      entries.push({ digest, caller: { name, role }, id: `key ${i + 1}` });
    });
    if (!entries.length) throw new Error("AGENTGUARD_KEYS has no entries");
    return new Keys(entries);
  }

  /** The key an `Authorization: Bearer <secret>` header presents, if any. */
  find(authorization: string | undefined): Found | undefined {
    const match = /^Bearer (\S+)$/i.exec(authorization ?? "");
    if (!match) return undefined;
    const digest = sha256(match[1]!);
    let found: Found | undefined;
    // Every entry is compared, with no early return on a match, so the time taken
    // does not depend on which key matched or whether one did.
    for (const entry of this.entries) {
      if (timingSafeEqual(entry.digest, digest)) found = { caller: entry.caller, key: entry.id };
    }
    return found;
  }
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}
