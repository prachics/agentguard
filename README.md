# AgentGuard

A gateway between an AI agent and its MCP tools. The agent connects to AgentGuard
as if it were one MCP server; AgentGuard connects to the real ones, and every tool
call is checked against a policy before it reaches them.

**Status:** the proxy and per-tool rules are done; argument constraints, roles and
rate limits, human approval for writes with an audit log in Postgres, and a
prompt-injection test suite are in progress.

## Try it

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
  policy allows.
- A tool without a rule is denied. A denied call, or a call to a tool that does not
  exist, gets the same answer: a tool error saying AgentGuard refused it and why, and
  the upstream server is never contacted, so the agent learns nothing about tools it
  may not use.
- Every decision is written to stderr as a JSON line (stdout carries the stdio
  protocol).
- Over HTTP each client gets its own session. The server listens on 127.0.0.1: there
  is no caller authentication yet.

## Tests

```bash
npm test          # in-memory upstreams, Streamable HTTP, and the CLI end to end over stdio
npm run typecheck
```
