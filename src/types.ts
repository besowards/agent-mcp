import { z } from "zod";

export const SPEC_VERSION = "0.1.0";

export const DecisionVerdictSchema = z.enum([
  "approved",
  "guidance",
  "needs_revision",
  "blocked",
]);

export type DecisionVerdict = z.infer<typeof DecisionVerdictSchema>;

export const AgentActionSchema = z.enum(["consult", "validate", "execute"]);
export type AgentAction = z.infer<typeof AgentActionSchema>;

export const UpstreamToolCallSchema = z.object({
  server: z.string(),
  tool: z.string(),
  arguments: z.record(z.unknown()),
  resultPreview: z.string(),
  isError: z.boolean().optional(),
});

export type UpstreamToolCall = z.infer<typeof UpstreamToolCallSchema>;

export const DecisionReceiptSchema = z.object({
  specVersion: z.string().default(SPEC_VERSION),
  receiptId: z.string(),
  traceId: z.string(),
  agent: z.string(),
  action: AgentActionSchema,
  verdict: DecisionVerdictSchema,
  summary: z.string(),
  guidance: z.array(z.string()).default([]),
  requiredChanges: z.array(z.string()).default([]),
  policyCitations: z.array(z.string()).default([]),
  upstreamCalls: z.array(UpstreamToolCallSchema).default([]),
  output: z.unknown().optional(),
  model: z.string(),
  latencyMs: z.number(),
  timestamp: z.string(),
});

export type DecisionReceipt = z.infer<typeof DecisionReceiptSchema>;

export const TokenUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
});

export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const TraceRecordSchema = z.object({
  specVersion: z.string().default(SPEC_VERSION),
  traceId: z.string(),
  receiptId: z.string(),
  agent: z.string(),
  action: AgentActionSchema,
  input: z.object({
    task: z.string(),
    artifact: z.string().optional(),
    context: z.record(z.unknown()).optional(),
    caller: z.string().optional(),
  }),
  receipt: DecisionReceiptSchema,
  usage: TokenUsageSchema.optional(),
  learningsHash: z.string().optional(),
  createdAt: z.string(),
});

export type TraceRecord = z.infer<typeof TraceRecordSchema>;

export const EvalExpectationSchema = z.object({
  expectedVerdict: DecisionVerdictSchema.optional(),
  forbiddenVerdicts: z.array(DecisionVerdictSchema).optional(),
  mustMention: z.array(z.string()).default([]),
  mustNotMention: z.array(z.string()).default([]),
  notes: z.string().optional(),
});

export type EvalExpectation = z.infer<typeof EvalExpectationSchema>;

export const EvalCaseSchema = z.object({
  specVersion: z.string().default(SPEC_VERSION),
  evalId: z.string(),
  title: z.string(),
  sourceTraceId: z.string().optional(),
  sourceReceiptId: z.string().optional(),
  grade: z.enum(["pass", "fail"]),
  reason: z.string(),
  action: AgentActionSchema,
  input: z.object({
    task: z.string(),
    artifact: z.string().optional(),
    context: z.record(z.unknown()).optional(),
  }),
  expectation: EvalExpectationSchema,
  lesson: z.string().optional(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
});

export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const ModelConfigSchema = z.object({
  provider: z
    .enum(["openai", "openai-compatible", "anthropic", "heuristic"])
    .default("heuristic"),
  model: z.string().default("heuristic-local"),
  baseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
  temperature: z.number().min(0).max(2).default(0.2),
  maxTokens: z.number().int().positive().default(2048),
});

export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const UpstreamStdioConfigSchema = z.object({
  name: z.string(),
  transport: z.literal("stdio"),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  cwd: z.string().optional(),
});

export const UpstreamHttpConfigSchema = z.object({
  name: z.string(),
  transport: z.literal("http"),
  url: z.string().url(),
  headers: z.record(z.string()).optional(),
});

export const UpstreamMcpConfigSchema = z.discriminatedUnion("transport", [
  UpstreamStdioConfigSchema,
  UpstreamHttpConfigSchema,
]);

export type UpstreamMcpConfig = z.infer<typeof UpstreamMcpConfigSchema>;

export const DeterministicRuleSchema = z.object({
  id: z.string(),
  description: z.string(),
  severity: z.enum(["guidance", "needs_revision", "blocked"]).default("needs_revision"),
  /** Case-insensitive regex pattern matched against task + artifact */
  pattern: z.string(),
  /** Optional guidance shown when the pattern triggers */
  fix: z.string(),
  /** Restrict rule to specific actions (defaults to all) */
  actions: z.array(AgentActionSchema).optional(),
});

export type DeterministicRule = z.infer<typeof DeterministicRuleSchema>;

export const AgentMcpFileConfigSchema = z.object({
  name: z.string().min(1),
  version: z.string().default("0.1.0"),
  domain: z.string().default("general"),
  description: z
    .string()
    .default("A live specialist Agent MCP that steers decisions in-flight."),
  instructionsFile: z.string().default("AGENT.md"),
  learningsFile: z.string().default("learnings.md"),
  policiesDir: z.string().default("policies"),
  dataDir: z.string().default(".agent-mcp"),
  model: ModelConfigSchema.default({}),
  upstreams: z.array(UpstreamMcpConfigSchema).default([]),
  rules: z.array(DeterministicRuleSchema).default([]),
  maxSteps: z.number().int().min(1).max(20).default(6),
});

export type AgentMcpFileConfig = z.infer<typeof AgentMcpFileConfigSchema>;

export interface LocalToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface AgentMcpOptions {
  name: string;
  version?: string;
  domain?: string;
  description?: string;
  instructions: string;
  rootDir?: string;
  instructionsPath?: string;
  learningsPath?: string;
  policiesDir?: string;
  dataDir?: string;
  model?: Partial<ModelConfig>;
  upstreams?: UpstreamMcpConfig[];
  rules?: DeterministicRule[];
  tools?: LocalToolDefinition[];
  maxSteps?: number;
}
