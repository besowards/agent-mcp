import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentMcpFileConfig,
  AgentMcpFileConfigSchema,
  AgentMcpOptions,
  LocalToolDefinition,
} from "./types.js";
import { AgentMcpInstance, createAgentMcp } from "./server.js";

export async function readConfigFromDir(
  dir: string
): Promise<{ config: AgentMcpFileConfig; configPath: string }> {
  const rootDir = path.resolve(dir);
  const configPath = path.join(rootDir, "agent-mcp.json");
  if (!existsSync(configPath)) {
    throw new Error(
      `No agent-mcp.json found in ${rootDir}. Run "agent-mcp init" to create one.`
    );
  }
  const raw = await readFile(configPath, "utf8");
  const config = AgentMcpFileConfigSchema.parse(JSON.parse(raw));
  return { config, configPath };
}

export async function loadAgentMcpFromDir(
  dir: string,
  extra?: { tools?: LocalToolDefinition[] }
): Promise<AgentMcpInstance> {
  const rootDir = path.resolve(dir);
  const { config } = await readConfigFromDir(rootDir);

  const instructionsPath = path.resolve(rootDir, config.instructionsFile);
  const instructions = existsSync(instructionsPath)
    ? await readFile(instructionsPath, "utf8")
    : `You are ${config.name}, a specialist Agent MCP for ${config.domain}.`;

  const options: AgentMcpOptions = {
    name: config.name,
    version: config.version,
    domain: config.domain,
    description: config.description,
    instructions,
    rootDir,
    instructionsPath,
    learningsPath: path.resolve(rootDir, config.learningsFile),
    policiesDir: path.resolve(rootDir, config.policiesDir),
    dataDir: path.resolve(rootDir, config.dataDir),
    model: config.model,
    upstreams: config.upstreams.map((u) =>
      u.transport === "stdio" && u.cwd
        ? { ...u, cwd: path.resolve(rootDir, u.cwd) }
        : u
    ),
    rules: config.rules,
    maxSteps: config.maxSteps,
    tools: extra?.tools,
  };

  return createAgentMcp(options);
}
