/**
 * The secret guard: finds credentials and card numbers in what passes through.
 * Arguments that carry one are refused; tool output has them masked before the
 * agent reads it; arguments are masked before they are stored.
 *
 * Only a detector's name and where it matched (a JSON path) are ever reported:
 * never the value, part of it, its length or a hash of it.
 *
 * This is a guard against accidents and plain-text leaks. A pattern cannot see a
 * secret that has been encoded (base64, split, spelt out), and an injected agent can
 * be told to encode one; the flow rules and argument schemas are what stop that.
 */

export interface Detector {
  name: string;
  /** Global, and linear in the input: no nested quantifiers. */
  pattern: RegExp;
  /** A second check on a match, such as a checksum; a match it rejects is not a secret. */
  confirm?: (match: string) => boolean;
}

export const DETECTORS: readonly Detector[] = [
  { name: "private_key",
    pattern: /-----BEGIN (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----(?:[\s\S]{0,10000}?-----END (?:[A-Z0-9]+ ){0,3}PRIVATE KEY-----)?/g },
  { name: "aws_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g },
  { name: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,250}/g },
  { name: "stripe_key", pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,250}\b/g },
  { name: "llm_api_key", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,250}/g },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,2000}/g },
  // 13 to 19 digits, spaces or dashes between groups, passing the Luhn check.
  { name: "card_number", pattern: /\b\d(?:[ -]?\d){12,18}\b/g, confirm: luhn },
];

/** At most this many characters are scanned in one call's arguments or one result;
 * more is refused (arguments) or withheld (results), not passed unscanned. */
export const MAX_SCANNED = 1_000_000;

export interface Finding {
  detector: string;
  /** Where in the value: "arguments.body", "content[0].text". */
  path: string;
}

export class TooLargeToScan extends Error {}

/** Every secret in the strings of `value` (keys included), without its text. */
export function findSecrets(value: unknown, root = "arguments"): Finding[] {
  const findings: Finding[] = [];
  let scanned = 0;
  walk(value, root, (text, path) => {
    scanned += text.length;
    if (scanned > MAX_SCANNED) throw new TooLargeToScan(`more than ${MAX_SCANNED} characters to scan`);
    for (const detector of DETECTORS) {
      if (matches(detector, text).length) findings.push({ detector: detector.name, path });
    }
    return text;
  });
  return findings;
}

/** A copy of `value` with every secret replaced by `[masked: <detector>]`. Keys named
 * `data` or `blob` (images, audio, binary resources) are left alone. */
export function maskSecrets<T>(value: T, root = "result"): { value: T; findings: Finding[] } {
  const findings: Finding[] = [];
  let scanned = 0;
  const masked = walk(value, root, (text, path, key) => {
    if (key === "data" || key === "blob") return text;
    scanned += text.length;
    if (scanned > MAX_SCANNED) throw new TooLargeToScan(`more than ${MAX_SCANNED} characters to scan`);
    let out = text;
    for (const detector of DETECTORS) {
      const found = matches(detector, out);
      if (!found.length) continue;
      findings.push({ detector: detector.name, path });
      // Replace from the end, so earlier offsets stay right.
      for (const m of found.reverse()) {
        out = out.slice(0, m.index) + `[masked: ${detector.name}]` + out.slice(m.index + m.text.length);
      }
    }
    return out;
  }) as T;
  return { value: masked, findings };
}

/** "arguments.body carries what looks like a card number", for refusals: names and
 * paths only. */
export function describe(findings: Finding[]): string {
  const seen = new Map<string, Set<string>>();
  for (const f of findings) seen.set(f.path, (seen.get(f.path) ?? new Set()).add(f.detector));
  return [...seen].map(([path, names]) =>
    `${path} carries what looks like ${[...names].map(label).join(" and ")}`).join("; ");
}

const LABELS: Record<string, string> = {
  private_key: "a private key",
  aws_key: "an AWS access key",
  github_token: "a GitHub token",
  slack_token: "a Slack token",
  stripe_key: "a Stripe-style API key",
  llm_api_key: "an API key",
  jwt: "a JSON Web Token",
  card_number: "a card number",
};

function label(name: string): string {
  return LABELS[name] ?? name;
}

function matches(detector: Detector, text: string): Array<{ index: number; text: string }> {
  const found: Array<{ index: number; text: string }> = [];
  detector.pattern.lastIndex = 0;
  for (const m of text.matchAll(detector.pattern)) {
    if (!detector.confirm || detector.confirm(m[0])) found.push({ index: m.index, text: m[0] });
  }
  return found;
}

export function luhn(candidate: string): boolean {
  const digits = candidate.replace(/[ -]/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Rebuilds `value`, passing each string to `visit` with its JSON path. Keys are
 * visited too (a secret can be a key) and replaced by what `visit` returns; a path
 * names a key only when it is a short identifier that is not itself a secret, and
 * otherwise by its position. Cycles cannot occur in parsed JSON. */
function walk(value: unknown, path: string,
  visit: (text: string, path: string, key?: string) => string, key?: string): unknown {
  if (typeof value === "string") return visit(value, path, key);
  if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}[${i}]`, visit));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    Object.entries(value).forEach(([k, v], i) => {
      const childPath = safeName(k) ? `${path}.${k}` : `${path}[key ${i + 1}]`;
      const newKey = visit(k, `${childPath} (its name)`);
      out[newKey] = walk(v, childPath, visit, k);
    });
    return out;
  }
  return value;
}

function safeName(key: string): boolean {
  return /^[A-Za-z_$][\w$]{0,39}$/.test(key) && DETECTORS.every((d) => !matches(d, key).length);
}
