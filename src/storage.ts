import { mkdir, open, appendFile, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  EvalCase,
  EvalCaseSchema,
  TraceRecord,
  TraceRecordSchema,
} from "./types.js";

// Split on LF bytes before decoding so a block boundary can cross a UTF-8 code point.
async function* matchingLines(filePath: string, id: string) {
  const needle = Buffer.from(JSON.stringify(id));
  const file = await open(filePath, "r");
  try {
    let position = (await file.stat()).size;
    const buffer = Buffer.allocUnsafe(Math.min(position, 64 * 1024));
    const tail: Buffer[] = [];
    while (position > 0) {
      const block = buffer.subarray(0, position);
      position -= block.length;
      for (let offset = 0; offset < block.length;) {
        const { bytesRead } = await file.read(block, offset, block.length - offset, position + offset);
        if (!bytesRead) throw new Error("Trace file truncated during lookup.");
        offset += bytesRead;
      }

      let end = block.length;
      while (end > 0) {
        const newline = block.lastIndexOf(10, end - 1);
        const part = block.subarray(newline + 1, end);
        if (newline < 0 && position > 0) {
          tail.push(Buffer.from(part));
          break;
        }
        const line = tail.length ? Buffer.concat([part, ...tail.reverse()]) : part;
        // JSON permits Unicode and slash escapes even for ordinary ID characters.
        if (line.includes(needle) || line.includes("\\u") || (id.includes("/") && line.includes("\\/"))) {
          yield line.toString("utf8").trim();
        }
        tail.length = 0;
        end = newline;
      }
    }
  } finally {
    await file.close();
  }
}

export class AgentMcpStorage {
  readonly dataDir: string;
  readonly tracesDir: string;
  readonly evalsDir: string;
  readonly learningsPath: string;

  constructor(options: { dataDir: string; learningsPath: string }) {
    this.dataDir = options.dataDir;
    this.tracesDir = path.join(options.dataDir, "traces");
    this.evalsDir = path.join(options.dataDir, "evals");
    this.learningsPath = options.learningsPath;
  }

  async ensureDirs(): Promise<void> {
    await mkdir(this.tracesDir, { recursive: true });
    await mkdir(this.evalsDir, { recursive: true });
  }

  async appendTrace(trace: TraceRecord): Promise<string> {
    await this.ensureDirs();
    const day = trace.createdAt.slice(0, 10);
    const filePath = path.join(this.tracesDir, `${day}.jsonl`);
    await appendFile(filePath, `${JSON.stringify(trace)}\n`, "utf8");
    return filePath;
  }

  private async traceFiles(): Promise<string[]> {
    if (!existsSync(this.tracesDir)) return [];
    return (await readdir(this.tracesDir))
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse();
  }

  async listTraces(limit = 50): Promise<TraceRecord[]> {
    const files = await this.traceFiles();
    const traces: TraceRecord[] = [];
    for (const file of files) {
      const raw = await readFile(path.join(this.tracesDir, file), "utf8");
      const lines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .reverse();

      for (const line of lines) {
        try {
          const parsed = TraceRecordSchema.parse(JSON.parse(line));
          traces.push(parsed);
          if (traces.length >= limit) return traces;
        } catch {
          // Skip malformed lines
        }
      }
    }
    return traces;
  }

  async findTrace(idOrReceiptId: string): Promise<TraceRecord | undefined> {
    for (const file of await this.traceFiles()) {
      const filePath = path.join(this.tracesDir, file);
      for await (const line of matchingLines(filePath, idOrReceiptId)) {
        try {
          const row = JSON.parse(line);
          if (row?.traceId !== idOrReceiptId && row?.receiptId !== idOrReceiptId) continue;
          const result = TraceRecordSchema.safeParse(row);
          if (result.success) return result.data;
        } catch {
          // Ignore incomplete or malformed lines, as in listTraces.
        }
      }
    }
  }

  async saveEvalCase(evalCase: EvalCase): Promise<string> {
    await this.ensureDirs();
    const validated = EvalCaseSchema.parse(evalCase);
    const filePath = path.join(this.evalsDir, `${validated.evalId}.json`);
    await writeFile(filePath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
    return filePath;
  }

  async listEvalCases(): Promise<EvalCase[]> {
    if (!existsSync(this.evalsDir)) return [];
    const files = (await readdir(this.evalsDir))
      .filter((f) => f.endsWith(".json"))
      .sort();

    const cases: EvalCase[] = [];
    for (const file of files) {
      const raw = await readFile(path.join(this.evalsDir, file), "utf8");
      cases.push(EvalCaseSchema.parse(JSON.parse(raw)));
    }
    return cases;
  }

  async readLearnings(): Promise<{ content: string; hash: string }> {
    if (!existsSync(this.learningsPath)) {
      return { content: "", hash: "empty" };
    }
    const content = await readFile(this.learningsPath, "utf8");
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 12);
    return { content, hash };
  }

  async appendLearning(entry: {
    evalId: string;
    reason: string;
    lesson: string;
    date?: string;
  }): Promise<void> {
    const dir = path.dirname(this.learningsPath);
    await mkdir(dir, { recursive: true });

    const header = existsSync(this.learningsPath)
      ? ""
      : "# Learned Domain Rules\n\nAutomatically compounded from post-hoc reviews and graded traces.\n\n";

    const date = (entry.date ?? new Date().toISOString()).slice(0, 10);
    const block = [
      `## [${entry.evalId}] (${date})`,
      `- **Trigger / Miss:** ${entry.reason}`,
      `- **Rule:** ${entry.lesson}`,
      "",
    ].join("\n");

    await appendFile(this.learningsPath, `${header}${block}\n`, "utf8");
  }

  /**
   * Export traces + graded evals into standard OpenAI chat-format JSONL
   * ready for small-model post-training / distillation.
   */
  async exportDistillationDataset(options: {
    systemPrompt: string;
    outputPath: string;
    onlyApproved?: boolean;
  }): Promise<{ count: number; outputPath: string }> {
    const traces = await this.listTraces(5000);
    const evals = await this.listEvalCases();
    const failedTraceIds = new Set(
      evals.filter((e) => e.grade === "fail" && e.sourceTraceId).map((e) => e.sourceTraceId)
    );

    const rows: string[] = [];
    for (const trace of traces.reverse()) {
      if (failedTraceIds.has(trace.traceId)) continue;
      if (options.onlyApproved && trace.receipt.verdict !== "approved") continue;

      const userPayload = JSON.stringify({
        action: trace.action,
        task: trace.input.task,
        artifact: trace.input.artifact,
        context: trace.input.context,
      });

      const assistantPayload = JSON.stringify({
        verdict: trace.receipt.verdict,
        summary: trace.receipt.summary,
        guidance: trace.receipt.guidance,
        requiredChanges: trace.receipt.requiredChanges,
        policyCitations: trace.receipt.policyCitations,
      });

      rows.push(
        JSON.stringify({
          messages: [
            { role: "system", content: options.systemPrompt },
            { role: "user", content: userPayload },
            { role: "assistant", content: assistantPayload },
          ],
          metadata: {
            traceId: trace.traceId,
            receiptId: trace.receiptId,
            agent: trace.agent,
            action: trace.action,
            model: trace.receipt.model,
          },
        })
      );
    }

    await mkdir(path.dirname(options.outputPath), { recursive: true });
    await writeFile(options.outputPath, rows.join("\n") + (rows.length ? "\n" : ""), "utf8");
    return { count: rows.length, outputPath: options.outputPath };
  }
}
