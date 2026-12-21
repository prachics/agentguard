# AgentGuard

A gateway between an AI agent and its MCP tools: every call is checked against a
policy, writes can wait in Postgres for a person's approval, every decision is
audited. Guide: docs/GUIDE.md. Plan: docs/PLAN.md.

## Stack
TypeScript, Node.js 22, MCP SDK, Ajv, Zod, PostgreSQL (pg), Vitest. The console in
web/ is Vite, React 19, Tailwind 4.

## Commands
- Install: npm install (and npm install --prefix web for the console)
- Postgres for tests: docker compose up -d (port 5435)
- Test: npm test; one file: npx vitest run test/policy.test.ts
- Typecheck: npm run typecheck
- Build: npm run build (gateway) and npm run build:web (console)
- Run with the console: see "Run it" in README.md

## Layout
- src/gateway.ts: the call flow, in order: rule, role, schema, approval, rate limit
- src/policy.ts: rules; src/config.ts: the YAML schema; src/store.ts: Postgres
- src/admin.ts: the admin API and console server (localhost only)
- injection/: the prompt-injection suite and its recorded results

## Things that will bite you
- Deny by default: a tool with no rule is neither listed nor callable
- A refusal must never be held back by a failed audit write; an allow must be
- Reasons and audit rows must never contain a secret's value
- The admin API accepts only its own Host and Origin (DNS rebinding, CSRF)
- Database tests skip without Postgres unless AGENTGUARD_REQUIRE_DB=1 (CI sets it)

## Conventions
- One PLAN.md step per branch and pull request; Conventional Commits
- Reasons are plain English and say what happened and why
- Every rule and route has a test

## Boundaries
- Never: disable tests to make them pass, push straight to main, commit secrets
