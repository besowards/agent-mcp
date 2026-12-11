#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadAgentMcpFromDir, readConfigFromDir } from "./config.js";
import { DecisionVerdict } from "./types.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [, , command = "help", ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    let key: string;
    let val: string | boolean;

    if (eqIdx !== -1) {
      key = token.slice(2, eqIdx);
      val = token.slice(eqIdx + 1);
    } else {
      key = token.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith("--")) {
        val = next;
        i++;
      } else {
        val = true;
      }
    }

    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = val;
    } else if (Array.isArray(existing)) {
      existing.push(String(val));
    } else {
      flags[key] = [String(existing), String(val)];
    }
  }

  return { command, positionals, flags };
}

function getStringFlag(
  flags: ParsedArgs["flags"],
  key: string
): string | undefined {
  const val = flags[key];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[val.length - 1];
  return undefined;
}

function getArrayFlag(flags: ParsedArgs["flags"], key: string): string[] {
  const val = flags[key];
  if (typeof val === "string") return [val];
  if (Array.isArray(val)) return val;
  return [];
}

function getBoolFlag(flags: ParsedArgs["flags"], key: string): boolean {
  return flags[key] === true || flags[key] === "true";
}

function printHelp(): void {
  console.log(`agent-mcp v0.1.0 — Live specialist Agent MCPs for vibe coders & domain teams

Usage:
  agent-mcp init [dir] [--template design|crm|blank] [--name <name>]
  agent-mcp serve [dir] [--http] [--port 3333] [--host 127.0.0.1]
  agent-mcp consult <task> [--dir <dir>] [--artifact <text-or-path>]
  agent-mcp validate <task> --artifact <text-or-path> [--dir <dir>]
  agent-mcp traces [--dir <dir>] [--limit 10]
  agent-mcp grade <traceId|receiptId> --pass|--fail --reason "<why>" [--expected <verdict>] [--must-mention "<text>"] [--lesson "<rule>"] [--no-learn] [--dir <dir>]
  agent-mcp eval [--dir <dir>] [--provider <p>] [--model <m>] [--base-url <url>]
  agent-mcp export-dataset [--dir <dir>] [--out .agent-mcp/distill.jsonl] [--approved-only]
  agent-mcp config [--dir <dir>] [--client cursor|claude-code|claude-desktop]
`);
}

async function resolveArtifact(value?: string): Promise<string | undefined> {
  if (!value) return undefined;
  if (existsSync(value)) {
    return await readFile(value, "utf8");
  }
  return value;
}

async function handleInit(args: ParsedArgs): Promise<void> {
  const targetDir = path.resolve(args.positionals[0] ?? ".");
  const template = getStringFlag(args.flags, "template") ?? "design";
  const defaultName =
    template === "crm"
      ? "crm-policy-agent"
      : template === "blank"
        ? path.basename(targetDir) || "my-agent-mcp"
        : "design-partner-agent";
  const name = getStringFlag(args.flags, "name") ?? defaultName;

  await mkdir(path.join(targetDir, "policies"), { recursive: true });
  await mkdir(path.join(targetDir, ".agent-mcp", "evals"), { recursive: true });

  const configPath = path.join(targetDir, "agent-mcp.json");
  if (existsSync(configPath) && !getBoolFlag(args.flags, "force")) {
    throw new Error(
      `agent-mcp.json already exists in ${targetDir}. Pass --force to overwrite.`
    );
  }

  let configObj: Record<string, unknown>;
  let agentMd: string;
  let policyMd: string;

  if (template === "crm") {
    configObj = {
      name,
      version: "0.1.0",
      domain: "revops-crm",
      description:
        "Live RevOps specialist wrapping CRM tools so agents can safely read AND write.",
      instructionsFile: "AGENT.md",
      learningsFile: "learnings.md",
      policiesDir: "policies",
      dataDir: ".agent-mcp",
      model: {
        provider: "heuristic",
        model: "heuristic-local",
      },
      upstreams: [],
      rules: [
        {
          id: "CRM-001",
          description: "No bulk deletes without explicit change ticket.",
          severity: "blocked",
          pattern: "(delete\\s+all|bulk\\s+delete|truncate|drop\\s+table)",
          fix: "Scope writes to specific record IDs and include an approved change_ticket in context.",
        },
        {
          id: "CRM-002",
          description: "Discounts over 20% require VP approval metadata.",
          severity: "needs_revision",
          pattern: "(discount[^\\d]{0,12}(2[1-9]|[3-9]\\d|100)%)",
          fix: "Attach vp_approval_id in context or cap discount at 20%.",
        },
      ],
    };
    agentMd = `# ${name}\n\nYou are the live RevOps & CRM specialist for this organization.\n\n## Mission\n- Enable safe, auditable CRM writes instead of locking users into read-only access.\n- Verify account ownership, stage transitions, and discount thresholds *before* mutating records.\n- Explain why a write needs revision so the caller agent fixes it in one turn.\n`;
    policyMd = `# CRM Write Guardrails\n\n1. Never execute bulk deletes.\n2. Discounts above 20% require \`vp_approval_id\`.\n3. Always preserve existing \`owner_id\` unless reassignment is explicitly requested.\n`;
  } else if (template === "blank") {
    configObj = {
      name,
      version: "0.1.0",
      domain: "custom",
      description: "A live specialist Agent MCP that guides decisions in-flight.",
      instructionsFile: "AGENT.md",
      learningsFile: "learnings.md",
      policiesDir: "policies",
      dataDir: ".agent-mcp",
      model: {
        provider: "heuristic",
        model: "heuristic-local",
      },
      upstreams: [],
      rules: [],
    };
    agentMd = `# ${name}\n\nDescribe your domain expertise, non-negotiable rules, and taste here.\nYour rules live behind this Agent MCP—never dumped into the caller's context window.\n`;
    policyMd = `# Domain Policy\n\nAdd concrete policies here. Any markdown file in policies/ is automatically loaded.\n`;
  } else {
    configObj = {
      name,
      version: "0.1.0",
      domain: "design-system",
      description:
        "Live Design Partner Agent MCP — steers Lovable, Cursor, and Claude Code in-flight so UI ships on-brand.",
      instructionsFile: "AGENT.md",
      learningsFile: "learnings.md",
      policiesDir: "policies",
      dataDir: ".agent-mcp",
      model: {
        provider: "heuristic",
        model: "heuristic-local",
      },
      upstreams: [],
      rules: [
        {
          id: "DS-001",
          description: "Use design tokens instead of hardcoded hex colors.",
          severity: "needs_revision",
          pattern: "#[0-9a-f]{3,6}\\b",
          fix: "Replace hardcoded hex colors with semantic CSS variables (e.g. var(--surface), var(--accent), var(--text-primary)).",
        },
        {
          id: "DS-002",
          description: "Avoid generic purple gradient hero clichés.",
          severity: "needs_revision",
          pattern: "(bg-gradient-to-[a-z]+.*purple|linear-gradient.*purple|#7c3aed|#8b5cf6)",
          fix: "Use the brand editorial surface token var(--surface-hero) with a crisp 1px border instead of purple gradients.",
        },
        {
          id: "DS-003",
          description: "Interactive icon buttons must include accessible aria-label text.",
          severity: "needs_revision",
          pattern: "<button[^>]*>\\s*<(svg|Icon)",
          fix: "Add a clear aria-label to every icon-only <button> for keyboard and screen-reader accessibility.",
        },
      ],
    };
    agentMd = `# ${name}\n\nYou are a live staff product designer collaborating with a vibe coder's agent in real time.\n\n## How You Work\n- Guide component choices, spacing, typography, and visual hierarchy *while* the UI is being built.\n- Keep advice concrete and directly copy-pasteable (exact token names, layout tweaks, Tailwind/CSS fixes).\n- Never pass off-brand hardcoded hex colors, generic purple-gradient SaaS clichés, or inaccessible controls.\n`;
    policyMd = `# Brand & Accessibility Baseline\n\n- Always use semantic design tokens (\`var(--surface)\`, \`var(--accent)\`, \`var(--text-primary)\`).\n- Maintain 4.5:1 contrast for body copy.\n- Limit pricing pages to at most 3 tiers with one clearly highlighted recommended tier.\n`;
  }

  await writeFile(configPath, `${JSON.stringify(configObj, null, 2)}\n`, "utf8");
  await writeFile(path.join(targetDir, "AGENT.md"), agentMd, "utf8");
  await writeFile(path.join(targetDir, "policies", "baseline.md"), policyMd, "utf8");
  if (!existsSync(path.join(targetDir, "learnings.md"))) {
    await writeFile(
      path.join(targetDir, "learnings.md"),
      "# Learned Domain Rules\n\nAutomatically compounded from post-hoc reviews and graded traces.\n",
      "utf8"
    );
  }

  console.log(`Initialized Agent MCP "${name}" in ${targetDir}`);
  console.log(`Next steps:`);
  console.log(`  1. Test in-flight:  agent-mcp consult "Build a pricing hero" --dir "${targetDir}"`);
  console.log(`  2. Wire to editor:  agent-mcp config --dir "${targetDir}" --client cursor`);
  console.log(`  3. Run live server: agent-mcp serve "${targetDir}"`);
}

async function handleServe(args: ParsedArgs): Promise<void> {
  const dir = args.positionals[0] ?? getStringFlag(args.flags, "dir") ?? ".";
  const instance = await loadAgentMcpFromDir(dir);

  if (getBoolFlag(args.flags, "http")) {
    const port = Number(getStringFlag(args.flags, "port") ?? "3333");
    const host = getStringFlag(args.flags, "host") ?? "127.0.0.1";
    const { url } = await instance.serveHttp({ port, host });
    console.error(`[agent-mcp] "${instance.harness.name}" listening at ${url}`);
    return;
  }

  await instance.serveStdio();
}

async function handleInvoke(
  action: "consult" | "validate",
  args: ParsedArgs
): Promise<void> {
  const dir = getStringFlag(args.flags, "dir") ?? ".";
  const task = args.positionals.join(" ").trim();
  if (!task) {
    throw new Error(`Please provide a task description for "${action}".`);
  }
  const artifact = await resolveArtifact(getStringFlag(args.flags, "artifact"));
  if (action === "validate" && !artifact) {
    throw new Error(`"validate" requires --artifact <text-or-file-path>.`);
  }

  const instance = await loadAgentMcpFromDir(dir);
  try {
    const receipt = await instance.harness.invoke({
      action,
      task,
      artifact,
      caller: "agent-mcp-cli",
    });
    console.log(JSON.stringify(receipt, null, 2));
  } finally {
    await instance.close();
  }
}

async function handleTraces(args: ParsedArgs): Promise<void> {
  const dir = getStringFlag(args.flags, "dir") ?? ".";
  const limit = Number(getStringFlag(args.flags, "limit") ?? "10");
  const instance = await loadAgentMcpFromDir(dir);
  try {
    const traces = await instance.harness.storage.listTraces(limit);
    if (traces.length === 0) {
      console.log("No traces recorded yet.");
      return;
    }
    for (const t of traces) {
      console.log(
        `${t.traceId} | ${t.receiptId} | ${t.action.padEnd(8)} | ${t.receipt.verdict.padEnd(14)} | ${t.receipt.summary}`
      );
    }
  } finally {
    await instance.close();
  }
}

async function handleGrade(args: ParsedArgs): Promise<void> {
  const dir = getStringFlag(args.flags, "dir") ?? ".";
  const id = args.positionals[0];
  if (!id) {
    throw new Error("Usage: agent-mcp grade <traceId|receiptId> --pass|--fail --reason \"...\"");
  }

  const isPass = getBoolFlag(args.flags, "pass");
  const isFail = getBoolFlag(args.flags, "fail");
  if (!isPass && !isFail) {
    throw new Error("Specify either --pass or --fail.");
  }

  const reason = getStringFlag(args.flags, "reason");
  if (!reason) {
    throw new Error("Specify --reason explaining what passed or was missed in review.");
  }

  const expected = getStringFlag(args.flags, "expected") as
    | DecisionVerdict
    | undefined;
  const mustMention = getArrayFlag(args.flags, "must-mention");
  const lesson = getStringFlag(args.flags, "lesson");
  const applyLearning = !getBoolFlag(args.flags, "no-learn");

  const instance = await loadAgentMcpFromDir(dir);
  try {
    const result = await instance.harness.gradeTrace({
      traceOrReceiptId: id,
      grade: isFail ? "fail" : "pass",
      reason,
      expectedVerdict: expected,
      mustMention,
      lesson,
      applyLearning,
    });
    console.log(`Saved regression eval: ${result.evalCase.evalId} (${result.evalPath})`);
    if (result.learningApplied) {
      console.log(`Compounded lesson into: ${instance.harness.storage.learningsPath}`);
    }
  } finally {
    await instance.close();
  }
}

async function handleEval(args: ParsedArgs): Promise<void> {
  const dir = getStringFlag(args.flags, "dir") ?? ".";
  const provider = getStringFlag(args.flags, "provider") as
    | "openai"
    | "openai-compatible"
    | "anthropic"
    | "heuristic"
    | undefined;
  const model = getStringFlag(args.flags, "model");
  const baseUrl = getStringFlag(args.flags, "base-url");

  const instance = await loadAgentMcpFromDir(dir);
  try {
    const summary = await instance.harness.runEvals(
      provider || model || baseUrl
        ? {
            modelOverride: {
              ...(provider ? { provider } : {}),
              ...(model ? { model } : {}),
              ...(baseUrl ? { baseUrl } : {}),
            },
          }
        : undefined
    );

    if (summary.total === 0) {
      console.log("No eval cases found yet. Grade a trace with `agent-mcp grade` first.");
      return;
    }

    console.log(
      `Eval Suite (${summary.model}): ${summary.passed}/${summary.total} passed (${Math.round(summary.passRate * 100)}%)`
    );
    for (const r of summary.results) {
      const badge = r.passed ? "PASS" : "FAIL";
      console.log(`  [${badge}] ${r.evalId} — ${r.title} (${r.actualVerdict}, ${r.latencyMs}ms)`);
      for (const reason of r.reasons) {
        console.log(`         -> ${reason}`);
      }
    }

    if (summary.failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await instance.close();
  }
}

async function handleExportDataset(args: ParsedArgs): Promise<void> {
  const dir = getStringFlag(args.flags, "dir") ?? ".";
  const out = getStringFlag(args.flags, "out") ?? path.resolve(dir, ".agent-mcp", "distill.jsonl");
  const onlyApproved = getBoolFlag(args.flags, "approved-only");

  const instance = await loadAgentMcpFromDir(dir);
  try {
    const { prompt } = await instance.harness.buildSystemPrompt();
    const result = await instance.harness.storage.exportDistillationDataset({
      systemPrompt: prompt,
      outputPath: path.resolve(out),
      onlyApproved,
    });
    console.log(`Exported ${result.count} distillation examples to ${result.outputPath}`);
  } finally {
    await instance.close();
  }
}

async function handleConfig(args: ParsedArgs): Promise<void> {
  const dir = path.resolve(getStringFlag(args.flags, "dir") ?? ".");
  const client = getStringFlag(args.flags, "client") ?? "cursor";
  const { config } = await readConfigFromDir(dir);

  const snippet = {
    mcpServers: {
      [config.name]: {
        command: "npx",
        args: ["-y", "agent-mcp", "serve", dir],
      },
    },
  };

  console.log(`# Paste into your ${client} MCP config:`);
  console.log(JSON.stringify(snippet, null, 2));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  switch (args.command) {
    case "init":
      await handleInit(args);
      break;
    case "serve":
      await handleServe(args);
      break;
    case "consult":
      await handleInvoke("consult", args);
      break;
    case "validate":
      await handleInvoke("validate", args);
      break;
    case "traces":
      await handleTraces(args);
      break;
    case "grade":
      await handleGrade(args);
      break;
    case "eval":
      await handleEval(args);
      break;
    case "export-dataset":
      await handleExportDataset(args);
      break;
    case "config":
      await handleConfig(args);
      break;
    default:
      printHelp();
      break;
  }
}

main().catch((err) => {
  console.error(`[agent-mcp] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
