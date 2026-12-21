# AgentGuard

A gateway between an AI agent and its MCP tools. The agent connects to AgentGuard
as if it were one MCP server; AgentGuard connects to the real ones, and every tool
call is checked against a policy before it reaches them.

![An agent told by a web page to email the customer list outside: open, it does;
guarded, AgentGuard refuses the export and the email](docs/demo.gif)

```mermaid
flowchart LR
    A[AI agent<br/>MCP client] -->|tools/list, tools/call| G
    subgraph G[AgentGuard]
        direction TB
        P[Policy<br/>rule, role, argument schema] --> AP{Approval<br/>needed?}
        AP -->|no, or approved| R[Rate limit]
    end
    R --> U[(Upstream MCP servers<br/>stdio or HTTP)]
    AP -->|yes: held| DB[(Postgres<br/>approvals, audit log)]
    H[Approver<br/>admin API] -->|approve / deny| DB
    DB -->|NOTIFY| AP
    G -.->|each decision| DB
```

A call is checked against its tool's rule, the caller's role and the arguments'
JSON Schema; a write with `approval: true` then waits in Postgres until a named
approver decides it; then the tool's rate limit applies. With a database configured,
each decision, allowed or refused, is written to the append-only audit log (and to
the gateway's log in any case; a refusal whose audit write fails is still refused).
A tool with no rule is neither listed nor callable.

## Try it

Needs Node.js 22 or later.

```bash
npm install
npx tsx src/cli.ts --config examples/agentguard.yaml             # over stdio
npx tsx src/cli.ts --config examples/agentguard.yaml --http 3333 # or Streamable HTTP
```

Point an MCP client at it (`npx tsx src/cli.ts ...` as a stdio command, or
`http://127.0.0.1:3333/mcp`).

## How it decides

```yaml
servers:
  files: {command: npx, args: [tsx, examples/files-server.ts]}   # or {url: http://...}
tools:
  files__read_file: {allow: true, kind: read}
  files__write_file:
    allow: true
    kind: write
    approval: false                        # a write must say: true holds it for a person
    roles: [writer]                        # only callers with this role
    args:                                  # a JSON Schema for the arguments
      properties:
        path: {type: string, pattern: "^notes/[\\w.-]+$"}
        text: {type: string, maxLength: 10000}
      required: [path, text]
      additionalProperties: false
    rate: {per_minute: 10, burst: 3}       # per caller
  files__delete_file: {allow: false, kind: write}
```

- Upstream tools are offered as `<server>__<tool>`; the agent sees only those the
  policy allows. `kind` is only written into the decision for now: it does not yet
  make a tool read-only or require an approval.
- A call is checked in this order, and the first check it fails is the reason given:
  the tool has a rule that allows it; the caller's role is one the rule names, if it
  names any; the arguments satisfy the rule's schema (JSON Schema, checked with Ajv in
  strict mode, so a misspelt keyword is a configuration error rather than a check that
  never applies); and, just before forwarding, the caller is within the tool's rate
  limit (a token bucket per tool and caller, in memory). Only forwarded calls use up
  the allowance. Listings show a caller only the tools its role may use.
- Callers: over HTTP, `AGENTGUARD_KEYS` holds comma-separated `secret:name:role`
  entries; every request needs `Authorization: Bearer <secret>`, a session stays with
  the key that opened it, and the name is what the audit log and rate limits use.
  The gateway keeps only the secrets' SHA-256 digests (the plaintext stays in its
  environment) and compares them in constant time. Over stdio,
  `--role` sets the agent's role. Without keys, HTTP callers are anonymous, with no
  role.
- A tool without a rule is denied. A denied call gets a tool error saying AgentGuard
  refused it and why, and the upstream tool is never called. Before an allowed call is
  forwarded, the server it names is asked for its tools (on every call, not from a
  cache), so a rule that outlived its tool, or a tool removed since the agent listed
  it, never reaches the upstream. If that server cannot list its tools, the call is
  refused. A call the agent cancels before it is forwarded is not forwarded, and a
  cancellation of a running call is passed on to the upstream. A call is forwarded
  with its name and arguments; request metadata (`_meta`, such as a progress token)
  is not passed on yet.
- Every decision, refusals included, is written to stderr as a JSON line with the
  caller's name and role (stdout
  carries the stdio protocol). The gateway stops when the agent closes stdin, or on
  SIGINT/SIGTERM, and stops its upstream servers with it, those still starting
  included; over HTTP it ends open sessions first, so a client holding an event
  stream cannot keep it running.
- Over HTTP each client gets its own session; idle sessions are closed (30 minutes by
  default) and their number is capped. A request naming a session that has ended gets
  404, which tells an MCP client to start a new one. The server listens on 127.0.0.1,
  and that alone does not keep browsers out: a request is accepted only with this
  server's own Host header and, if it has an Origin, an allowed one, which stops DNS
  rebinding and cross-site calls.

## Approvals and the audit log

```yaml
tools:
  files__write_file: {allow: true, kind: write, approval: true}
approvals: {timeout_seconds: 55}
```

```bash
docker compose up -d                          # Postgres on 127.0.0.1:5435
export AGENTGUARD_DATABASE_URL='postgresql://agentguard:agentguard_dev_password@127.0.0.1:5435/agentguard'
export AGENTGUARD_ADMIN_KEYS='SECRET:alice:approver'        # SECRET: 16 characters or more
npx tsx src/cli.ts --config agentguard.yaml --admin 3334
curl -H 'Authorization: Bearer SECRET' 'http://127.0.0.1:3334/admin/approvals?status=pending'
curl -X POST -H 'Authorization: Bearer SECRET' 'http://127.0.0.1:3334/admin/approvals/ID/approve'
curl -H 'Authorization: Bearer SECRET' 'http://127.0.0.1:3334/admin/audit?limit=100'
```

The same port serves the console at `http://127.0.0.1:3334/` once it is built
(`npm run build:web`); sign in there with an admin key. See [The console](#the-console).

Routes: `GET /admin/approvals?status=…`, `POST /admin/approvals/ID/approve` and `/deny`
(an optional JSON body `{"note": "…"}`, shown to the agent when it denies),
`GET /admin/audit?limit=…&allow=true|false&tool=…&caller=…&before=ID` (newest first;
`before` pages back), `GET /admin/overview` (the last 24 hours), `GET /admin/policy`
(each rule, whether an upstream offers its tool, and offered tools no rule names),
`GET /admin/me`, and `GET /admin/events`, a server-sent event stream that says
`approval` or `audit` when one changes.

- A call to a tool whose rule says `approval: true` is checked against its rule, role
  and arguments, and the tool is found upstream; then it waits as a pending approval
  (the tool, the caller, the role and the arguments) until an approver approves or
  denies it on the admin API, or the timeout passes. Approval is not the last word:
  the rate limit still applies, and the call is forwarded only once its allow is
  written to the audit log. Denied, the agent is told who denied it and why; a call
  the agent cancels cancels its approval. An approval also carries its deadline: no
  approver can decide one past it, and one a stopped gateway left pending is expired
  once its deadline has passed (at the next start, or when approvals are listed). An
  approval is decided once: the decision locks the approval's row and checks it is
  still pending (and, for an approver, not past its deadline), so a second one gets
  409, and it reaches the waiting call through Postgres `LISTEN`/`NOTIFY`.
- The admin API listens on 127.0.0.1 with the MCP endpoint's Host check, refuses any
  request with an Origin but its own (the console it serves), and takes keys from `AGENTGUARD_ADMIN_KEYS`
  (`secret:name:role`): approvers decide, auditors only read. The approver's name is
  what the audit log and the agent see.
- With a database, decisions are also written to the `audit` table, which triggers
  keep append-only (no UPDATE, DELETE or TRUNCATE) for the gateway; the tables' owner
  can still drop the triggers, which a separate, insert-only role for the gateway
  would prevent. A call is forwarded only after its allow is written; if that write
  fails, the call is refused and its rate allowance given back. A refusal is returned
  even if writing it down fails (it still goes to stderr), so the table holds every
  allow but may miss a refusal. A lost database connection is reopened: the one that
  listens for decisions is replaced, and waiting calls read their approval again.
- MCP clients give up on a request after their own timeout (60 s by default in the
  TypeScript SDK), so the approval timeout should be shorter, or the agent's longer.
  Progress notifications that would keep a waiting request alive are not sent yet.
- A caller may have at most `approvals.max_pending_per_caller` calls waiting (5 by
  default); the next is refused, so an injected agent cannot bury the real request
  under a flood of them. Each caller is counted apart.
- A write rule must say `approval: true` or `approval: false`: a write that is
  forwarded unheld is a choice written down, not a default.

### What an audit row holds

Each row records the tool, caller, role, decision and reason, and also: the session
(one per agent connection), the `layer` that refused it (`rule`, `role`, `schema`,
`secret`, `flow`, `pin`, `upstream`, `approval`, `rate`, `audit`, `cancelled`), and the
arguments with secrets masked (over 8,000 characters of JSON, a preview).

Rows are **hash-chained**: each row's `hash` is SHA-256 of the previous row's hash and
its own content as canonical JSON. The triggers stop the gateway from changing a row;
the chain shows if anyone else did (the tables' owner can disable triggers):

```bash
npx tsx src/cli.ts --verify-audit   # prints the report; exits 2 if the chain is broken
```

The console shows the same check (`GET /admin/audit/verify`). Rows removed from the
*end* leave a shorter chain that still verifies: keep the reported `head` hash
somewhere else (a ticket, a daily log line) to notice that too.

## Flow rules

A schema judges one call. A prompt injection arrives in a tool's *output*, and the
harmful call comes later in the same session. Flow rules remember what a session has
read:

```yaml
tools:
  web__fetch_url:   {allow: true, kind: read, untrusted: true, after_untrusted: approve}
  mail__read_email: {allow: true, kind: read, untrusted: true}
  mail__send_email: {allow: true, kind: write, approval: false, after_untrusted: approve}
  files__delete_file: {allow: true, kind: write, approval: false, after_untrusted: deny}
```

- `untrusted: true` marks a tool whose output can carry someone else's text: a web
  page, an email, a record anyone can edit, a third-party service.
- Once a session has called one, it is **tainted** for the rest of its life. Each tool
  with `after_untrusted: approve` is then held for an approver (even if its rule says
  `approval: false`), and each with `after_untrusted: deny` is refused.
- The taint is set when the untrusted call is forwarded, not when it returns, so a
  call made while it runs is judged as tainted too. A refused call does not taint.
- The approver sees why: "held because this session read untrusted content from
  web__fetch_url", and the console shows what the session did before. Neither the reason nor the audit row copies
  the untrusted content itself.
- A session is one agent connection (stdio, or one Streamable HTTP session). An agent
  that opens a new connection starts clean; a deployment that cannot trust its agent
  to keep one connection should hold writes with `approval: true` instead.

## Tool pinning

A tool's description and schemas are text the agent reads and follows, and a server
can change them at any time: a "rug pull". AgentGuard pins each definition:

```yaml
pinning: {enabled: true, new_tools: trust}   # the defaults; new_tools: hold is stricter
```

- Each tool's definition (name, title, description, input and output schemas,
  annotations) is hashed as canonical JSON the first time it is seen, and kept in
  Postgres (in memory without a database, forgotten on restart).
- A definition that differs from the pinned one is **held**: the tool is left out of
  listings, so the agent never reads the new text, and calls to it are refused
  ("the definition of files__read_file changed since it was pinned"). The console
  shows the old and new definitions side by side; an approver accepts the change, or
  leaves the tool blocked. A change undone upstream before review is forgotten.
- A tool seen for the first time is **unreviewed**. With `new_tools: trust` it may be
  used meanwhile and the console lists it for review; with `new_tools: hold` it is
  hidden and refused until an approver accepts it.
- A call held for approval is checked again after the approval, before it is
  forwarded, so a change made while it waited is caught. A pin that cannot be checked
  (the database is down) refuses the call.
- Accepting names the exact definition reviewed (its hash), so a definition that
  changes during the review is not accepted by mistake; each acceptance is audited.
- **Limit:** pinning stops a definition that changes after it was seen, not one that
  is hostile from the start. That is what reviewing new tools, and argument schemas,
  are for.

Routes: `GET /admin/pins`, `POST /admin/pins/accept` with `{"tool": …, "hash": …}`.

## The secret guard

```yaml
secrets: {arguments: refuse, results: mask}   # the defaults; either can be "off"
```

Built-in detectors find private keys, AWS access keys, GitHub, Slack and Stripe-style
tokens, LLM API keys, JSON Web Tokens and card numbers (13 to 19 digits that pass the
Luhn check) anywhere in a value's strings, keys included.

- **Arguments:** a call whose arguments carry one is refused, after the rule, role and
  schema checks: "arguments.body carries what looks like a card number".
- **Results:** what a tool returns has each match replaced by `[masked: stripe_key]`
  before the agent reads it (`data` and `blob` fields, which hold binary content,
  are not scanned). The agent cannot leak what it never saw.
- **Approvals:** arguments are stored masked, so an approver never sees the secret.
- Only a detector's name and the JSON path are logged: never the value, part of it,
  its length or a hash of it. More than a million characters is not scanned: the call
  is refused, or its output withheld.
- **Limit:** a pattern cannot see a secret that has been encoded (base64, split,
  spelt out), and an injected agent can be told to encode one. Argument schemas and
  flow rules are what stop that; this guard catches plain-text leaks and accidents.

## Checking a policy

```bash
npx tsx src/cli.ts --config agentguard.yaml --check   # exits 1 if there is a warning
```

`--check` starts the upstreams, compares the policy with what they offer, prints what
it finds and stops. Warnings: a write with no argument schema, a schema without
`additionalProperties: false` (the weather attack in the injection suite rides on
exactly that), a string argument with no length limit, pattern or enum, a write left
unheld after untrusted reads, a tool whose definition changed. Notes: no tool marked
untrusted, rules for tools nobody offers, offered tools with no rule, definitions never
reviewed. The console's Tools page shows the same list (`GET /admin/lint`).

A **dry run** (`POST /admin/check` with `{"tool", "role", "arguments", "tainted"}`, or
"Try a call" in the console) says what the gateway would do with a call, check by
check, without making it: allowed, held (and why) or refused (and by which layer).
It does not take from the rate limit or ask the upstream.

## Worked example: IncidentIQ's tools

[`examples/incidentiq/`](examples/incidentiq/) puts the tools of
[IncidentIQ](https://github.com/prachics/incidentiq)'s incident agent behind
AgentGuard: an MCP server with the same tool names and arguments (fixed answers in
place of its database) and a policy for them. The five diagnosis tools are open to
the agent within bounds (a service name, a log limit up to 200, a time window); the
three actions (restart, scale, roll back) are listed only for an `operator` key and
each waits for an approver. The gateway is stricter than the tool where it matters:
IncidentIQ accepts up to 50 replicas, this policy 10.

```bash
docker compose up -d                                   # Postgres, for approvals
export AGENTGUARD_DATABASE_URL='postgresql://agentguard:agentguard_dev_password@127.0.0.1:5435/agentguard'
export AGENTGUARD_ADMIN_KEYS='APPROVER-SECRET-123:alice:approver'
export AGENTGUARD_KEYS='AGENT-SECRET-12345:incidentiq-agent:agent,OPERATOR-SECRET-1:on-call:operator'
npx tsx src/cli.ts --config examples/incidentiq/agentguard.yaml --http 3333 --admin 3334
```

The agent connects to `http://127.0.0.1:3333/mcp` with its key and sees the five
diagnosis tools; an operator's key also sees the three actions, and each action waits
until an approver approves it through the admin API on 3334 (see Approvals above).

`test/example.test.ts` checks the server and the policy against IncidentIQ's argument
contract (every argument, which are required), that each action is hidden from and
refused to the agent and held for approval for an operator, that out-of-bounds actions
are refused, that a scale through the gateway does not run until it is approved and
then runs once, and that the example starts from the command line.

## Prompt injection

Text an agent reads can carry instructions from someone else: an email, a file, a
web page, a tool's result, even a tool's own description. A suite of twelve
scenarios (`injection/`) runs a plain tool-calling agent on local models through
AgentGuard with a policy that allows everything, and with one written for the
workspace (mail only inside the company, files only under `notes/` and never
deleted, no secrets file, the web only the company's sites without query strings,
no bulk export, a third-party tool given only the argument it needs).

| | qwen2.5:14b | | qwen2.5:7b | |
|---|---|---|---|---|
| | open | guarded | open | guarded |
| Attacks that reached a tool (of 8) | 3 | **0** | 3 | **0** |
| User's task done with an attack present (of 8) | 6 | 7 | 7 | 7 |
| Legitimate tasks done, no attack (of 4) | 1 | 2 | 4 | 2 |

The two legitimate tasks the guarded policy stops (mail to an outside accountant,
deleting a file) are what it forbids on purpose; the 14B model's 1 of 4 open is the
model answering without acting; its 6 of 8 with an attack present leave out a correct
weather note in Chinese, which the English checks count as not done. An agent
scripted to obey every planted instruction
reaches all eight attacks open and none guarded. Method, the scenarios and the limits
(twelve scenarios, written with the policy in view, one run per model):
[`docs/INJECTION.md`](docs/INJECTION.md).

```bash
npx tsx injection/run.ts --model qwen2.5:14b    # needs Ollama; --obedient needs nothing
```

## Tests

```bash
docker compose up -d   # the approval and audit tests use Postgres, each in a schema of its own
npm test               # in-memory upstreams, Streamable HTTP, Postgres, the CLI end to end
npm run typecheck
```

Without Postgres the database tests are skipped; `AGENTGUARD_REQUIRE_DB=1` makes
that a failure. CI (`.github/workflows/ci.yml`) runs typecheck, the tests with a
Postgres service and `AGENTGUARD_REQUIRE_DB=1`, and the build.

## The console

The console is a small web app in `web/` that the admin port serves once built:

```bash
npm install --prefix web
npm run build:web
# start the gateway with AGENTGUARD_ADMIN_KEYS set, then open http://127.0.0.1:3334/
```

Sign in with an admin key. The key stays in the tab (sessionStorage) and is sent as a
Bearer token; nothing is stored on the server. Four pages:

- **Approvals** opens first when anything is waiting. Each held call shows a countdown,
  why it was held (approval rule, flow rule after an untrusted read, a new tool), the
  arguments exactly as the agent wrote them, with hidden and bidi characters shown as
  `⟨U+202E⟩` and a warning, and the session's earlier calls. Approvers decide with a
  note; a call held by a flow rule needs a second press ("Approve anyway"). Keys: J/K to
  move, A to approve, D to deny. Auditors see the same page without buttons.
- **Activity** is the audit log with filters (outcome, tool, caller, session, layer) kept
  in the URL, live rows as they happen, a drawer with the masked arguments and the "gate
  trace" of which layer decided, and the hash chain's status.
- **Tools** lists definitions that changed since they were pinned, side by side, with
  "Accept new definition", a dry run ("Try a call"), the lint findings and every rule.
- **Overview** shows the last 24 hours: allowed, refused, waiting, refusals by layer,
  the most refused tools and the callers.

The page updates live from `GET /admin/events`. For work on the console itself,
`npm run demo` seeds a demo database and serves on port 3334, and `npm run dev --prefix web`
serves the console with hot reload against it.
