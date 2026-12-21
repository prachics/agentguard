# Plan: console and new defences

One step per branch and pull request, each based on the one before. Why these
features: [COMPARISON.md](COMPARISON.md).

- [ ] **1. Plan.** This file, the comparison, a CLAUDE.md for the repo.
- [ ] **2. Console API.** The admin API accepts its own origin, serves the console,
  and adds: who am I, the policy, an overview of the last 24 hours, audit filters,
  and a live event stream (Postgres NOTIFY to server-sent events).
- [ ] **3. Console.** A React app in `web/`, built into `web/dist` and served by the
  admin API: sign in with an admin key; overview; approvals with a countdown and
  approve or deny with a note; the audit log; the policy.
- [ ] **4. Tool pinning.** Tool definitions are pinned on first sight (in Postgres,
  or in memory without it). A changed one is hidden and refused until an approver
  accepts the change in the console, where the old and new definitions are shown
  side by side.
- [ ] **5. Flow rules.** `untrusted: true` on a tool whose output can carry someone
  else's text; `after_untrusted: approve | deny` on a tool that must not run on that
  text's say-so. The reason a call is held is shown to the approver.
- [ ] **6. Secret guard.** Arguments are scanned for API keys, private keys, tokens
  and card numbers (Luhn-checked), plus patterns from the config; a match is refused
  without the secret being logged. Tool output can be masked with the same patterns.
- [ ] **7. Show it.** Console screenshots, README and GUIDE updated, the injection
  suite run again with each new layer on its own.

Each step: `npm run typecheck`, `npm test` against Postgres, `npm run build`, and the
console's build and tests.
