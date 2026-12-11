# Agent MCP Specification (`v0.1.0`)

**Status:** Draft (`v0.1.0`)  
**Date:** 2026-12-11  
**License:** Apache License, Version 2.0  

---

## 1. Purpose: Breaking the Static Skill Ouroboros

Most teams deploying AI coding and productivity agents get trapped in two broken extremes:

1. **Front-loaded static skills (`SKILL.md`, cursor rules, giant system prompts):** Domain teams (Design, Security, RevOps, Legal) try to encode every edge case up front. Context windows bloat, rules drift, and caller agents ignore half of them.
2. **Post-hoc pass/fail reviews:** A vibe coder ships a site in Lovable or a PR in Cursor; human reviewers catch 12 mistakes afterward, demand rework, and patch the static skill file—restarting the loop.

**Agent MCP** replaces passive skills and dumb CRUD endpoints with **live, tool-owning specialist agents exposed over standard MCP**.

- **MCP on the outside:** Any MCP client (Cursor, Claude Code, Lovable, Claude Desktop, custom agents) connects with zero new protocol overhead.
- **Specialist agent + self-reinforcing harness on the inside:** Domain owners hold their own context, taste, policies, and upstream tools behind the boundary—shaping decisions **in-flight while work is being built**, safely gating writes, and converting every missed edge case into a permanent regression eval.

---

## 2. Standard Tool Surface

A conformant Agent MCP server exposes up to four intent-level MCP tools:

| Tool | Stage | Purpose |
| :--- | :--- | :--- |
| `consult` | **In-Flight** | Called *while* planning or building to get contextual domain guidance before committing work. |
| `validate` | **Pre-Commit** | Checkpoints a concrete artifact (UI markup, code diff, query, payload) against live rules and compounded learnings. |
| `execute` | **Action / Write** | Executes a policy-gated action via wrapped upstream MCP server(s) or local tools, blocking unsafe mutations. |
| `submit_feedback` | **Post-Hoc** | Records a human pass/fail grade against a `receiptId` or `traceId`, generating a regression eval and compounding the lesson. |

Servers SHOULD also expose read-only MCP resources for transparency:
- `agent-mcp://learnings` — active lessons compounded from graded reviews.
- `agent-mcp://receipts/recent` — recent Decision Receipts issued by the server.

---

## 3. Decision Receipts

Every `consult`, `validate`, and `execute` call MUST return a structured **Decision Receipt** conforming to [`schemas/decision-receipt.schema.json`](./schemas/decision-receipt.schema.json):

```json
{
  "specVersion": "0.1.0",
  "receiptId": "rcp_9c4e12ab8f01",
  "traceId": "trc_7b2f88de041a",
  "agent": "design-partner-agent",
  "action": "validate",
  "verdict": "needs_revision",
  "summary": "Needs revision before proceeding (1 issue found).",
  "guidance": [
    "Learned rule: Use only one primary accent CTA above the fold."
  ],
  "requiredChanges": [
    "Replace hardcoded hex colors with semantic CSS variables (var(--surface), var(--accent), var(--text-primary))."
  ],
  "policyCitations": [
    "DS-001: Use semantic design tokens instead of hardcoded hex colors."
  ],
  "upstreamCalls": [],
  "model": "heuristic-local",
  "latencyMs": 3,
  "timestamp": "2026-12-11T15:00:00.000Z"
}
```

### Standard Verdicts
- `guidance` — Advisory in-flight steering (typical for `consult`).
- `approved` — Artifact or action satisfies all active policies and learnings.
- `needs_revision` — Recoverable domain/quality issue; caller should revise using `requiredChanges` and re-validate.
- `blocked` — Hard policy/security boundary violated; execution MUST NOT proceed.

---

## 4. Session Traces & the Review-to-Eval Compounding Loop

1. **Capture at the boundary:** Every invocation writes an append-only JSONL trace record ([`schemas/trace.schema.json`](./schemas/trace.schema.json)) containing input, Decision Receipt, upstream calls, token usage, and `learningsHash`.
2. **Post-hoc review becomes a permanent eval:** When a human catches something missed in production or review, grading that `receiptId`/`traceId` produces a structured eval case ([`schemas/eval-case.schema.json`](./schemas/eval-case.schema.json)) and appends a concise lesson to `learnings.md`.
3. **Compounding across all callers:** Because the specialist agent reads `learnings.md` behind the MCP boundary, *every* user and *every* client agent benefits immediately—without updating anyone's local prompts or skills.
4. **Path to small, fast specialist models:** Verified traces and regression evals form a clean post-training and benchmarking loop so teams can graduate from frontier models to fast, low-cost small models inside the harness once pass rates match.

---

## 5. Prior Art & Ecosystem Context

Agent MCP builds openly on top of the broader agentic protocol ecosystem:
- **Model Context Protocol (MCP)** — Anthropic / Linux Foundation AAIF transport and tool primitives, including server-initiated sampling.
- **Agent-as-an-MCP-server demonstrations** — including LastMile AI's `mcp-agent` server examples (May 2025).
- **MCP Gateways & Proxies** — such as Docker MCP Gateway for transport/credential mediation.
- **Agent-to-Agent (A2A) & AG-UI** — complementary protocols for peer agent meshes and frontend UI streaming.

Agent MCP's specific contribution is the **in-flight co-decisioning contract (`consult` / `validate` / `execute`), Decision Receipts, and the closed-loop Review-to-Eval compounding harness** designed for domain owners and vibe coders.

---

## 6. Royalty-Free Implementation Commitment

Anyone may freely implement, extend, or build compatible servers and clients for this specification under the Apache License, Version 2.0, without royalties or proprietary lock-in.
