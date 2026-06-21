import { mkdir } from "node:fs/promises";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  SessionManager,
  type AgentSession,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { config } from "../config.js";
import { log } from "../logger.js";
import type { Task } from "../types.js";
import { authStorage, modelRegistry, resolveModel, type Role } from "./model.js";
import { orchestratorPrompt } from "./prompt.js";
import { spawnSubagent } from "./subagent.js";
import { recordUsage, type Tokens } from "../usage.js";
import { loadMemory } from "../memory.js";
import { isProcessed, markProcessed } from "../state.js";

/**
 * The long-running orchestrator. It owns ONE persistent Pi session (reused
 * across every poll, so it remembers prior routing and Pi compacts context as
 * it grows) running a cheap model. It NEVER does engineering work — its only
 * tools dispatch a task to a fresh subagent or skip it.
 */
class Orchestrator {
  private session?: AgentSession;
  /** Tasks visible to the dispatch tool for the current turn. */
  private currentBatch = new Map<string, Task>();
  /** How many times each task has been presented without being acted on. */
  private attempts = new Map<string, number>();
  /** Last cumulative stats — the persistent session reports running totals, so
   * we record per-turn deltas to keep usage.jsonl additive. */
  private last: Tokens & { cost: number } = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };

  async handleTasks(tasks: Task[]): Promise<void> {
    if (tasks.length === 0) return;
    const session = await this.ensureSession();
    // Key by a short numeric id ("1".."N") — far more reliable for the model to
    // echo back than a long colon-laden internal id.
    this.currentBatch = new Map(tasks.map((t, i) => [String(i + 1), t]));

    const prompt =
      "New GitHub tasks detected. Route each one with dispatch(taskId, role) or skip(taskId, reason), using the taskId number shown.\n\n" +
      tasks
        .map(
          (t, i) =>
            `- taskId=${i + 1} | ${t.trigger} | ${t.repo}#${t.number} (${t.isPullRequest ? "PR" : "issue"}) by @${t.author}\n  ${t.body.slice(0, 400).replace(/\n/g, " ")}`,
        )
        .join("\n");

    try {
      await session.prompt(prompt);
    } catch (err) {
      log.error("orchestrator turn failed", { err: String(err) });
    } finally {
      await this.recordTurnUsage(session);
    }

    // Any task the orchestrator did NOT act on this turn stays unprocessed and is
    // re-presented next poll — unless it's been ignored too many times, which we
    // auto-skip to avoid a permanent re-present loop.
    for (const t of tasks) {
      if (isProcessed(t.id)) {
        this.attempts.delete(t.id);
        continue;
      }
      const n = (this.attempts.get(t.id) ?? 0) + 1;
      this.attempts.set(t.id, n);
      if (n >= 3) {
        log.warn("auto-skipping task the orchestrator kept ignoring", { id: t.id, attempts: n });
        await markProcessed(t.id);
        this.attempts.delete(t.id);
      }
    }
  }

  /** Append the orchestrator's token delta for this turn. */
  private async recordTurnUsage(session: AgentSession): Promise<void> {
    const s = session.getSessionStats();
    const t = s.tokens;
    const delta = {
      input: t.input - this.last.input,
      output: t.output - this.last.output,
      cacheRead: t.cacheRead - this.last.cacheRead,
      cacheWrite: t.cacheWrite - this.last.cacheWrite,
      total: t.total - this.last.total,
      cost: s.cost - this.last.cost,
    };
    this.last = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, total: t.total, cost: s.cost };
    if (delta.total <= 0) return;
    await recordUsage({
      ts: new Date().toISOString(),
      kind: "orchestrator",
      model: config.models.orchestrator,
      input: delta.input,
      output: delta.output,
      cacheRead: delta.cacheRead,
      cacheWrite: delta.cacheWrite,
      total: delta.total,
      cost: delta.cost,
    });
  }

  private async ensureSession(): Promise<AgentSession> {
    if (this.session) return this.session;
    await mkdir(config.agentDir, { recursive: true });

    const globalMemory = await loadMemory();
    const resourceLoader = new DefaultResourceLoader({
      cwd: config.workspaceDir,
      agentDir: config.agentDir,
      appendSystemPrompt: [orchestratorPrompt(), globalMemory].filter(Boolean),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: config.workspaceDir,
      authStorage,
      modelRegistry,
      model: resolveModel(config.models.orchestrator),
      thinkingLevel: "low",
      sessionManager: SessionManager.inMemory(config.workspaceDir),
      noTools: "builtin", // router has NO coding tools — it physically cannot do the work
      customTools: this.routerTools(),
      resourceLoader,
    });
    this.session = session;
    log.info("orchestrator session ready", { model: config.models.orchestrator });
    return session;
  }

  private routerTools(): ToolDefinition[] {
    const self = this;
    const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

    return [
      defineTool({
        name: "dispatch",
        label: "Dispatch to subagent",
        description: "Hand a task to a fresh specialist subagent, by the taskId NUMBER shown. Returns the subagent's result summary.",
        parameters: Type.Object({
          taskId: Type.String({ description: "The taskId number shown in the task list, e.g. \"1\"" }),
          role: Type.Union([Type.Literal("coder"), Type.Literal("reviewer"), Type.Literal("triager")]),
          notes: Type.Optional(Type.String({ description: "Short routing context for the subagent" })),
        }),
        execute: async (_id, p) => {
          const { taskId, role, notes } = p as { taskId: string; role: Role; notes?: string };
          const task = self.currentBatch.get(String(taskId).trim());
          if (!task) return text(`error: unknown taskId ${taskId}. Valid taskIds: ${[...self.currentBatch.keys()].join(", ")}`);
          log.info("dispatch", { taskId, role });
          await markProcessed(task.id); // acted on — won't be re-presented
          const r = await spawnSubagent(task, role, notes);
          return text(`[${role}] ${r.ok ? "ok" : "failed"}${r.prUrl ? ` — ${r.prUrl}` : ""}: ${r.summary.slice(0, 400)}`);
        },
      }),
      defineTool({
        name: "skip",
        label: "Skip task",
        description: "Ignore a task (duplicate, spam, or not actionable), by the taskId NUMBER shown.",
        parameters: Type.Object({ taskId: Type.String({ description: "The taskId number shown" }), reason: Type.String() }),
        execute: async (_id, p) => {
          const { taskId, reason } = p as { taskId: string; reason: string };
          const task = self.currentBatch.get(String(taskId).trim());
          if (!task) return text(`error: unknown taskId ${taskId}. Valid taskIds: ${[...self.currentBatch.keys()].join(", ")}`);
          log.info("skip", { taskId, reason });
          await markProcessed(task.id); // acted on (deliberately skipped)
          return text("skipped");
        },
      }),
    ];
  }
}

export const orchestrator = new Orchestrator();
