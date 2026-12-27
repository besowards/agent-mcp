import { isDeepStrictEqual } from "node:util";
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
  ProviderToolSpec,
} from "./providers.js";
import { RESULT_PREVIEW_LIMIT, ToolRegistry } from "./upstream.js";

export interface InvokeInput {
  action: AgentAction;
  task: string;
  artifact?: string;
  context?: Record<string, unknown>;
  caller?: string;
  recordTrace?: boolean;
  /** Cancels pending model requests and stops subsequent tool calls. */
  signal?: AbortSignal;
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

interface Replay {
  tools: ProviderToolSpec[];
  calls: Array<{ name: string; call: UpstreamToolCall; content: string }>;
  error?: string;
}

const ModelDecision = DecisionReceiptSchema.pick({
  verdict: true,
  summary: true,
  guidance: true,
  requiredChanges: true,
  policyCitations: true,
  output: true,
}).partial({ summary: true });

function parseDecision(content: string) {
  try {
    return ModelDecision.parse(JSON.parse(content));
  } catch {
    // A partial or malformed response cannot authorize an action.
  }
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
    input.signal?.throwIfAborted();
    await this.init();
    const { receipt } = await this.run(input, this.provider);
    return receipt;
  }

  private async run(
    input: InvokeInput,
    provider: ModelProvider,
    replay?: Replay
  ): Promise<{ receipt: DecisionReceipt; error?: string }> {
    const start = Date.now();
    const traceId = `trc_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const receiptId = `rcp_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

    const { prompt: systemPrompt, learningsHash } = await this.buildSystemPrompt();
    const tools = replay
      ? replay.tools
      : input.action === "execute" ? this.registry.listToolSpecs() : [];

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
    let decision: ReturnType<typeof parseDecision>;
    let error = replay?.error;
    let usedModel = provider.modelName;

    for (let step = 0; !error && step < this.maxSteps; step++) {
      input.signal?.throwIfAborted();
      const turn = await provider.complete({ messages, tools, signal: input.signal });
      input.signal?.throwIfAborted();
      if (!turn || !Array.isArray(turn.toolCalls)) {
        error = "The model returned no valid turn.";
        break;
      }
      usedModel = turn.model ?? provider.modelName;

      if (turn.usage) {
        totalUsage = {
          inputTokens: (totalUsage?.inputTokens ?? 0) + (turn.usage.inputTokens ?? 0),
          outputTokens: (totalUsage?.outputTokens ?? 0) + (turn.usage.outputTokens ?? 0),
          totalTokens: (totalUsage?.totalTokens ?? 0) + (turn.usage.totalTokens ?? 0),
        };
      }

      if (turn.toolCalls.length === 0) {
        decision = parseDecision(turn.content);
        if (!decision) error = "The model returned no valid decision.";
        break;
      }
      if (input.action !== "execute") {
        error = "Tool calls require an execute action.";
        break;
      }
      if (step + 1 >= this.maxSteps) break;

      messages.push({
        role: "assistant",
        content: turn.content,
        toolCalls: turn.toolCalls,
      });

      for (const tc of turn.toolCalls) {
        input.signal?.throwIfAborted();
        let content: string;
        let call: UpstreamToolCall;
        if (replay) {
          const recorded = replay.calls[upstreamCalls.length];
          if (
            !recorded ||
            recorded.name !== tc.name ||
            !isDeepStrictEqual(recorded.call.arguments, tc.arguments)
          ) {
            error = `Unsupported replay: no matching recorded result for "${tc.name}".`;
            break;
          }
          call = recorded.call;
          content = recorded.content;
        } else {
          const res = await this.registry.execute(tc.name, tc.arguments);
          call = {
            server: res.server,
            tool: res.tool,
            arguments: tc.arguments,
            resultPreview: res.textPreview,
            isError: res.isError,
          };
          content = typeof res.output === "string" ? res.output : JSON.stringify(res.output);
        }
        upstreamCalls.push(call);
        if (call.isError || !content?.trim()) {
          error = `Tool "${tc.name}" failed or returned no result.`;
          break;
        }
        messages.push({ role: "tool", toolCallId: tc.id, content });
      }
    }

    if (!decision && !error) error = "Step limit reached without a final decision.";
    if (decision?.verdict === "approved" && input.action === "execute") {
      if (!upstreamCalls.length) error = "No tool was executed.";
      if (replay && upstreamCalls.length !== replay.calls.length) {
        error = "Unsupported replay: the model skipped recorded tool calls.";
      }
    }

    const receipt: DecisionReceipt = DecisionReceiptSchema.parse({
      specVersion: SPEC_VERSION,
      receiptId,
      traceId,
      agent: this.name,
      action: input.action,
      ...decision,
      verdict: error ? "blocked" : decision?.verdict,
      summary: error ?? (decision?.summary?.trim() || `Decision: ${decision?.verdict}.`),
      upstreamCalls,
      output: error ? undefined : decision?.output,
      model: usedModel,
      latencyMs: Date.now() - start,
      timestamp: new Date().toISOString(),
    });

    if (!replay && input.recordTrace !== false) {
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

    return { receipt, error };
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
      expectedVerdict: input.expectedVerdict ??
        (input.grade === "pass" ? trace.receipt.verdict : undefined),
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

  // Replay has no live registry or upstream discovery, even on a fresh harness.
  private async loadReplay(evalCase: EvalCase): Promise<Replay> {
    const replay: Replay = { tools: [], calls: [] };
    if (evalCase.action !== "execute") return replay;
    const id = evalCase.sourceTraceId ?? evalCase.sourceReceiptId;
    const source = id ? await this.storage.findTrace(id) : undefined;
    if (
      source?.action !== "execute" ||
      (evalCase.sourceReceiptId && source.receiptId !== evalCase.sourceReceiptId) ||
      (evalCase.sourceTraceId && source.traceId !== evalCase.sourceTraceId)
    ) {
      return { ...replay, error: "Unsupported replay: missing or mismatched execution trace." };
    }

    const { upstreamCalls, output, verdict } = source.receipt;
    if (!upstreamCalls.length && verdict === "approved") {
      return { ...replay, error: "Unsupported replay: missing recorded tool results." };
    }

    const names = new Set<string>();
    for (const call of upstreamCalls) {
      const name = call.server !== "local" && this.upstreams.length > 1
        ? `${call.server}__${call.tool}` : call.tool;
      let content = call.resultPreview;
      // Only the final result may also be stored in full on the receipt.
      if (content.length === RESULT_PREVIEW_LIMIT && !call.isError) {
        const full = typeof output === "string" ? output : JSON.stringify(output);
        if (call !== upstreamCalls.at(-1) || !full?.startsWith(content)) {
          return { ...replay, error: `Unsupported replay: incomplete result for "${name}".` };
        }
        content = full;
      }
      names.add(name);
      replay.calls.push({ name, call, content });
    }
    // Let the model reconsider a previously blocked request. If it now tries the
    // unrecorded call, the replay must fail instead of simulating a policy block.
    const requested = evalCase.input.context?.tool;
    if (typeof requested === "string") names.add(requested);
    replay.tools = [...names].map((name) => ({
      name, description: "Recorded tool", inputSchema: { type: "object" },
    }));
    return replay;
  }

  /**
   * Replay all saved Review-to-Eval cases against the current harness + learnings + model.
   */
  async runEvals(options?: { modelOverride?: Partial<ModelConfig> }): Promise<EvalSuiteSummary> {
    const cases = await this.storage.listEvalCases();
    const provider = options?.modelOverride
      ? createModelProvider(ModelConfigSchema.parse({
          ...this.modelConfig,
          ...options.modelOverride,
        }), this.rules)
      : this.provider;

    const results: EvalCaseRunResult[] = [];
    for (const evalCase of cases) {
      const replay = await this.loadReplay(evalCase);
      const { receipt, error } = await this.run({
        action: evalCase.action,
        ...evalCase.input,
        caller: "agent-mcp-eval",
      }, provider, replay);

      const reasons: string[] = error ? [error] : [];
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

    const passed = results.filter((r) => r.passed).length;
    const total = results.length;
    return {
      total,
      passed,
      failed: total - passed,
      passRate: total === 0 ? 1 : passed / total,
      model: results[0]?.model ?? provider.modelName,
      results,
    };
  }
}
