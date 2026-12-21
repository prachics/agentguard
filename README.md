# AgentGuard

A security gateway between an AI agent and its MCP tools. The agent connects to AgentGuard as if it were one MCP server; AgentGuard connects to the real ones and checks every tool call against a policy first.

![An agent told by a web page to email the customer list outside: open, it does; guarded, AgentGuard refuses the export and the email](docs/demo.gif)

**Result:** in the [prompt-injection suite](docs/INJECTION.md), 8 attacks planted in emails, files, web pages, CRM records and a tool's own description. With an open policy an obedient agent carries out all 8; through AgentGuard's guarded policy, none reaches a tool, and two local models (qwen2.5 7B and 14B), which carry out 3 of 8 open, also reach 0 of 8. The newer layers alone (secret guard and flow rules on the open policy, no hand-written schemas) stop 6 of the obedient agent's 8.

![The console's approvals page: a reply held because the session read an email, with a hidden right-to-left character shown](docs/screenshots/approvals.png)

## How a call goes through

Each `tools/call` passes these checks in order; the first that says no refuses it, and every decision goes to the audit log.

```mermaid
flowchart LR
    A[AI agent<br/>MCP client] -->|tools/call| R1
    subgraph G[AgentGuard]
        R1[Rule and role] --> S1[Argument schema] --> S2[Secret guard] --> F[Flow rules] --> P[Tool pin]
        P --> AP{Approval?} -->|no, or approved| RL[Rate limit]
    end
    RL --> U[(Upstream MCP servers)]
    U -->|result, secrets masked| A
    AP -->|held| DB[(Postgres<br/>approvals, hash-chained audit)]
    H[Person in the console] --> DB
```

## What it does

- **Per-tool policy:** a tool with no rule is neither listed nor callable. A rule can limit a tool to named roles.
- **Argument constraints:** arguments are validated against a JSON Schema (Ajv, strict mode) before anything is forwarded.
- **Secret guard:** arguments carrying a private key, cloud or API token, JWT or card number are refused; the same secrets in results are masked before the agent sees them.
- **Flow rules:** once a session has read from a tool marked `untrusted` (mail, the web), writes can be held for a person or refused, with the reason saying where the session read.
- **Tool pinning:** each tool's definition is pinned when reviewed; if the upstream changes its description or schema later (a rug pull), the tool is blocked until someone accepts the change.
- **Human approval for writes:** a call waits in Postgres until a named approver decides; at most 5 waiting per caller.
- **Forensic audit log:** append-only, hash-chained rows with the session, the layer that decided and the masked arguments; `--verify-audit` checks the chain.
- **Dry run and lint:** `--check` lists weak spots in a policy; the console's "Try a call" decides a call without making it.
- **Rate limits:** a token bucket per tool and caller.

## The console

A web console on the admin port (localhost only, key sign-in): Approvals, Activity, Tools and Overview, updated live.

| Overview | Tools |
|---|---|
| ![Overview: allowed, refused and waiting calls in the last 24 hours, refusals by layer](docs/screenshots/overview.png) | ![Tools: a changed tool definition shown side by side before it can be used again](docs/screenshots/tools.png) |

## Run the demo in 2 minutes

Needs Node.js 22+ and Postgres (`docker compose up -d`). No model needed: scripted agents make the calls.

```bash
npm install && npm install --prefix web && npm run build:web
export AGENTGUARD_DATABASE_URL='postgresql://agentguard:agentguard_dev_password@127.0.0.1:5435/agentguard'
npm run demo
```

Open http://127.0.0.1:3334/ and sign in with `demo-approver-key-change-me`. Two calls wait for you (one with a hidden character), one tool definition has changed, and a day of sample traffic fills the overview. The demo uses its own schema, `agentguard_demo`.

## Policy

```yaml
servers:
  files: {command: npx, args: [tsx, examples/files-server.ts]}
tools:
  files__read_file: {allow: true, kind: read}
  files__write_file:
    allow: true
    kind: write
    roles: [writer]
    approval: true
    args:
      properties:
        path: {type: string, pattern: "^notes/[\\w.-]+$"}
        text: {type: string, maxLength: 10000}
      required: [path, text]
      additionalProperties: false
    rate: {per_minute: 10, burst: 3}
  files__delete_file: {allow: false, kind: write}
```

## Run it

Needs Node.js 22+.

```bash
npm install
npx tsx src/cli.ts --config examples/agentguard.yaml              # stdio
npx tsx src/cli.ts --config examples/agentguard.yaml --http 3333  # Streamable HTTP
```

For approvals and the audit log, start Postgres and the admin API:

```bash
docker compose up -d
export AGENTGUARD_DATABASE_URL='postgresql://agentguard:agentguard_dev_password@127.0.0.1:5435/agentguard'
export AGENTGUARD_ADMIN_KEYS='<16+ character secret>:alice:approver'
npx tsx src/cli.ts --config examples/agentguard.yaml --admin 3334
```

Routes include `GET /admin/approvals`, `POST /admin/approvals/ID/approve|deny`, `GET /admin/audit`, `GET /admin/audit/verify`, `GET /admin/overview`, `GET|POST /admin/pins`, `POST /admin/check`, `GET /admin/lint` and `GET /admin/events` (live updates). The console is served at `/` once built. Check a policy without starting: `npx tsx src/cli.ts --config examples/agentguard.yaml --check`. All of it: [docs/GUIDE.md](docs/GUIDE.md).

## Worked example

[`examples/incidentiq`](examples/incidentiq) puts [IncidentIQ](https://github.com/prachics/incidentiq)'s tools behind AgentGuard.

## Layout

| Path | What is there |
|---|---|
| `src/` | The gateway: `gateway.ts` (call flow), `policy.ts` (rules), `secrets.ts`, `pins.ts`, `check.ts` (dry run, lint), `admin.ts` (admin API and console server), `store.ts` (Postgres) |
| `web/` | The console (Vite, React, Tailwind) |
| `scripts/demo.ts` | The demo: seeds a database and serves the console |
| `examples/` | A sample policy, a sample upstream server, and IncidentIQ's tools |
| `injection/` | Prompt-injection harness and recorded runs |
| `test/` | Vitest suites |

## Tests

```bash
docker compose up -d   # approval and audit tests use Postgres
npm test
npm run typecheck
npm test --prefix web   # the console
```

CI runs typecheck, the tests against Postgres, and the build, for the gateway and the console. Full configuration reference: [docs/GUIDE.md](docs/GUIDE.md).

## Stack

TypeScript, Node.js, MCP SDK, PostgreSQL, Ajv, Vitest; console in React, Vite and Tailwind · MIT licensed
