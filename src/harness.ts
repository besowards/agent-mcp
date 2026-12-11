import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentAction,
  AgentMcpOptions,
  DecisionReceipt,
  DecisionReceiptSchema,
  DecisionVerdict,
  EvalCase,
  EvalExpectation,
  ModelConfig,
  ModelConfigSchema,
  SPEC_VERSION,
  TokenUsage,
  TraceRecord,
  UpstreamToolCall,
} from "./types.js";
import { AgentMcpStorage } from "./storage.js";
import {
  createModelProvider,
  ModelProvider,
  ProviderMessage,
} from "./providers.js";
import { ToolRegistry } from "./upstream.js";

export interface InvokeInput {
  action: AgentAction;
  task: string;
  artifact?: string;
  context?: Record<string, unknown>;
  caller?: string;
  recordTrace?: boolean;
}

export interface GradeInput {
  traceOrReceiptId: string;
  grade: "pass" | "fail";
  reason: string;
  expectedVerdict?: DecisionVerdict;
  mustMention?: string[];
  mustNotMention?: string[];
  lesson?: string;
  title?: string;
  tags?: string[];
  applyLearning?: boolean;
}

export interface EvalCaseRunResult {
  evalId: string;
  title: string;
  passed: boolean;
  reasons: string[];
  actualVerdict: DecisionVerdict;
  expectedVerdict?: DecisionVerdict;
  latencyMs: number;
  model: string;
  receipt: DecisionReceipt;
}

export interface EvalSuiteSummary {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  model: string;
  results: EvalCaseRunResult[];
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export class AgentMcpHarness {
  readonly name: string;
  readonly version: string;
  readonly domain: string;
  readonly description: string;
  readonly storage: AgentMcpStorage;
  readonly registry: ToolRegistry;
  readonly modelConfig: ModelConfig;

  private readonly baseInstructions: string;
  private readonly instructionsPath?: string;
  private readonly policiesDir?: string;
  private readonly rules;
  private readonly maxSteps: number;
  private readonly upstreams;
  private provider: ModelProvider;
  private initialized = false;

  constructor(options: AgentMcpOptions) {
    const rootDir = options.rootDir ?? process.cwd();
    const dataDir = path.resolve(rootDir, options.dataDir ?? ".agent-mcp");
    const learningsPath = path.resolve(
      rootDir,
      options.learningsPath ?? "learnings.md"
    );

    this.name = options.name;
    this.version = options.version ?? "0.1.0";
    this.domain = options.domain ?? "general";
    this.description =
      options.description ??
      `Live ${options.name} specialist Agent MCP for in-flight co-decisioning and policy-gated actions.`;
    this.baseInstructions = options.instructions;
    this.instructionsPath = options.instructionsPath;
    this.policiesDir = options.policiesDir;
    this.rules = options.rules ?? [];
    this.maxSteps = options.maxSteps ?? 6;
    this.upstreams = options.upstreams ?? [];
    this.modelConfig = ModelConfigSchema.parse(options.model ?? {});
    this.storage = new AgentMcpStorage({ dataDir, learningsPath });
    this.registry = new ToolRegistry(options.tools ?? []);
    this.provider = createModelProvider(this.modelConfig, this.rules);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.storage.ensureDirs();
    if (this.upstreams.length > 0) {
      await this.registry.connectUpstreams(this.upstreams);
    }
    this.initialized = true;
  }

  async close(): Promise<void> {
    await this.registry.close();
  }

  setProvider(provider: ModelProvider): void {
    this.provider = provider;
  }

  private async readDynamicPolicies(): Promise<string> {
    if (!this.policiesDir || !existsSync(this.policiesDir)) return "";
    const files = (await readdir(this.policiesDir))
      .filter((f) => f.endsWith(".md") || f.endsWith(".txt"))
      .sort();
    const sections: string[] = [];
    for (const file of files) {
      const content = await readFile(path.join(this.policiesDir, file), "utf8");
      sections.push(`### Policy: ${file}\n${content.trim()}`);
    }
    return sections.join("\n\n");
  }

  async buildSystemPrompt(): Promise<{ prompt: string; learningsHash: string }> {
    let instructions = this.baseInstructions;
    if (this.instructionsPath && existsSync(this.instructionsPath)) {
      instructions = await readFile(this.instructionsPath, "utf8");
    }

    const policies = await this.readDynamicPolicies();
    const { content: learnings, hash: learningsHash } =
      await this.storage.readLearnings();

    const sections = [
      `You are "${this.name}", a live specialist Agent MCP for the "${this.domain}" domain.`,
      `Your job is to steer the caller's agent IN-FLIGHT while they are building or acting, enforce domain rules, and safely execute wrapped tools only when policy permits.`,
      `## Domain Constitution\n${instructions.trim()}`,
    ];

    if (policies) {
      sections.push(`## Domain Policies\n${policies}`);
    }

    if (learnings.trim()) {
      sections.push(
        `## Compounded Learnings (From Past Reviews & Evals — ALWAYS RESPECT)\n${learnings.trim()}`
      );
    }

    if (this.rules.length > 0) {
      const formattedRules = this.rules
        .map(
          (r) =>
            `- [${r.id}] (${r.severity}): ${r.description} -> Fix: ${r.fix}`
        )
        .join("\n");
      sections.push(`## Explicit Guardrails\n${formattedRules}`);
    }

    sections.push(
      [
        "## Required Output Format",
        "Respond with a single JSON object (no markdown commentary outside JSON) with this exact shape:",
        "{",
        '  "verdict": "approved" | "guidance" | "needs_revision" | "blocked",',
        '  "summary": "one crisp sentence summarizing your decision",',
        '  "guidance": ["actionable in-flight guidance bullets"],',
        '  "requiredChanges": ["concrete changes required before approval/execution"],',
        '  "policyCitations": ["rule IDs or policy sections applied"],',
        '  "output": "optional structured output from tool execution"',
        "}",
      ].join("\n")
    );

    return { prompt: sections.join("\n\n"), learningsHash };
  }

  async invoke(input: InvokeInput): Promise<DecisionReceipt> {
    await this.init();
    const start = Date.now();
    const traceId = `trc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const receiptId = `rcp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const { prompt: systemPrompt, learningsHash } = await this.buildSystemPrompt();
    const tools = input.action === "execute" ? this.registry.listToolSpecs() : [];

    const messages: ProviderMessage[] = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: JSON.stringify({
          action: input.action,
          task: input.task,
          artifact: input.artifact,
          context: input.context,
          caller: input.caller,
        }),
      },
    ];

    const upstreamCalls: UpstreamToolCall[] = [];
    let totalUsage: TokenUsage | undefined;
    let finalContent = "";
    let usedModel = this.provider.modelName;

    for (let step = 0; step < this.maxSteps; step++) {
      const turn = await this.provider.complete({ messages, tools });
      usedModel = turn.model;

      if (turn.usage) {
        totalUsage = {
          inputTokens: (totalUsage?.inputTokens ?? 0) + (turn.usage.inputTokens ?? 0),
          outputTokens: (totalUsage?.outputTokens ?? 0) + (turn.usage.outputTokens ?? 0),
          totalTokens: (totalUsage?.totalTokens ?? 0) + (turn.usage.totalTokens ?? 0),
        };
      }

      if (turn.toolCalls.length === 0) {
        finalContent = turn.content;
        break;
      }

      messages.push({
        role: "assistant",
        content: turn.content,
        toolCalls: turn.toolCalls,
      });

      for (const tc of turn.toolCalls) {
        const res = await this.registry.execute(tc.name, tc.arguments);
        upstreamCalls.push({
          server: res.server,
          tool: res.tool,
          arguments: tc.arguments,
          resultPreview: res.textPreview,
          isError: res.isError,
        });
        messages.push({
          role: "tool",
          toolCallId: tc.id,
          content:
            typeof res.output === "string" ? res.output : JSON.stringify(res.output),
        });
      }
    }

    const parsed = extractJsonObject(finalContent);
    const defaultVerdict: DecisionVerdict =
      input.action === "consult" ? "guidance" : "approved";

    const rawVerdict = parsed?.verdict;
    const verdict: DecisionVerdict =
      rawVerdict === "approved" ||
      rawVerdict === "guidance" ||
      rawVerdict === "needs_revision" ||
      rawVerdict === "blocked"
        ? rawVerdict
        : defaultVerdict;

    const receipt: DecisionReceipt = DecisionReceiptSchema.parse({
      specVersion: SPEC_VERSION,
      receiptId,
      traceId,
      agent: this.name,
      action: input.action,
      verdict,
      summary:
        typeof parsed?.summary === "string" && parsed.summary.trim()
          ? parsed.summary
          : finalContent.trim() || "Completed specialist review.",
      guidance: Array.isArray(parsed?.guidance)
        ? parsed.guidance.map(String)
        : [],
      requiredChanges: Array.isArray(parsed?.requiredChanges)
        ? parsed.requiredChanges.map(String)
        : [],
      policyCitations: Array.isArray(parsed?.policyCitations)
        ? parsed.policyCitations.map(String)
        : [],
      upstreamCalls,
      output: parsed?.output,
      model: usedModel,
      latencyMs: Date.now() - start,
      timestamp: new Date().toISOString(),
    });

    if (input.recordTrace !== false) {
      const trace: TraceRecord = {
        specVersion: SPEC_VERSION,
        traceId,
        receiptId,
        agent: this.name,
        action: input.action,
        input: {
          task: input.task,
          artifact: input.artifact,
          context: input.context,
          caller: input.caller,
        },
        receipt,
        usage: totalUsage,
        learningsHash,
        createdAt: receipt.timestamp,
      };
      await this.storage.appendTrace(trace);
    }

    return receipt;
  }

  /**
   * Review-to-Eval: Turn a post-hoc human pass/fail grade on a trace or receipt
   * into a permanent regression eval case — and optionally compound the lesson
   * straight into learnings.md so every future caller benefits immediately.
   */
  async gradeTrace(input: GradeInput): Promise<{
    evalCase: EvalCase;
    evalPath: string;
    learningApplied: boolean;
  }> {
    const trace = await this.storage.findTrace(input.traceOrReceiptId);
    if (!trace) {
      throw new Error(
        `No trace or receipt found matching "${input.traceOrReceiptId}".`
      );
    }

    const evalId = `eval_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const expectation: EvalExpectation = {
      expectedVerdict: input.expectedVerdict,
      forbiddenVerdicts:
        input.grade === "fail" && !input.expectedVerdict
          ? [trace.receipt.verdict]
          : undefined,
      mustMention: input.mustMention ?? [],
      mustNotMention: input.mustNotMention ?? [],
      notes: input.reason,
    };

    const lesson =
      input.lesson ??
      (input.grade === "fail"
        ? `When handling "${trace.input.task.slice(0, 80)}", avoid "${trace.receipt.verdict}" mistake: ${input.reason}`
        : undefined);

    const evalCase: EvalCase = {
      specVersion: SPEC_VERSION,
      evalId,
      title:
        input.title ??
        `${input.grade.toUpperCase()}: ${input.reason.slice(0, 72)}`,
      sourceTraceId: trace.traceId,
      sourceReceiptId: trace.receiptId,
      grade: input.grade,
      reason: input.reason,
      action: trace.action,
      input: {
        task: trace.input.task,
        artifact: trace.input.artifact,
        context: trace.input.context,
      },
      expectation,
      lesson,
      tags: input.tags ?? [this.domain, trace.action],
      createdAt: new Date().toISOString(),
    };

    const evalPath = await this.storage.saveEvalCase(evalCase);

    let learningApplied = false;
    if (input.applyLearning !== false && input.grade === "fail" && lesson) {
      await this.storage.appendLearning({
        evalId,
        reason: input.reason,
        lesson,
        date: evalCase.createdAt,
      });
      learningApplied = true;
    }

    return { evalCase, evalPath, learningApplied };
  }

  /**
   * Replay all saved Review-to-Eval cases against the current harness + learnings + model.
   */
  async runEvals(options?: { modelOverride?: Partial<ModelConfig> }): Promise<EvalSuiteSummary> {
    await this.init();
    const cases = await this.storage.listEvalCases();

    const originalProvider = this.provider;
    if (options?.modelOverride) {
      const merged = ModelConfigSchema.parse({
        ...this.modelConfig,
        ...options.modelOverride,
      });
      this.provider = createModelProvider(merged, this.rules);
    }

    const results: EvalCaseRunResult[] = [];
    try {
      for (const evalCase of cases) {
        const receipt = await this.invoke({
          action: evalCase.action,
          task: evalCase.input.task,
          artifact: evalCase.input.artifact,
          context: evalCase.input.context,
          caller: "agent-mcp-eval",
          recordTrace: false,
        });

        const reasons: string[] = [];
        const searchable = [
          receipt.summary,
          ...receipt.guidance,
          ...receipt.requiredChanges,
          ...receipt.policyCitations,
        ]
          .join("\n")
          .toLowerCase();

        if (
          evalCase.expectation.expectedVerdict &&
          receipt.verdict !== evalCase.expectation.expectedVerdict
        ) {
          reasons.push(
            `Expected verdict "${evalCase.expectation.expectedVerdict}", got "${receipt.verdict}".`
          );
        }

        if (
          evalCase.expectation.forbiddenVerdicts?.includes(receipt.verdict)
        ) {
          reasons.push(
            `Verdict "${receipt.verdict}" is forbidden by this regression eval.`
          );
        }

        for (const phrase of evalCase.expectation.mustMention) {
          if (!searchable.includes(phrase.toLowerCase())) {
            reasons.push(`Response missed required guidance: "${phrase}".`);
          }
        }

        for (const phrase of evalCase.expectation.mustNotMention) {
          if (searchable.includes(phrase.toLowerCase())) {
            reasons.push(`Response included forbidden text: "${phrase}".`);
          }
        }

        results.push({
          evalId: evalCase.evalId,
          title: evalCase.title,
          passed: reasons.length === 0,
          reasons,
          actualVerdict: receipt.verdict,
          expectedVerdict: evalCase.expectation.expectedVerdict,
          latencyMs: receipt.latencyMs,
          model: receipt.model,
          receipt,
        });
      }
    } finally {
      this.provider = originalProvider;
    }

    const passed = results.filter((r) => r.passed).length;
    const total = results.length;
    return {
      total,
      passed,
      failed: total - passed,
      passRate: total === 0 ? 1 : passed / total,
      model: results[0]?.model ?? this.provider.modelName,
      results,
    };
  }
}
