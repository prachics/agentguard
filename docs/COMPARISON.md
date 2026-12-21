# How AgentGuard compares

December 2026. What similar MCP security products do, what AgentGuard already did,
and what it borrows next. Sources are linked at the end.

## The field

| Product | Kind | What it is good at |
|---|---|---|
| Lasso MCP Gateway | open-source proxy | Masks tokens and PII in traffic; checks a server's reputation and its tool descriptions before loading it |
| Akto MCP Gateway | gateway (SaaS or VPC) | One endpoint for every server; inspects requests and responses for injection and exfiltration; audit of each decision |
| Runlayer | gateway | Policies per user, agent and tool call; risky actions wait for human approval; session traces; alert-only mode before blocking |
| Trail of Bits mcp-context-protector | open-source wrapper | Pins tool definitions on first use and holds any later change until a person reviews it ("rug pull" defence); quarantines suspicious responses |
| Invariant / Snyk toxic-flow analysis | scanner + guardrails | Rules over sequences of calls: "after the agent reads untrusted text, it may not send mail" |
| TrueFoundry, Zuplo | API gateways | Human approval as a gate in the call path, routed to named owners |
| Pomerium, Aembit | identity proxies | Per-user tool access, short-lived credentials |
| Snyk Agent Scan, Cisco MCP Scanner | scanners | Find poisoned tool descriptions before you install a server; no runtime enforcement |

## Where AgentGuard stands

Already in AgentGuard: deny by default, per-tool rules, roles, JSON Schema argument
checks, rate limits, approvals held in Postgres, an append-only audit log, and a
measured prompt-injection suite. Most of the products above sell those as their core.

What AgentGuard lacked, and every commercial gateway has:

1. **A console.** Approvers had to use curl. Runlayer, Akto and TrueFoundry all put
   approvals and the audit trail in front of a person.
2. **Pinned tool definitions.** A server can change a tool's description after you
   trusted it, and the new description is a prompt the agent reads. Trail of Bits and
   Lasso both check descriptions; mcp-context-protector pins them.
3. **Rules about flows, not single calls.** A schema can say "mail only to
   acme.example". It cannot say "once this session has read a web page, sending mail
   needs a person". Invariant's toxic-flow rules can.
4. **Secret and PII detection.** Lasso, Akto and Operant mask or block secrets in
   traffic. AgentGuard only stopped them where a schema happened to.

## What AgentGuard borrows

| Feature | Borrowed from | How AgentGuard does it |
|---|---|---|
| Web console | Runlayer, Akto | Served by the admin API on localhost: live approvals with a countdown, the audit log with filters, the policy, an overview |
| Tool pinning | mcp-context-protector | Each tool's definition is hashed on first sight; a changed one is hidden and refused until an approver accepts it in the console |
| Flow rules | Invariant / Snyk | A tool can mark its output `untrusted`; once a session has seen untrusted output, tools with `after_untrusted` need approval or are refused |
| Secret guard | Lasso, Akto | Arguments carrying an API key, private key or card number are refused; the same patterns can be masked in tool output |

Left out on purpose: LLM-based injection classifiers (they send your traffic to a
model and are probabilistic; AgentGuard's checks are deterministic and explainable),
SSO and multi-tenant management (out of scope for a self-hosted gateway).

## Sources

- [Best MCP security tools in 2026](https://resources.rework.com/tools/ai-data-infra/best-mcp-security-tools-2026)
- [Trail of Bits: we built the security layer MCP always needed](https://blog.trailofbits.com/2025/07/28/we-built-the-security-layer-mcp-always-needed/)
- [Snyk: toxic flows in MCP](https://snyk.io/articles/understanding-toxic-flows-mcp/)
- [TrueFoundry: MCP tool approval in the call path](https://www.truefoundry.com/blog/mcp-tool-approval-human-gate-call-path)
- [Zuplo: MCP tool approval policy](https://zuplo.com/docs/policies/mcp-tool-approval-inbound)
