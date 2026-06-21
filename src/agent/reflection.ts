import { mkdir } from "node:fs/promises";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { config } from "../config.js";
import { log } from "../logger.js";
import { snapshot, writeMemory, writeSkill } from "../memory.js";
import { readSessionsSince } from "../sessions.js";
import { notify } from "../slack.js";
import { authStorage, modelRegistry, resolveModel } from "./model.js";

const REFLECTION_PROMPT = `You are the REFLECTION agent for an autonomous GitHub engineering system.
Periodically you review recent sessions and improve the system's DURABLE knowledge so future runs
go better. You have NO code tools — only update_memory and write_skill.

- MEMORY = concise, high-signal notes: repo conventions, where things live, recurring gotchas, what
  caused failures, operator preferences. You are given each file's current contents; rewrite the
  WHOLE file when updating (prune stale/noisy lines). Repo-specific facts → scope "repo" (+repo);
  cross-repo lessons → scope "global".
- SKILL = a reusable step-by-step procedure that emerged (e.g. how to run a repo's app for
  screenshots). Capture via write_skill.
- Be conservative: only record what will plausibly help future runs. If nothing is worth saving,
  do nothing and stop.`;

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

/** Review sessions since `sinceMs` and update memory/skills accordingly. */
export async function runReflection(sinceMs: number): Promise<void> {
  const sessions = await readSessionsSince(sinceMs);
  if (sessions.length === 0) {
    log.info("reflection: no sessions in window, skipping");
    return;
  }
  const repos = [...new Set(sessions.map((s) => s.repo))];
  const snap = await snapshot(repos);
  await mkdir(config.agentDir, { recursive: true });

  const updated: string[] = [];
  const tools: ToolDefinition[] = [
    defineTool({
      name: "update_memory",
      label: "Update Memory",
      description: "Overwrite a memory file (global, or a repo) with improved, concise, high-signal notes.",
      parameters: Type.Object({
        scope: Type.Union([Type.Literal("global"), Type.Literal("repo")]),
        repo: Type.Optional(Type.String({ description: "owner/repo, required when scope=repo" })),
        content: Type.String(),
      }),
      execute: async (_id, p) => {
        const { scope, repo, content } = p as { scope: "global" | "repo"; repo?: string; content: string };
        const f = await writeMemory(scope, repo, content);
        updated.push(f);
        return text(`updated ${f}`);
      },
    }),
    defineTool({
      name: "write_skill",
      label: "Write Skill",
      description: "Create/overwrite a reusable skill (step-by-step procedure) as markdown.",
      parameters: Type.Object({
        scope: Type.Union([Type.Literal("global"), Type.Literal("repo")]),
        repo: Type.Optional(Type.String()),
        name: Type.String(),
        content: Type.String(),
      }),
      execute: async (_id, p) => {
        const { scope, repo, name, content } = p as {
          scope: "global" | "repo";
          repo?: string;
          name: string;
          content: string;
        };
        const f = await writeSkill(scope, repo, name, content);
        updated.push(f);
        return text(`wrote ${f}`);
      },
    }),
  ];

  const loader = new DefaultResourceLoader({
    cwd: config.workspaceDir,
    agentDir: config.agentDir,
    appendSystemPrompt: [REFLECTION_PROMPT],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: config.workspaceDir,
    authStorage,
    modelRegistry,
    model: resolveModel(config.models.orchestrator),
    thinkingLevel: "low",
    sessionManager: SessionManager.inMemory(config.workspaceDir),
    noTools: "builtin",
    customTools: tools,
    resourceLoader: loader,
  });

  const summary = sessions
    .map(
      (s) =>
        `- ${s.ts} [${s.role}] ${s.repo}#${s.number} ${s.ok ? "ok" : "FAILED"}: ${s.summary.slice(0, 300).replace(/\n/g, " ")}${s.prUrl ? ` (${s.prUrl})` : ""}`,
    )
    .join("\n");

  try {
    await session.prompt(
      `Recent autonomous sessions:\n${summary}\n\nCurrent memory files:\n${snap}\n\nUpdate memory and write skills as warranted, then stop.`,
    );
  } catch (err) {
    log.error("reflection turn failed", { err: String(err) });
  } finally {
    session.dispose();
  }

  log.info("reflection done", { sessions: sessions.length, filesUpdated: updated.length });
  if (updated.length) {
    await notify(`:brain: Reflection updated ${updated.length} memory/skill file(s) from ${sessions.length} session(s).`);
  }
}
