import {
  AgentAction,
  DecisionVerdict,
  DeterministicRule,
  ModelConfig,
  TokenUsage,
} from "./types.js";

export interface ProviderToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>;
}

export interface ProviderTurnResult {
  content: string;
  toolCalls: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
  }>;
  usage?: TokenUsage;
  model: string;
}

interface ProviderInput {
  messages: ProviderMessage[];
  tools: ProviderToolSpec[];
  /** Callers may cancel earlier than the HTTP providers' 60-second deadline. */
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly modelName: string;
  complete(input: ProviderInput): Promise<ProviderTurnResult>;
}

const PROVIDER_TIMEOUT_MS = 60_000;

async function requestProvider(
  provider: string,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal?: AbortSignal
): Promise<unknown> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`${provider} request timed out`, "TimeoutError"));
  }, PROVIDER_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      // Discard the stream without waiting for an untrusted error document.
      void res.body?.cancel().catch(() => {});
      throw new Error(`${provider} request failed (${res.status})`);
    }
    return await res.json();
  } catch (error) {
    // Body reads can reject with a generic AbortError instead of the original reason.
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * OpenAI and OpenAI-compatible provider (works with OpenAI, OpenRouter,
 * Ollama /v1, vLLM, LM Studio, Fireworks, Together, etc.).
 */
export class OpenAICompatibleProvider implements ModelProvider {
  readonly modelName: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly temperature: number;
  private readonly maxTokens: number;

  constructor(config: ModelConfig) {
    this.modelName = config.model;
    this.baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    const envName = config.apiKeyEnv ?? "OPENAI_API_KEY";
    this.apiKey = process.env[envName] ?? "";
    this.temperature = config.temperature;
    this.maxTokens = config.maxTokens;
  }

  async complete(input: ProviderInput): Promise<ProviderTurnResult> {
    const apiMessages = input.messages.map((m) => {
      if (m.role === "tool") {
        return {
          role: "tool",
          tool_call_id: m.toolCallId,
          content: m.content,
        };
      }
      if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const body: Record<string, unknown> = {
      model: this.modelName,
      messages: apiMessages,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
    };

    if (input.tools.length > 0) {
      body.tools = input.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    }

    const data = (await requestProvider(
      "OpenAI-compatible",
      `${this.baseUrl}/chat/completions`,
      this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
      body,
      input.signal
    )) as {
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      };
    };

    const msg = data.choices?.[0]?.message;
    const toolCalls = (msg?.tool_calls ?? []).map((tc) => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(tc.function.arguments || "{}");
      } catch {
        parsed = { raw: tc.function.arguments };
      }
      return {
        id: tc.id,
        name: tc.function.name,
        arguments: parsed,
      };
    });

    return {
      content: msg?.content ?? "",
      toolCalls,
      model: data.model ?? this.modelName,
      usage: data.usage
        ? {
            inputTokens: data.usage.prompt_tokens,
            outputTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined,
    };
  }
}

/**
 * Anthropic Messages API provider (zero SDK dependency).
 */
export class AnthropicProvider implements ModelProvider {
  readonly modelName: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly temperature: number;
  private readonly maxTokens: number;

  constructor(config: ModelConfig) {
    this.modelName = config.model;
    this.baseUrl = (config.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
    const envName = config.apiKeyEnv ?? "ANTHROPIC_API_KEY";
    this.apiKey = process.env[envName] ?? "";
    this.temperature = config.temperature;
    this.maxTokens = config.maxTokens;
  }

  async complete(input: ProviderInput): Promise<ProviderTurnResult> {
    const systemPrompt = input.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join("\n\n");

    const apiMessages: Array<Record<string, unknown>> = [];
    for (const m of input.messages) {
      if (m.role === "system") continue;
      if (m.role === "tool") {
        apiMessages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: m.toolCallId,
              content: m.content,
            },
          ],
        });
      } else if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
        const blocks: Array<Record<string, unknown>> = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          });
        }
        apiMessages.push({ role: "assistant", content: blocks });
      } else {
        apiMessages.push({ role: m.role, content: m.content });
      }
    }

    const body: Record<string, unknown> = {
      model: this.modelName,
      max_tokens: this.maxTokens,
      temperature: this.temperature,
      system: systemPrompt,
      messages: apiMessages,
    };

    if (input.tools.length > 0) {
      body.tools = input.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }

    const data = (await requestProvider(
      "Anthropic",
      `${this.baseUrl}/v1/messages`,
      { "x-api-key": this.apiKey, "anthropic-version": "2023-06-01" },
      body,
      input.signal
    )) as {
      model?: string;
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const textParts: string[] = [];
    const toolCalls: ProviderTurnResult["toolCalls"] = [];

    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) {
        textParts.push(block.text);
      } else if (block.type === "tool_use" && block.id && block.name) {
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: block.input ?? {},
        });
      }
    }

    return {
      content: textParts.join("\n"),
      toolCalls,
      model: data.model ?? this.modelName,
      usage: data.usage
        ? {
            inputTokens: data.usage.input_tokens,
            outputTokens: data.usage.output_tokens,
            totalTokens: (data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0),
          }
        : undefined,
    };
  }
}

/**
 * Deterministic local heuristic provider.
 * Lets vibe coders test, run examples, and execute evals locally with zero API keys.
 * Evaluates configured DeterministicRules + compounded learnings + optional explicit tool calls.
 */
export class HeuristicLocalProvider implements ModelProvider {
  readonly modelName: string;
  private readonly rules: DeterministicRule[];

  constructor(options: { modelName?: string; rules?: DeterministicRule[] } = {}) {
    this.modelName = options.modelName ?? "heuristic-local";
    this.rules = options.rules ?? [];
  }

  async complete(input: ProviderInput): Promise<ProviderTurnResult> {
    input.signal?.throwIfAborted();
    const userMsg = [...input.messages].reverse().find((m) => m.role === "user");
    const systemMsg = input.messages.find((m) => m.role === "system")?.content ?? "";
    const priorToolResults = input.messages.filter((m) => m.role === "tool");

    let parsedInput: {
      action?: AgentAction;
      task?: string;
      artifact?: string;
      context?: Record<string, unknown>;
    } = {};

    try {
      parsedInput = JSON.parse(userMsg?.content ?? "{}");
    } catch {
      parsedInput = { task: userMsg?.content ?? "" };
    }

    const action: AgentAction = parsedInput.action ?? "consult";
    const combinedText = [
      parsedInput.task ?? "",
      parsedInput.artifact ?? "",
      JSON.stringify(parsedInput.context ?? {}),
    ].join("\n");

    const triggered = this.rules.filter((rule) => {
      if (rule.actions && rule.actions.length > 0 && !rule.actions.includes(action)) {
        return false;
      }
      try {
        return new RegExp(rule.pattern, "i").test(combinedText);
      } catch {
        return combinedText.toLowerCase().includes(rule.pattern.toLowerCase());
      }
    });

    // Extract any learned rules from learnings.md injected in the system prompt
    const learnedRules = [...systemMsg.matchAll(/- \*\*Rule:\*\* (.+)/g)].map(
      (m) => m[1].trim()
    );

    // If this is an execute action and caller requested a specific tool in context,
    // and no blocking rule fired, invoke that tool once before producing the receipt.
    const hasBlocked = triggered.some((r) => r.severity === "blocked");
    const hasRevision = triggered.some((r) => r.severity === "needs_revision");

    if (
      action === "execute" &&
      !hasBlocked &&
      !hasRevision &&
      priorToolResults.length === 0
    ) {
      const requestedTool =
        typeof parsedInput.context?.tool === "string"
          ? input.tools.find((t) => t.name === parsedInput.context?.tool)
          : input.tools.find((t) =>
              combinedText.toLowerCase().includes(t.name.toLowerCase())
            ) ?? input.tools[0];

      if (requestedTool) {
        const toolArgs =
          (parsedInput.context?.arguments as Record<string, unknown> | undefined) ??
          parsedInput.context ??
          {};
        return {
          content: "",
          toolCalls: [
            {
              id: `heuristic_call_${Date.now()}`,
              name: requestedTool.name,
              arguments: toolArgs,
            },
          ],
          model: this.modelName,
        };
      }
      return {
        content: JSON.stringify({ verdict: "blocked", summary: "Requested tool is unavailable." }),
        toolCalls: [],
        model: this.modelName,
      };
    }

    let verdict: DecisionVerdict = action === "consult" ? "guidance" : "approved";
    if (hasBlocked) verdict = "blocked";
    else if (hasRevision) verdict = "needs_revision";

    const policyCitations = triggered.map((r) => `${r.id}: ${r.description}`);
    const requiredChanges = triggered
      .filter((r) => r.severity === "blocked" || r.severity === "needs_revision")
      .map((r) => r.fix);

    const guidance = [
      ...triggered.filter((r) => r.severity === "guidance").map((r) => r.fix),
      ...learnedRules.map((l) => `Learned rule: ${l}`),
    ];

    let summary: string;
    if (verdict === "blocked") {
      summary = `Blocked by ${triggered.filter((r) => r.severity === "blocked").map((r) => r.id).join(", ")}.`;
    } else if (verdict === "needs_revision") {
      summary = `Needs revision before proceeding (${requiredChanges.length} issue${requiredChanges.length === 1 ? "" : "s"} found).`;
    } else if (action === "execute" && priorToolResults.length > 0) {
      summary = `Policy checks passed and executed ${priorToolResults.length} wrapped tool call(s).`;
    } else if (action === "validate") {
      summary = "Artifact passed all domain checks.";
    } else {
      summary =
        guidance.length > 0
          ? "In-flight domain guidance ready."
          : "Plan looks aligned with current domain rules.";
    }

    let output: unknown = undefined;
    if (priorToolResults.length > 0) {
      try {
        output = JSON.parse(priorToolResults[priorToolResults.length - 1].content);
      } catch {
        output = priorToolResults[priorToolResults.length - 1].content;
      }
    }

    return {
      content: JSON.stringify({
        verdict,
        summary,
        guidance,
        requiredChanges,
        policyCitations,
        output,
      }),
      toolCalls: [],
      model: this.modelName,
    };
  }
}

export function createModelProvider(
  config: ModelConfig,
  rules: DeterministicRule[] = []
): ModelProvider {
  if (config.provider === "heuristic") {
    return new HeuristicLocalProvider({ modelName: config.model, rules });
  }
  if (config.provider === "anthropic") {
    return new AnthropicProvider(config);
  }
  return new OpenAICompatibleProvider(config);
}
