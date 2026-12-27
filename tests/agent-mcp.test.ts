import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentMcpHarness, createAgentMcp, loadAgentMcpFromDir } from "../src/index.js";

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
    const harness = new AgentMcpHarness({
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
      const badReceipt = await harness.invoke({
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
      const goodReceipt = await harness.invoke({
        action: "validate",
        task: "Check hero CTA button",
        artifact: "<button style={{ background: 'var(--accent)' }}>Start</button>",
        caller: "lovable",
      });
      expect(goodReceipt.verdict).toBe("approved");

      // 3. Review-to-Eval: human catches a missed issue on a consult trace
      const consultReceipt = await harness.invoke({
        action: "consult",
        task: "Design a hero section with two primary buttons",
        caller: "cursor",
      });
      expect(consultReceipt.verdict).toBe("guidance");

      const graded = await harness.gradeTrace({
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
      const evalSummary = await harness.runEvals();
      expect(evalSummary.total).toBe(1);
      expect(evalSummary.passed).toBe(1);
      expect(evalSummary.passRate).toBe(1);

      // 5. Export distillation dataset (excludes the failed trace!)
      const outPath = path.join(dir, "distill.jsonl");
      const { prompt } = await harness.buildSystemPrompt();
      const exported = await harness.storage.exportDistillationDataset({
        systemPrompt: prompt,
        outputPath: outPath,
      });
      expect(exported.count).toBe(2); // badReceipt + goodReceipt, excluding failed consultReceipt
    } finally {
      await harness.close();
    }
  });

  const options = { name: "test", instructions: "Review." };
  const validate = { action: "validate", task: "Check" } as const;
  const execute = { action: "execute", task: "Save", context: { tool: "save", arguments: { n: 1 } } } as const;
  const tool = { name: "save", description: "Save", inputSchema: { type: "object" } };

  describe.each([
    ["openai-compatible", "OpenAI-compatible"],
    ["anthropic", "Anthropic"],
  ] as const)("%s requests", (provider, label) => {
    const model = { provider, apiKeyEnv: "UNUSED_TEST_KEY" };
    async function invoke(signal?: AbortSignal) {
      const h = new AgentMcpHarness({ ...options, model, rootDir: await makeTempDir() });
      return h.invoke({ ...validate, signal });
    }
    afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

    it("reports only the status and cancels the error body", async () => {
      const res = new Response("x".repeat(1_048_576), { status: 503 });
      const cancel = vi.spyOn(res.body!, "cancel");
      vi.spyOn(globalThis, "fetch").mockResolvedValue(res);
      const error = await invoke().catch((e: Error) => e);
      expect(cancel).toHaveBeenCalledOnce();
      expect(error).toMatchObject({ message: `${label} request failed (503)` });
    });

    it("forwards the caller's cancellation to fetch", async () => {
      const caller = new AbortController();
      const reason = new Error("cancelled");
      const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
        caller.abort(reason);
        init?.signal?.throwIfAborted();
        return Response.json({});
      });
      await expect(invoke(caller.signal)).rejects.toBe(reason);
      expect(request.mock.calls[0][1]?.signal?.reason).toBe(reason);
    });

    it("keeps the deadline active through the response body", async () => {
      vi.useFakeTimers();
      const res = new Response();
      const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(res);
      res.json = async () => {
        vi.advanceTimersByTime(60_000);
        request.mock.calls[0][1]?.signal?.throwIfAborted();
        return {};
      };
      await expect(invoke()).rejects.toMatchObject({ name: "TimeoutError" });
    });
  });

  it("finds the newest valid duplicate beyond 1,000 traces across UTF-8 blocks", async () => {
    const h = new AgentMcpHarness({ ...options, rootDir: await makeTempDir() });
    const receipt = await h.invoke(validate);
    const [row] = await h.storage.listTraces();
    const task = "🎨界".repeat(25_000);
    const newer = JSON.stringify({ ...row, input: { task } });
    const filler = JSON.stringify({ ...row, traceId: "other", receiptId: "other" });
    const file = path.join(h.storage.tracesDir, "9999-12-31.jsonl");
    await writeFile(file, [
      newer, ...Array(1000).fill(filler), JSON.stringify({ traceId: row.traceId }),
      newer.slice(0, 100), "not JSON", JSON.stringify({ ...row, traceId: "last", receiptId: "other" }),
    ].join("\n"));
    for (const id of [receipt.traceId, receipt.receiptId]) {
      expect((await h.storage.findTrace(id))?.input.task).toBe(task);
    }
    expect((await h.storage.findTrace("other"))?.traceId).toBe("last");
    expect(await h.storage.listTraces(1)).toEqual([await h.storage.findTrace("last")]);
    expect(await h.storage.findTrace("missing")).toBeUndefined();
  });

  it("fails a changed passing verdict and honors a specified replacement", async () => {
    const h = new AgentMcpHarness({ ...options, rootDir: await makeTempDir() });
    const { receiptId } = await h.invoke(validate);
    const grade = { traceOrReceiptId: receiptId, grade: "pass", reason: "Correct" } as const;
    await h.gradeTrace(grade);
    await h.gradeTrace({ ...grade, expectedVerdict: "blocked" });
    h.setProvider({ modelName: "stub", complete: async () => ({
      model: "stub", content: '{"verdict":"blocked"}', toolCalls: [],
    }) });
    const result = await h.runEvals();
    expect(result.passed).toBe(1);
    expect(result.results.find(r => !r.passed)?.expectedVerdict).toBe("approved");
  });

  it.each(["", "invalid", "{}", '{"verdict":"other"}', '{"verdict":"approved"', '{"verdict":"approved"}!'])(
    "blocks invalid provider output %j", async content => {
      const h = new AgentMcpHarness({ ...options, rootDir: await makeTempDir() });
      h.setProvider({ modelName: "stub", complete: async () => ({ model: "stub", content, toolCalls: [] }) });
      expect((await h.invoke(validate)).verdict).toBe("blocked");
    }
  );

  it("blocks unavailable tools, execution errors and step exhaustion", async () => {
    const rootDir = await makeTempDir();
    const save = vi.fn(() => { throw new Error("disk full"); });
    const tools = [{ ...tool, execute: save }];
    for (const config of [{}, { tools, maxSteps: 1 }, { tools }]) {
      const h = new AgentMcpHarness({ ...options, rootDir, ...config });
      expect((await h.invoke(execute)).verdict).toBe("blocked");
    }
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("replays recorded results without repeating writes and fails on missing evidence", async () => {
    const output = { saved: "data".repeat(150) };
    const save = vi.fn(() => output);
    const rootDir = await makeTempDir();
    const h = new AgentMcpHarness({ ...options, rootDir, tools: [{ ...tool, execute: save }] });
    const live = await h.invoke(execute);
    const { evalCase } = await h.gradeTrace({ traceOrReceiptId: live.traceId, grade: "pass", reason: "Saved" });
    const [result] = (await h.runEvals()).results;
    expect(result.passed).toBe(true);
    expect(result.receipt.output).toEqual(output);
    const offline = new AgentMcpHarness({ ...options, rootDir });
    expect((await offline.runEvals()).passed).toBe(1);
    evalCase.expectation.expectedVerdict = "blocked";
    evalCase.input.context = { tool: "save", arguments: { n: 2 } };
    await h.storage.saveEvalCase(evalCase);
    expect((await h.runEvals()).failed).toBe(1);
    await rm(h.storage.tracesDir, { recursive: true });
    const [missing] = (await h.runEvals()).results;
    expect(missing.passed).toBe(false);
    expect(missing.reasons.join()).toMatch(/unsupported replay/i);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a policy block from an unrecorded execution", async () => {
    const rootDir = await makeTempDir();
    const h = new AgentMcpHarness({ ...options, rootDir, rules: [
      { id: "hold", description: "Hold writes", severity: "blocked", pattern: "Save", fix: "Wait" },
    ] });
    const live = await h.invoke(execute);
    await h.gradeTrace({ traceOrReceiptId: live.traceId, grade: "pass", reason: "Hold" });
    expect((await h.runEvals()).passed).toBe(1);
    const changed = new AgentMcpHarness({ ...options, rootDir });
    expect((await changed.runEvals()).results[0].reasons.join()).toMatch(/unsupported replay/i);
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
