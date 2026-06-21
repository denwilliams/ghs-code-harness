import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { config } from "../config.js";
import { run } from "../exec.js";
import { cloneRepo, postComment, prHeadBranch, setupGit } from "../github.js";
import { log } from "../logger.js";
import { notify } from "../slack.js";
import type { Task, TaskResult } from "../types.js";
import { authStorage, modelRegistry, resolveModel, type Role } from "./model.js";
import { systemPromptFor, taskPrompt } from "./prompt.js";
import { customToolsFor, toolAllowlist, type AgentContext } from "./tools.js";
import { recordUsage } from "../usage.js";
import { loadMemory, loadSkills } from "../memory.js";
import { recordSession } from "../sessions.js";
import { acquireLock } from "../locks.js";
import { appendTicketLog, loadTicketLog } from "../tickets.js";
import { guardFactory } from "./guard.js";

let gitReady = false;

/** Reasoning effort per role: coder thinks hardest, triager least. */
const THINKING: Record<Role, "high" | "medium" | "low"> = {
  coder: "high",
  reviewer: "medium",
  triager: "low",
};

/**
 * Global single-flight lock. Even if the orchestrator emits several dispatch
 * calls at once, the actual subagents run strictly one at a time.
 */
let chain: Promise<unknown> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = chain.then(fn, fn);
  chain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Spawn a fresh, isolated Pi subagent to run one task to completion. Each call
 * is a brand-new AgentSession (its own context); the only persistent state is
 * the cloned workspace, which is deleted afterwards.
 */
export function spawnSubagent(task: Task, role: Role, notes?: string): Promise<TaskResult> {
  return withLock(() => runOne(task, role, notes));
}

async function runOne(task: Task, role: Role, notes?: string): Promise<TaskResult> {
  if (!gitReady) {
    await setupGit();
    gitReady = true;
  }

  const workdir = join(config.workspaceDir, `${task.repo.replace("/", "_")}-${task.number}-${shortId()}`);
  await rm(workdir, { recursive: true, force: true });

  // Lock with a heartbeat so a dead process leaves a detectable stale lock.
  const lock = await acquireLock({ taskId: task.id, repo: task.repo, number: task.number, role, workdir });

  try {
    await notify(`:hammer_and_wrench: ${role} subagent starting on ${task.repo}#${task.number}`);
    log.info("subagent start", { role, repo: task.repo, number: task.number, model: config.models[role] });
    await cloneRepo(task.repo, workdir);
    await configureIdentity(workdir);

    const { branch, baseBranch } = await prepareBranch(task, role, workdir);
    const ctx: AgentContext = {
      repo: task.repo,
      number: task.number,
      isPullRequest: task.isPullRequest,
      workdir,
      branch,
      baseBranch,
    };

    // Role instructions + learned memory/skills ride in as appended system
    // prompts so Pi's own tool-use guidance is preserved underneath.
    await mkdir(config.agentDir, { recursive: true });
    const [memory, skills, history] = await Promise.all([
      loadMemory(task.repo),
      loadSkills(task.repo),
      loadTicketLog(task.repo, task.number),
    ]);
    const resourceLoader = new DefaultResourceLoader({
      cwd: workdir,
      agentDir: config.agentDir,
      appendSystemPrompt: [systemPromptFor(role, ctx), memory, skills, history].filter(Boolean),
      noExtensions: true, // don't load the cloned repo's own (untrusted) extensions
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [guardFactory], // …but DO inject our deterministic tool-call guard
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: workdir,
      authStorage,
      modelRegistry,
      model: resolveModel(config.models[role]),
      thinkingLevel: THINKING[role],
      sessionManager: SessionManager.inMemory(workdir),
      tools: toolAllowlist(ctx, role),
      customTools: customToolsFor(ctx, role),
      resourceLoader,
    });

    let finalText = "";
    const unsubscribe = session.subscribe((event: any) => {
      if (event?.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
        finalText += event.assistantMessageEvent.delta ?? "";
      }
    });

    // Hard timeout: if the run hangs, abort the Pi session so it can't freeze
    // the whole harness (which polls serially, one agent at a time).
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log.warn("subagent timeout — aborting", { role, repo: task.repo, number: task.number });
      void session.abort().catch(() => {});
    }, config.subagentTimeoutMs);

    try {
      await session.prompt(taskPrompt(task, role, notes));
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }
    if (timedOut) throw new Error(`subagent exceeded ${Math.round(config.subagentTimeoutMs / 60000)}m timeout and was aborted`);

    const steps = session.messages.length;
    const summary = finalText.trim() || "Subagent ended without a text summary.";
    const stats = session.getSessionStats();
    session.dispose();
    await recordUsage({
      ts: new Date().toISOString(),
      kind: "subagent",
      role,
      repo: task.repo,
      number: task.number,
      model: config.models[role],
      ...stats.tokens,
      cost: stats.cost,
    });
    log.info("subagent done", {
      role,
      repo: task.repo,
      number: task.number,
      steps,
      tokens: stats.tokens.total,
      prUrl: ctx.prUrl,
    });

    await safeComment(task, `🤖 ${role} done.\n\n${summary}${ctx.prUrl ? `\n\nPR: ${ctx.prUrl}` : ""}`);
    await notify(
      `:white_check_mark: ${role} finished ${task.repo}#${task.number}${ctx.prUrl ? ` — ${ctx.prUrl}` : ""}`,
    );
    const now = new Date().toISOString();
    await recordSession({ ts: now, role, repo: task.repo, number: task.number, ok: true, summary, prUrl: ctx.prUrl });
    await appendTicketLog(task.repo, task.number, {
      ts: now,
      role,
      trigger: task.trigger,
      ok: true,
      summary,
      prUrl: ctx.prUrl,
    });
    return { ok: true, summary, prUrl: ctx.prUrl, steps };
  } catch (err) {
    const msg = String(err);
    log.error("subagent failed", { role, repo: task.repo, number: task.number, err: msg });
    await safeComment(task, `🤖 ${role} hit an error and stopped:\n\n\`\`\`\n${msg.slice(0, 1500)}\n\`\`\``);
    await notify(`:x: ${role} task ${task.repo}#${task.number} failed: ${msg.slice(0, 300)}`);
    const now = new Date().toISOString();
    await recordSession({ ts: now, role, repo: task.repo, number: task.number, ok: false, summary: msg.slice(0, 500) });
    await appendTicketLog(task.repo, task.number, { ts: now, role, trigger: task.trigger, ok: false, summary: msg.slice(0, 500) });
    return { ok: false, summary: msg, steps: 0, error: msg };
  } finally {
    await lock.release();
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}

async function configureIdentity(workdir: string): Promise<void> {
  await run("git", ["config", "user.name", config.botLogin], { cwd: workdir });
  await run("git", ["config", "user.email", `${config.botLogin}@users.noreply.github.com`], { cwd: workdir });
}

/**
 * Check out the right branch for the role:
 * - reviewer / PR follow-up → the PR's head branch
 * - coder on an issue       → a fresh agent/* branch
 * - triager                 → stay on the default branch (read-only)
 */
async function prepareBranch(
  task: Task,
  role: Role,
  workdir: string,
): Promise<{ branch: string; baseBranch: string }> {
  const defaultBranch = (await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workdir })).stdout.trim();

  if (task.isPullRequest) {
    const head = await prHeadBranch(task.repo, task.number);
    const fetch = await run("git", ["fetch", "origin", head], { cwd: workdir });
    if (fetch.code === 0) {
      await run("git", ["checkout", head], { cwd: workdir });
      return { branch: head, baseBranch: role === "reviewer" ? defaultBranch : head };
    }
    log.warn("could not fetch PR head, staying on default", { head });
  }

  if (role === "coder") {
    const branch = `agent/${task.number}-${shortId()}`;
    await run("git", ["checkout", "-b", branch], { cwd: workdir });
    return { branch, baseBranch: defaultBranch };
  }

  return { branch: defaultBranch, baseBranch: defaultBranch };
}

async function safeComment(task: Task, body: string): Promise<void> {
  try {
    await postComment(task.repo, task.number, body);
  } catch (err) {
    log.warn("failed to post closing comment", { err: String(err) });
  }
}

function shortId(): string {
  return Math.random().toString(36).slice(2, 8);
}
