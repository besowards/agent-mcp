import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LocalToolDefinition, UpstreamMcpConfig } from "./types.js";
import { ProviderToolSpec } from "./providers.js";

interface ConnectedUpstream {
  config: UpstreamMcpConfig;
  client: Client;
  tools: Map<string, ProviderToolSpec>;
}

export const RESULT_PREVIEW_LIMIT = 400;

export interface ToolExecutionResult {
  server: string;
  tool: string;
  output: unknown;
  textPreview: string;
  isError: boolean;
}

/**
 * Manages wrapped upstream MCP servers AND local programmatic tools
 * so the internal specialist agent can safely mediate access to them.
 */
export class ToolRegistry {
  private readonly upstreams: ConnectedUpstream[] = [];
  private readonly localTools = new Map<string, LocalToolDefinition>();
  private readonly toolIndex = new Map<
    string,
    { kind: "local"; tool: LocalToolDefinition } | { kind: "upstream"; upstream: ConnectedUpstream; originalName: string }
  >();

  constructor(localTools: LocalToolDefinition[] = []) {
    for (const tool of localTools) {
      this.registerLocalTool(tool);
    }
  }

  registerLocalTool(tool: LocalToolDefinition): void {
    this.localTools.set(tool.name, tool);
    this.toolIndex.set(tool.name, { kind: "local", tool });
  }

  async connectUpstreams(configs: UpstreamMcpConfig[]): Promise<void> {
    for (const config of configs) {
      const client = new Client(
        { name: "agent-mcp-wrapper", version: "0.1.0" },
        { capabilities: {} }
      );

      if (config.transport === "stdio") {
        const transport = new StdioClientTransport({
          command: config.command,
          args: config.args,
          env: config.env
            ? { ...(process.env as Record<string, string>), ...config.env }
            : undefined,
          cwd: config.cwd,
        });
        await client.connect(transport);
      } else {
        const transport = new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit: config.headers ? { headers: config.headers } : undefined,
        });
        await client.connect(transport);
      }

      const listed = await client.listTools();
      const tools = new Map<string, ProviderToolSpec>();
      const connected: ConnectedUpstream = { config, client, tools };

      for (const tool of listed.tools) {
        const namespaced =
          configs.length > 1 ? `${config.name}__${tool.name}` : tool.name;
        const spec: ProviderToolSpec = {
          name: namespaced,
          description: `[upstream:${config.name}] ${tool.description ?? tool.name}`,
          inputSchema:
            (tool.inputSchema as Record<string, unknown>) ?? {
              type: "object",
              properties: {},
            },
        };
        tools.set(namespaced, spec);
        this.toolIndex.set(namespaced, {
          kind: "upstream",
          upstream: connected,
          originalName: tool.name,
        });
      }

      this.upstreams.push(connected);
    }
  }

  listToolSpecs(): ProviderToolSpec[] {
    const specs: ProviderToolSpec[] = [];
    for (const tool of this.localTools.values()) {
      specs.push({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
    }
    for (const upstream of this.upstreams) {
      for (const spec of upstream.tools.values()) {
        specs.push(spec);
      }
    }
    return specs;
  }

  async execute(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ToolExecutionResult> {
    const entry = this.toolIndex.get(toolName);
    if (!entry) {
      return {
        server: "unknown",
        tool: toolName,
        output: { error: `Unknown tool: ${toolName}` },
        textPreview: `Unknown tool: ${toolName}`,
        isError: true,
      };
    }

    if (entry.kind === "local") {
      try {
        const output = await entry.tool.execute(args);
        const raw = typeof output === "string" ? output : JSON.stringify(output);
        return {
          server: "local",
          tool: entry.tool.name,
          output,
          textPreview: raw.slice(0, RESULT_PREVIEW_LIMIT),
          isError: false,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          server: "local",
          tool: entry.tool.name,
          output: { error: msg },
          textPreview: msg.slice(0, RESULT_PREVIEW_LIMIT),
          isError: true,
        };
      }
    }

    try {
      const result = await entry.upstream.client.callTool({
        name: entry.originalName,
        arguments: args,
      });
      const text = JSON.stringify(result.content ?? result);
      return {
        server: entry.upstream.config.name,
        tool: entry.originalName,
        output: result.content ?? result,
        textPreview: text.slice(0, RESULT_PREVIEW_LIMIT),
        isError: Boolean(result.isError),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        server: entry.upstream.config.name,
        tool: entry.originalName,
        output: { error: msg },
        textPreview: msg.slice(0, RESULT_PREVIEW_LIMIT),
        isError: true,
      };
    }
  }

  async close(): Promise<void> {
    for (const upstream of this.upstreams) {
      try {
        await upstream.client.close();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
