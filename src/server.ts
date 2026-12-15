import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { AgentMcpHarness } from "./harness.js";
import { AgentMcpOptions, DecisionVerdictSchema } from "./types.js";

export interface AgentMcpInstance {
  harness: AgentMcpHarness;
  mcpServer: McpServer;
  serveStdio: () => Promise<void>;
  serveHttp: (options?: {
    port?: number;
    host?: string;
    path?: string;
  }) => Promise<{ server: http.Server; url: string; close: () => Promise<void> }>;
  close: () => Promise<void>;
}

function buildMcpServer(harness: AgentMcpHarness): McpServer {
  const mcpServer = new McpServer(
    {
      name: harness.name,
      version: harness.version,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  mcpServer.registerTool(
    "consult",
    {
      title: `Consult ${harness.name} in-flight`,
      description:
        `Ask the live ${harness.name} specialist (${harness.domain}) for guidance WHILE you are planning or building — before committing work. ` +
        `Returns domain-specific guidance and a structured Decision Receipt.`,
      inputSchema: {
        task: z
          .string()
          .describe("What you are currently trying to design, build, or decide."),
        artifact: z
          .string()
          .optional()
          .describe("Optional draft plan, code snippet, UI markup, or query."),
        context: z
          .record(z.unknown())
          .optional()
          .describe("Optional structured context (framework, screen, user role, etc.)."),
        caller: z
          .string()
          .optional()
          .describe("Identifier of the calling client/agent (e.g. cursor, lovable, claude-code)."),
      },
    },
    async (args) => {
      const receipt = await harness.invoke({
        action: "consult",
        task: args.task,
        artifact: args.artifact,
        context: args.context,
        caller: args.caller,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
      };
    }
  );

  mcpServer.registerTool(
    "validate",
    {
      title: `Validate artifact with ${harness.name}`,
      description:
        `Checkpoint an artifact (UI component, code diff, query, payload, copy) against ${harness.name}'s live rules and compounded learnings BEFORE shipping. ` +
        `Returns a Decision Receipt with verdict (approved | needs_revision | blocked) and exact required fixes.`,
      inputSchema: {
        task: z.string().describe("What this artifact is meant to accomplish."),
        artifact: z
          .string()
          .describe("The concrete draft artifact, code, spec, or payload to validate."),
        context: z
          .record(z.unknown())
          .optional()
          .describe("Optional metadata such as target file, environment, or previous receiptId."),
        caller: z.string().optional(),
      },
    },
    async (args) => {
      const receipt = await harness.invoke({
        action: "validate",
        task: args.task,
        artifact: args.artifact,
        context: args.context,
        caller: args.caller,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
      };
    }
  );

  mcpServer.registerTool(
    "execute",
    {
      title: `Policy-gated execution via ${harness.name}`,
      description:
        `Ask ${harness.name} to execute a policy-gated action or write using its wrapped upstream MCP/tools. ` +
        `The specialist enforces domain policies before any mutation and returns an auditable Decision Receipt.`,
      inputSchema: {
        task: z
          .string()
          .describe("The goal or write action you want executed safely."),
        artifact: z
          .string()
          .optional()
          .describe("Optional payload or specification for the action."),
        context: z
          .record(z.unknown())
          .optional()
          .describe("Structured parameters, target tool hints, or approval metadata."),
        caller: z.string().optional(),
      },
    },
    async (args) => {
      const receipt = await harness.invoke({
        action: "execute",
        task: args.task,
        artifact: args.artifact,
        context: args.context,
        caller: args.caller,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
      };
    }
  );

  mcpServer.registerTool(
    "submit_feedback",
    {
      title: `Grade a receipt (Review-to-Eval)`,
      description:
        `Turn a post-hoc pass/fail human review of any receiptId or traceId into a permanent regression eval and compounded learning for ${harness.name}.`,
      inputSchema: {
        receiptOrTraceId: z
          .string()
          .describe("The receiptId (rcp_...) or traceId (trc_...) being graded."),
        grade: z.enum(["pass", "fail"]),
        reason: z
          .string()
          .describe("What was caught or verified during review."),
        expectedVerdict: DecisionVerdictSchema.optional().describe(
          "What verdict the specialist should return for this case in the future."
        ),
        mustMention: z
          .array(z.string())
          .optional()
          .describe("Phrases or rules future responses should include."),
        lesson: z
          .string()
          .optional()
          .describe("Concise reusable rule to append to learnings.md."),
        applyLearning: z
          .boolean()
          .optional()
          .default(true)
          .describe("Whether to immediately compound this failure into learnings.md."),
      },
    },
    async (args) => {
      const result = await harness.gradeTrace({
        traceOrReceiptId: args.receiptOrTraceId,
        grade: args.grade,
        reason: args.reason,
        expectedVerdict: args.expectedVerdict,
        mustMention: args.mustMention,
        lesson: args.lesson,
        applyLearning: args.applyLearning,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                evalId: result.evalCase.evalId,
                evalPath: result.evalPath,
                learningApplied: result.learningApplied,
                lesson: result.evalCase.lesson,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  mcpServer.registerResource(
    "learnings",
    "agent-mcp://learnings",
    {
      title: `${harness.name} Compounded Learnings`,
      description: "Live rules compounded from past post-hoc reviews and evals.",
      mimeType: "text/markdown",
    },
    async () => {
      const { content } = await harness.storage.readLearnings();
      return {
        contents: [
          {
            uri: "agent-mcp://learnings",
            mimeType: "text/markdown",
            text: content || "# Learned Domain Rules\n\nNo learnings recorded yet.",
          },
        ],
      };
    }
  );

  mcpServer.registerResource(
    "recent-receipts",
    "agent-mcp://receipts/recent",
    {
      title: `${harness.name} Recent Decision Receipts`,
      description: "Most recent Decision Receipts issued by this Agent MCP.",
      mimeType: "application/json",
    },
    async () => {
      const traces = await harness.storage.listTraces(20);
      return {
        contents: [
          {
            uri: "agent-mcp://receipts/recent",
            mimeType: "application/json",
            text: JSON.stringify(
              traces.map((t) => t.receipt),
              null,
              2
            ),
          },
        ],
      };
    }
  );

  return mcpServer;
}

/**
 * Serve one authorized Streamable HTTP request. The caller owns routing and
 * authentication and must pass a fresh server with only the intended tools.
 * For buffered proxies JSON mode avoids opening a long-lived SSE connection.
 */
export async function handleStatelessHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  requestServer: McpServer,
  { enableJsonResponse = false } = {}
): Promise<void> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse,
  });
  res.once("close", () => {
    void requestServer.close();
  });
  try {
    await requestServer.connect(transport);
    await transport.handleRequest(req, res);
  } catch {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "MCP request failed." }));
    } else {
      res.destroy();
    }
  }
}

/**
 * Create a live Agent MCP server wrapping domain rules, optional upstream MCP servers,
 * in-flight co-decisioning, Decision Receipts, and the Review-to-Eval compounding loop.
 */
export function createAgentMcp(options: AgentMcpOptions): AgentMcpInstance {
  const harness = new AgentMcpHarness(options);
  const mcpServer = buildMcpServer(harness);

  return {
    harness,
    mcpServer,
    async serveStdio() {
      await harness.init();
      const transport = new StdioServerTransport();
      await mcpServer.connect(transport);
    },
    async serveHttp(httpOpts = {}) {
      await harness.init();
      const port = httpOpts.port ?? 3333;
      const host = httpOpts.host ?? "127.0.0.1";
      const endpointPath = httpOpts.path ?? "/mcp";

      const server = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url ?? "/", `http://${host}:${port}`);
        if (reqUrl.pathname === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              agent: harness.name,
              version: harness.version,
            })
          );
          return;
        }
        if (reqUrl.pathname !== endpointPath) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: `Use ${endpointPath} for MCP requests.` })
          );
          return;
        }

        await handleStatelessHttp(req, res, buildMcpServer(harness));
      });

      await new Promise<void>((resolve) => {
        server.listen(port, host, () => resolve());
      });

      const address = server.address();
      const actualPort =
        typeof address === "object" && address ? address.port : port;
      const url = `http://${host}:${actualPort}${endpointPath}`;

      return {
        server,
        url,
        close: async () => {
          await new Promise<void>((resolve, reject) =>
            server.close((err) => (err ? reject(err) : resolve()))
          );
          await harness.close();
        },
      };
    },
    async close() {
      await mcpServer.close();
      await harness.close();
    },
  };
}
