import http from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { handleStatelessHttp } from "../src/index.js";

it("isolates concurrent JSON-mode endpoints without exposing harness tools", async () => {
  const server = http.createServer((req, res) => {
    const name = req.url === "/a" ? "a" : "b";
    const mcp = new McpServer({ name, version: "1" });
    mcp.registerTool(name, {}, async () => ({ content: [{ type: "text", text: name }] }));
    void handleStatelessHttp(req, res, mcp, { enableJsonResponse: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Missing test port");
  try {
    await Promise.all(
      ["a", "b"].map(async (name) => {
        const client = new Client({ name: "test", version: "1" });
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/${name}`)),
          );
          expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([name]);
          expect((await client.callTool({ name })).content).toEqual([{ type: "text", text: name }]);
        } finally {
          await client.close();
        }
      }),
    );
  } finally {
    server.close();
  }
});
