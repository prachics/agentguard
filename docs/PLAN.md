# Plan: console and new defences

One step per branch and pull request, each based on the one before. Why these
features: [COMPARISON.md](COMPARISON.md).

The list was decided by a review panel (a security engineer, a product lead, a
designer, and a skeptical hiring engineer who uses competing gateways), each reading
the code on its own. Where they agreed, that went in; where they disagreed, the
reason for the choice is given.

## What the panel found

- The core holds up: deny by default, an allow is written before it is forwarded, a
  decision is made once. Keep it.
- `kind: write` does nothing: a write with no `approval` runs unheld, although the
  point of the project is that writes wait for a person. Fix it.
- An injected agent can open approvals without limit and bury the real one (the rate
  limit is taken after approval). Cap pending approvals per caller.
- The audit log cannot answer "what happened": it keeps no arguments and no session.
- The defences judge one call at a time. The injected instruction arrives in a tool's
  output, and nothing remembers that the session has read it. Flow rules are the
  headline new defence.
- A console that only lists rows is CRUD. It must show *why* a call was held, what
  the session did before it, and let the approver decide in the same view.
- The 8-of-8 result must stay tied to `injection/guarded.yaml`, unchanged, and be
  described honestly (a policy written for these scenarios). New layers are reported
  as defence in depth, each on its own, with what they cost in tasks done.

## Steps

- [x] **1. Plan.** This file, the comparison, a CLAUDE.md for the repo.
- [x] **2. Console API.** Own origin accepted, console served, `/admin/me`,
  `/admin/overview`, `/admin/policy`, audit filters, live events over SSE.
- [ ] **3. Secret guard.** Built-in detectors only (private keys, AWS, GitHub, Slack
  and Stripe-style keys, JWTs, Luhn-checked card numbers). Tool output is masked
  (`[masked: aws_key]`) before the agent reads it; arguments with a match are refused;
  arguments are masked before they are stored. Only the detector's name and the JSON
  path are ever logged. Documented limit: an encoded secret gets past a pattern.
- [ ] **4. Forensic audit and hardening.** Audit rows gain the session, the layer
  that decided (rule, role, schema, secret, flow, pin, approval, rate, upstream) and
  masked, size-capped arguments; each row is hash-chained to the one before, and
  `agentguard verify-audit` (and the console) checks the chain. A write rule must say
  `approval: true` or `false`. At most 5 pending approvals per caller.
- [ ] **5. Flow rules.** `untrusted: true` marks a tool whose output can carry someone
  else's text; `after_untrusted: approve | deny` marks a tool that must not run on that
  text's say-so. The session is tainted when the untrusted call is forwarded; the
  reason names the tool and audit row, never the content.
- [ ] **6. Tool pinning.** Each tool's definition (description, schemas, annotations)
  is hashed. A new tool is "never reviewed" until an approver accepts it; a changed
  one is hidden and refused until an approver accepts the change; checked again after
  an approval, before forwarding. Documented limit: it stops a later change, not a
  description that is hostile from the start.
- [ ] **7. Dry run and lint.** `POST /admin/check` decides a call without making it.
  `agentguard check` and the console list policy problems: a write with no argument
  schema, a schema without `additionalProperties: false`, unbounded strings, offered
  tools with no rule, pins never reviewed.
- [ ] **8. Console.** Overview, Approvals, Activity, Tools (design below).
- [ ] **9. Show it.** A seed script for a demo without a model, screenshots, the
  injection suite run with each new layer alone, README led by the result.

## Console design

- **Look:** dark, dense, monospace for everything an agent wrote. One motif, the
  *gate trace* (agent → gate → tool): green through the gate when allowed, red stopped
  at it when refused, amber and dashed when held, an orange segment before the gate
  when the session read untrusted content.
- **Overview:** waiting for you, allowed, refused, tools to review; 24 hours by hour;
  refusals by layer; latest refusals; audit chain status.
- **Approvals** (the console opens here when something waits): oldest first, each
  card with tool, caller, role, a countdown, the reason it was held (flow and secret
  callouts), the arguments in full (control and bidi characters shown as escapes,
  labelled "written by the agent"), and the session's earlier calls. Approve, or Deny
  with a note. A card with a flow or secret callout needs a second press ("Approve
  anyway"). Keys: J/K to move, A to approve, D to deny.
- **Activity:** the audit log, filtered by decision, layer, tool, caller and session;
  new rows wait behind an "N new" pill; a row opens a drawer with the masked arguments
  and the session link.
- **Tools:** each tool with its rule, pin status and lint findings; a changed tool
  shows old and new definitions side by side to accept; "Try a call" runs the dry run.
- **Phones:** a bottom tab bar, and Approve and Deny as large buttons at the bottom
  of each card.
- **Cut:** monitor mode, custom secret patterns, CSV export, browser notifications,
  a settings page. Out of scope: LLM classifiers, SSO, multi-tenancy.

Each step: `npm run typecheck`, `npm test` against Postgres, `npm run build`, and the
console's build and tests.
