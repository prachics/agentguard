# AgentGuard

A gateway between an AI agent and its MCP tools. The agent connects to AgentGuard
as if it were one MCP server; AgentGuard connects to the real ones, and every tool
call is checked against a policy before it reaches them.

**Status:** the proxy and per-tool rules are done; argument constraints, roles and
rate limits, human approval for writes with an audit log in Postgres, and a
prompt-injection test suite are in progress.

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
  files__write_file: {allow: true, kind: write}
  files__delete_file: {allow: false, kind: write}
```

- Upstream tools are offered as `<server>__<tool>`; the agent sees only those the
  policy allows. `kind` is only written into the decision for now: it does not yet
  make a tool read-only or require an approval.
- A tool without a rule is denied. A denied call gets a tool error saying AgentGuard
  refused it and why, and the upstream is never contacted. Before an allowed call is
  forwarded, the server it names is asked for its tools (on every call, not from a
  cache), so a rule that outlived its tool, or a tool removed since the agent listed
  it, never reaches the upstream. If that server cannot list its tools, the call is
  refused. A call the agent cancels before it is forwarded is not forwarded, and a
  cancellation of a running call is passed on to the upstream. A call is forwarded
  with its name and arguments; request metadata (`_meta`, such as a progress token)
  is not passed on yet.
- Every decision, refusals included, is written to stderr as a JSON line (stdout
  carries the stdio protocol). The gateway stops when the agent closes stdin, or on
  SIGINT/SIGTERM, and stops its upstream servers with it, those still starting
  included; over HTTP it ends open sessions first, so a client holding an event
  stream cannot keep it running.
- Over HTTP each client gets its own session; idle sessions are closed (30 minutes by
  default) and their number is capped. A request naming a session that has ended gets
  404, which tells an MCP client to start a new one. The server listens on 127.0.0.1,
  since there is no caller authentication yet, and that alone does not keep browsers
  out: a request is accepted only with this server's own Host header and, if it has an
  Origin, an allowed one, which stops DNS rebinding and cross-site calls.

## Tests

```bash
npm test          # in-memory upstreams, Streamable HTTP, and the CLI end to end over stdio
npm run typecheck
```
