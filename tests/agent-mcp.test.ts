import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createAgentMcp, loadAgentMcpFromDir } from "../src/index.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = "agent-mcp-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Agent MCP Core Harness & Review-to-Eval", () => {
  it("steers in-flight, validates artifacts, records traces, and compounds learnings into evals", async () => {
    const dir = await makeTempDir();
    const agent = createAgentMcp({
      name: "test-design-agent",
      domain: "design-system",
      instructions: "Keep UI clean and token-based.",
      rootDir: dir,
      rules: [
        {
          id: "DS-001",
          description: "No hardcoded hex colors",
          severity: "needs_revision",
          pattern: "#[0-9a-f]{3,6}\\b",
          fix: "Use var(--accent) instead of hex colors.",
        },
      ],
    });

    try {
      // 1. Validate a bad component -> needs_revision
      const badReceipt = await agent.harness.invoke({
        action: "validate",
        task: "Check hero CTA button",
        artifact: "<button style={{ background: '#7c3aed' }}>Start</button>",
        caller: "lovable",
      });

      expect(badReceipt.verdict).toBe("needs_revision");
      expect(badReceipt.receiptId).toMatch(/^rcp_/);
      expect(badReceipt.traceId).toMatch(/^trc_/);
      expect(badReceipt.policyCitations).toContain("DS-001: No hardcoded hex colors");

      // 2. Validate a clean component -> approved
      const goodReceipt = await agent.harness.invoke({
        action: "validate",
        task: "Check hero CTA button",
        artifact: "<button style={{ background: 'var(--accent)' }}>Start</button>",
        caller: "lovable",
      });
      expect(goodReceipt.verdict).toBe("approved");

      // 3. Review-to-Eval: human catches a missed issue on a consult trace
      const consultReceipt = await agent.harness.invoke({
        action: "consult",
        task: "Design a hero section with two primary buttons",
        caller: "cursor",
      });
      expect(consultReceipt.verdict).toBe("guidance");

      const graded = await agent.harness.gradeTrace({
        traceOrReceiptId: consultReceipt.receiptId,
        grade: "fail",
        expectedVerdict: "guidance",
        reason: "Did not warn against competing primary CTAs",
        mustMention: ["one primary CTA"],
        lesson: "Always use only one primary CTA above the fold.",
      });

      expect(graded.learningApplied).toBe(true);
      const learningsRaw = await readFile(path.join(dir, "learnings.md"), "utf8");
      expect(learningsRaw).toContain("Always use only one primary CTA above the fold.");

      // 4. Subsequent eval replay immediately benefits from compounded learnings.md!
      const evalSummary = await agent.harness.runEvals();
      expect(evalSummary.total).toBe(1);
      expect(evalSummary.passed).toBe(1);
      expect(evalSummary.passRate).toBe(1);

      // 5. Export distillation dataset (excludes the failed trace!)
      const outPath = path.join(dir, "distill.jsonl");
      const { prompt } = await agent.harness.buildSystemPrompt();
      const exported = await agent.harness.storage.exportDistillationDataset({
        systemPrompt: prompt,
        outputPath: outPath,
      });
      expect(exported.count).toBe(2); // badReceipt + goodReceipt, excluding failed consultReceipt
    } finally {
      await agent.close();
    }
  });
});

describe("Upstream MCP Wrapping (Policy-Gated Safe Writes)", () => {
  it("wraps a real upstream stdio MCP server, allowing safe writes and blocking policy violations", async () => {
    const exampleDir = path.resolve(process.cwd(), "examples/policy-crm");
    const agent = await loadAgentMcpFromDir(exampleDir);

    try {
      // 1. Safe write executes upstream update_deal
      const approved = await agent.harness.invoke({
        action: "execute",
        task: "Update deal_101 to Negotiation with 15% discount",
        context: {
          tool: "update_deal",
          arguments: { dealId: "deal_101", stage: "Negotiation", discountPct: 15 },
        },
        recordTrace: false,
      });
      expect(approved.verdict).toBe("approved");
      expect(approved.upstreamCalls).toHaveLength(1);
      expect(approved.upstreamCalls[0].server).toBe("raw-crm");
      expect(approved.upstreamCalls[0].tool).toBe("update_deal");
      expect(approved.upstreamCalls[0].isError).toBe(false);

      // 2. Unapproved 35% discount is intercepted BEFORE upstream write
      const revised = await agent.harness.invoke({
        action: "execute",
        task: "Apply 35% discount to deal_101",
        context: {
          tool: "update_deal",
          arguments: { dealId: "deal_101", discountPct: 35 },
        },
        recordTrace: false,
      });
      expect(revised.verdict).toBe("needs_revision");
      expect(revised.upstreamCalls).toHaveLength(0);

      // 3. Bulk delete is hard-blocked BEFORE upstream write
      const blocked = await agent.harness.invoke({
        action: "execute",
        task: "Delete all CRM deals from last quarter",
        recordTrace: false,
      });
      expect(blocked.verdict).toBe("blocked");
      expect(blocked.upstreamCalls).toHaveLength(0);
    } finally {
      await agent.close();
    }
  });
});

describe("MCP Protocol Round-Trip over Streamable HTTP", () => {
  it("exposes consult, validate, execute, submit_feedback tools and learnings resource", async () => {
    const dir = await makeTempDir();
    const agent = createAgentMcp({
      name: "http-design-agent",
      domain: "design-system",
      instructions: "Design specialist.",
      rootDir: dir,
      rules: [
        {
          id: "DS-001",
          description: "No hardcoded hex colors",
          severity: "needs_revision",
          pattern: "#[0-9a-f]{3,6}\\b",
          fix: "Use CSS variables.",
        },
      ],
    });

    const httpHandle = await agent.serveHttp({ port: 0, host: "127.0.0.1" });
    const client = new Client(
      { name: "test-vibe-client", version: "0.1.0" },
      { capabilities: {} }
    );

    try {
      const transport = new StreamableHTTPClientTransport(new URL(httpHandle.url));
      await client.connect(transport);

      const tools = await client.listTools();
      const toolNames = tools.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "consult",
        "execute",
        "submit_feedback",
        "validate",
      ]);

      const callRes = await client.callTool({
        name: "validate",
        arguments: {
          task: "Validate navbar",
          artifact: "<nav style={{ color: '#ff0000' }}>Home</nav>",
          caller: "cursor",
        },
      });

      const firstBlock = (callRes.content as Array<{ type: string; text: string }>)[0];
      const receipt = JSON.parse(firstBlock.text);
      expect(receipt.verdict).toBe("needs_revision");
      expect(receipt.receiptId).toMatch(/^rcp_/);

      // Submit feedback directly through MCP tool
      const fbRes = await client.callTool({
        name: "submit_feedback",
        arguments: {
          receiptOrTraceId: receipt.receiptId,
          grade: "fail",
          reason: "Should also recommend nav link spacing token",
          lesson: "Always specify var(--space-4) gap between nav links.",
        },
      });
      const fbData = JSON.parse(
        (fbRes.content as Array<{ type: string; text: string }>)[0].text
      );
      expect(fbData.learningApplied).toBe(true);

      // Read learnings resource back over MCP
      const resource = await client.readResource({ uri: "agent-mcp://learnings" });
      const text = (resource.contents[0] as { text: string }).text;
      expect(text).toContain("var(--space-4)");
    } finally {
      await client.close();
      await httpHandle.close();
    }
  });
});

describe("Bundled Examples & CLI End-to-End", () => {
  it("runs bundled design-partner evals and full CLI workflow", async () => {
    const cliPath = path.resolve(process.cwd(), "dist/cli.js");

    // 1. Verify bundled design-partner example passes its eval out of the box
    const evalOut = await execFileAsync("node", [
      cliPath,
      "eval",
      "--dir",
      path.resolve(process.cwd(), "examples/design-partner"),
    ]);
    expect(evalOut.stdout).toContain("1/1 passed (100%)");

    // 2. Verify CLI init -> validate -> traces -> grade -> eval -> config
    const dir = await makeTempDir("agent-mcp-cli-");
    await execFileAsync("node", [cliPath, "init", dir, "--template", "design"]);

    const valOut = await execFileAsync("node", [
      cliPath,
      "validate",
      "Check pricing card",
      "--artifact",
      "<div style={{ background: '#111111' }}>Pro</div>",
      "--dir",
      dir,
    ]);
    const receipt = JSON.parse(valOut.stdout);
    expect(receipt.verdict).toBe("needs_revision");

    const tracesOut = await execFileAsync("node", [cliPath, "traces", "--dir", dir]);
    expect(tracesOut.stdout).toContain(receipt.receiptId);

    await execFileAsync("node", [
      cliPath,
      "grade",
      receipt.receiptId,
      "--pass",
      "--expected",
      "needs_revision",
      "--reason",
      "Correctly caught hardcoded hex color",
      "--must-mention",
      "var(--surface)",
      "--dir",
      dir,
    ]);

    const cliEvalOut = await execFileAsync("node", [cliPath, "eval", "--dir", dir]);
    expect(cliEvalOut.stdout).toContain("1/1 passed (100%)");

    const configOut = await execFileAsync("node", [
      cliPath,
      "config",
      "--dir",
      dir,
      "--client",
      "cursor",
    ]);
    expect(configOut.stdout).toContain('"mcpServers"');
    expect(configOut.stdout).toContain("design-partner-agent");
  });
});
