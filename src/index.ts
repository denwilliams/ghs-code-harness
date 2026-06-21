import { orchestrator } from "./agent/orchestrator.js";
import { runReflection } from "./agent/reflection.js";
import { config } from "./config.js";
import { log } from "./logger.js";
import { collectTasks } from "./poller.js";
import { getLastReflection, isProcessed, loadState, markProcessed, setLastPoll, setLastReflection, unmarkProcessed } from "./state.js";
import { findStaleLocks, removeLock } from "./locks.js";
import { hasSignoff, isMergeable, listLabeledPrs, mergePr, postComment, removeLabel } from "./github.js";
import { rm } from "node:fs/promises";
import { notify } from "./slack.js";
import type { Task } from "./types.js";

/** Triggers that represent standing work and are always safe to act on. */
const STANDING: Task["trigger"][] = ["untriaged-issue", "labeled-issue", "assigned"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  const hadState = await loadState();
  log.info("harness starting", {
    repos: config.repos,
    provider: config.aiProvider,
    models: config.models,
    coldStart: !hadState,
  });
  await notify(`:satellite: GitHub agent harness online — watching ${config.repos.join(", ")}`);

  let firstCycle = true;
  for (;;) {
    try {
      await recoverStaleLocks();
      await mergeSignedOffPrs();
      const tasks = await collectTasks();
      const toDispatch: Task[] = [];

      for (const task of tasks) {
        if (isProcessed(task.id)) continue;

        // On a cold start, swallow historical conversational triggers so we
        // don't reply to a backlog of old @mentions; standing work still runs.
        if (firstCycle && !hadState && !STANDING.includes(task.trigger)) {
          await markProcessed(task.id);
          log.info("seeded (skipped) historical task", { id: task.id });
          continue;
        }

        // Do NOT mark processed yet — the orchestrator's dispatch/skip tools mark
        // each task only once it has actually acted on it. A task the orchestrator
        // drops stays unprocessed and is re-presented next poll (no silent loss).
        toDispatch.push(task);
      }

      if (toDispatch.length > 0) {
        // The orchestrator suspends the poll loop while it routes work to
        // subagents — only one subagent ever runs at a time.
        log.info("handing tasks to orchestrator", { count: toDispatch.length });
        await orchestrator.handleTasks(toDispatch);
      }

      await setLastPoll();
      await maybeReflect();
    } catch (err) {
      log.error("poll cycle error", { err: String(err) });
    }
    firstCycle = false;
    await sleep(config.pollIntervalMs);
  }
}

/**
 * Detect tasks whose subagent process died mid-run (stale lock, no heartbeat),
 * clean up their orphaned clone, and re-queue them so work is never silently
 * abandoned across a crash/restart.
 */
async function recoverStaleLocks(): Promise<void> {
  const stale = await findStaleLocks();
  for (const lock of stale) {
    log.warn("recovering stale task", { taskId: lock.taskId, repo: lock.repo, number: lock.number, role: lock.role });
    await rm(lock.workdir, { recursive: true, force: true }).catch(() => {});
    await removeLock(lock.taskId);
    await unmarkProcessed(lock.taskId); // eligible to run again
    await notify(`:recycle: Re-queued stale ${lock.role} task ${lock.repo}#${lock.number} (process died mid-run).`);
  }
}

/**
 * Deterministically merge gated PRs once a human has signed off. A high-danger
 * PR is held with `review:needs-signoff`; when it's since been approved (GitHub
 * Approve, the `review:signed-off` label, or `/agent signoff`) and is mergeable,
 * merge it — no subagent, no tokens. This is what turns "Approve" into a merge.
 */
async function mergeSignedOffPrs(): Promise<void> {
  for (const repo of config.repos) {
    let prs: number[];
    try {
      prs = await listLabeledPrs(repo, "review:needs-signoff");
    } catch (err) {
      log.warn("listLabeledPrs failed", { repo, err: String(err) });
      continue;
    }
    for (const number of prs) {
      try {
        if (!(await hasSignoff(repo, number))) continue;
        if (!(await isMergeable(repo, number))) {
          log.info("signed-off PR not mergeable yet", { repo, number });
          continue;
        }
        const res = await mergePr(repo, number);
        if (res.code === 0) {
          await removeLabel(repo, number, "review:needs-signoff").catch(() => {});
          await postComment(repo, number, "✅ Signed off and merged by the harness.").catch(() => {});
          await notify(`:white_check_mark: Merged signed-off PR ${repo}#${number}`);
          log.info("merged signed-off PR", { repo, number });
        }
      } catch (err) {
        log.warn("mergeSignedOffPrs error", { repo, number, err: String(err) });
      }
    }
  }
}

/** Once per reflection interval, review recent sessions to update memory/skills. */
async function maybeReflect(): Promise<void> {
  const dueMs = config.reflectionIntervalHours * 3600 * 1000;
  const last = getLastReflection();
  if (Date.now() - last < dueMs) return;
  const since = last || Date.now() - dueMs;
  log.info("running reflection", { sinceHours: Math.round((Date.now() - since) / 3600000) });
  try {
    await runReflection(since);
  } finally {
    await setLastReflection();
  }
}

main().catch((err) => {
  log.error("fatal", { err: String(err) });
  process.exit(1);
});
