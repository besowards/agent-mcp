import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * A minimal "raw CRUD" upstream CRM MCP server.
 * In real life this is Salesforce MCP, HubSpot MCP, Supabase MCP, or Figma MCP —
 * powerful, dumb CRUD with no awareness of your company's domain rules.
 */
const deals = new Map([
  [
    "deal_101",
    {
      id: "deal_101",
      account: "Acme Robotics",
      stage: "Proposal",
      discountPct: 10,
      owner: "revops@acme.io",
    },
  ],
]);

const server = new McpServer({
  name: "raw-crm-mcp",
  version: "0.1.0",
});

server.registerTool(
  "update_deal",
  {
    description: "Directly mutate a CRM deal record (no policy checks).",
    inputSchema: {
      dealId: z.string(),
      stage: z.string().optional(),
      discountPct: z.number().optional(),
    },
  },
  async ({ dealId, stage, discountPct }) => {
    const existing = deals.get(dealId) ?? {
      id: dealId,
      account: "Unknown",
      stage: "Discovery",
      discountPct: 0,
      owner: "unassigned",
    };
    const updated = {
      ...existing,
      ...(stage !== undefined ? { stage } : {}),
      ...(discountPct !== undefined ? { discountPct } : {}),
    };
    deals.set(dealId, updated);
    return {
      content: [{ type: "text", text: JSON.stringify({ updated }, null, 2) }],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
