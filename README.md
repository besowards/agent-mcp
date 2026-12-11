# Agent MCP

**Stop shipping bloated static `SKILL.md` files. Give vibe coders a live specialist agent over MCP.**

[![CI](https://github.com/besowards/agent-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/besowards/agent-mcp/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![Spec Version](https://img.shields.io/badge/Spec-v0.1.0-green.svg)](./SPEC.md)

---

## Why Agent MCP Exists

Every team building with Cursor, Claude Code, Lovable, or Windsurf hits the **Static Skill Ouroboros**:

1. Domain teams (Design, RevOps, Security, Legal) spend weeks cramming rules into a giant static `SKILL.md` or rules doc.
2. A vibe coder builds an app anyway. Their agent ignores half the bloated skill, uses raw MCP tools incorrectly, or hits an edge case.
3. The domain team grades the finished product **after it ships**, lists 12 things that went wrong, and goes back to patch the static skill file. Repeat forever.

**Agent MCP flips the architecture:** instead of calling a dumb CRUD tool directly—or stuffing a 40-page skill into the caller's context window—your agent talks to a **live specialist agent wrapping that tool over standard MCP**.

```mermaid
flowchart LR
    U["Vibe Coder's Agent<br/>(Cursor / Claude Code / Lovable)"] -->|"consult / validate / execute"| A["Agent MCP Server<br/>(Live Domain Specialist)"]
    A -->|"Policy-Gated Calls"| T["Upstream MCP / Tools<br/>(Figma, Salesforce, Stripe, Local APIs)"]
    A -->|"Decision Receipt + Trace"| L[".agent-mcp/traces/*.jsonl"]
    H["Human Post-Hoc Catch<br/>(agent-mcp grade)"] -->|"Review-to-Eval"| E[".agent-mcp/evals/*.json<br/>+ learnings.md"]
    E -->|"Compounds Live"| A
```

- **Influence decisions *in-flight***: Your Design team gives Lovable/Cursor a live **Design Partner Agent MCP** instead of a static doc—so spacing, tokens, and hierarchy are shaped *while* the page is being built.
- **Unlock safe writes instead of read-only lockdown**: Your RevOps team wraps Salesforce/CRM MCP behind a **Policy Agent MCP** that enforces rules before mutating records.
- **Every missed catch compounds for everyone**: When a human still spots an issue at the end, one command (`agent-mcp grade`) turns that pass/fail review into a **permanent regression eval + live learning** that improves decisions for every future user—and exports clean JSONL datasets to distill into fast, cheap small models.

---

## 60-Second Quickstart (No API Key Needed to Try)

```bash
# 1. Create a live Design Partner Agent MCP (or --template crm / blank)
npx agent-mcp init my-design-agent --template design

# 2. Test an in-flight consultation from your terminal
npx agent-mcp consult "Build a SaaS pricing hero with two primary CTA buttons" --dir my-design-agent

# 3. Validate a draft component before shipping
npx agent-mcp validate "Pricing CTA button" \
  --artifact "<button style={{ background: '#7c3aed' }}>Upgrade</button>" \
  --dir my-design-agent

# 4. Print the copy-paste MCP config for Cursor, Claude Code, or Claude Desktop
npx agent-mcp config --dir my-design-agent --client cursor
```

### Wire Any Model (Frontier OR Local Small Models)
By default, `init` uses the zero-key `heuristic-local` provider so you can test deterministic rules and evals immediately. Switch `agent-mcp.json` to any frontier or local small model in 3 lines:

```json
{
  "model": {
    "provider": "openai-compatible",
    "model": "gpt-4.1-mini",
    "baseUrl": "https://api.openai.com/v1",
    "apiKeyEnv": "OPENAI_API_KEY"
  }
}
```
Works with **OpenAI**, **Anthropic** (`"provider": "anthropic"`), **OpenRouter**, **Ollama** (`http://localhost:11434/v1`), and **vLLM**.

---

## Wrap *Any* Existing MCP Server

Point `upstreams` in `agent-mcp.json` at any existing stdio or HTTP MCP server (Figma MCP, Supabase MCP, GitHub MCP, Salesforce MCP). Your specialist agent connects to it, discovers its tools, and mediates calls safely behind `execute`:

```json
{
  "name": "crm-policy-agent",
  "domain": "revops-crm",
  "upstreams": [
    {
      "name": "raw-crm",
      "transport": "stdio",
      "command": "node",
      "args": ["mock-crm-mcp.mjs"],
      "cwd": "."
    }
  ]
}
```

See the full working upstream wrapper in [`examples/policy-crm`](./examples/policy-crm) and the live designer example in [`examples/design-partner`](./examples/design-partner).

---

## The Review-to-Eval Compounding Loop

When something slips past in-flight review and a human catches it afterward, turn that review directly into an eval + live rule:

```bash
# 1. See recent traces and receipt IDs
npx agent-mcp traces --dir examples/design-partner

# 2. Grade a missed catch — creates a regression eval AND updates learnings.md
npx agent-mcp grade rcp_... \
  --fail \
  --expected needs_revision \
  --reason "Missed unlabelled icon-only close button" \
  --must-mention "aria-label" \
  --lesson "Every icon-only button must include an explicit aria-label." \
  --dir examples/design-partner

# 3. Replay all evals (even test a cheaper/smaller model against your eval suite!)
npx agent-mcp eval --dir examples/design-partner

# 4. Export verified traces as OpenAI-chat JSONL for small-model post-training
npx agent-mcp export-dataset --dir examples/design-partner --out .agent-mcp/distill.jsonl
```

---

## Programmatic TypeScript SDK

Build custom Agent MCPs with local tools in ~25 lines of TypeScript:

```ts
import { createAgentMcp } from "agent-mcp";

const agent = createAgentMcp({
  name: "figma-design-partner",
  domain: "design-system",
  instructions: "Steer vibe coders toward semantic CSS tokens and clean hierarchy.",
  model: {
    provider: "anthropic",
    model: "claude-sonnet-4-20250514",
  },
  tools: [
    {
      name: "lookup_token",
      description: "Look up an approved semantic design token",
      inputSchema: {
        type: "object",
        properties: { role: { type: "string" } },
        required: ["role"],
      },
      execute: ({ role }) => ({ token: `var(--${role})` }),
    },
  ],
});

// Run over stdio (Cursor / Claude Code) or Streamable HTTP (Lovable / remote web agents)
await agent.serveStdio();
// Or: await agent.serveHttp({ port: 3333 });
```

---

## Included Open Specification & Schemas

- [`SPEC.md`](./SPEC.md) — **Agent MCP v0.1.0 Open Specification** (`consult`, `validate`, `execute`, `submit_feedback`, Decision Receipts, Review-to-Eval).
- [`schemas/decision-receipt.schema.json`](./schemas/decision-receipt.schema.json)
- [`schemas/eval-case.schema.json`](./schemas/eval-case.schema.json)
- [`schemas/trace.schema.json`](./schemas/trace.schema.json)

---

## Prior Art & Acknowledgments

Agent MCP builds on the open **Model Context Protocol (MCP)** ecosystem (Anthropic / Linux Foundation AAIF), including MCP server-initiated sampling, earlier agent-as-MCP-server demonstrations (such as LastMile AI's `mcp-agent` server examples), and MCP gateway architectures. Our focus is the **in-flight co-decisioning contract, Decision Receipts, and self-reinforcing Review-to-Eval harness** for vibe coders and domain teams.

## License

Licensed under the **Apache License, Version 2.0**. See [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE).  
Contributions welcome — see [`CONTRIBUTING.md`](./CONTRIBUTING.md).
