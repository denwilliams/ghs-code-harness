import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * Per-task lock files with a liveness heartbeat. While a task runs, its lock is
 * touched every `heartbeatMs`. If the process dies (crash/OOM/kill/restart) the
 * heartbeat stops; on the next poll the harness detects the now-stale lock,
 * cleans up the orphaned clone, and re-queues the task so nothing is silently
 * abandoned. (A hung-but-alive process is handled separately by the run timeout.)
 */
export interface Lock {
  taskId: string;
  repo: string;
  number: number;
  role: string;
  pid: number;
  workdir: string;
  startedAt: string;
  lastHeartbeat: string;
}

const locksDir = (): string => join(config.dataDir, "locks");
const fileFor = (taskId: string): string => join(locksDir(), taskId.replace(/[^a-z0-9]+/gi, "_") + ".json");

export interface LockHandle {
  release(): Promise<void>;
}

export async function acquireLock(meta: Omit<Lock, "pid" | "startedAt" | "lastHeartbeat">): Promise<LockHandle> {
  await mkdir(locksDir(), { recursive: true });
  const file = fileFor(meta.taskId);
  const startedAt = new Date().toISOString();

  const beat = async () => {
    const lock: Lock = { ...meta, pid: process.pid, startedAt, lastHeartbeat: new Date().toISOString() };
    await writeFile(file, JSON.stringify(lock), "utf8").catch(() => {});
  };
  await beat();
  const timer = setInterval(() => void beat(), config.heartbeatMs);
  timer.unref?.();

  return {
    release: async () => {
      clearInterval(timer);
      await unlink(file).catch(() => {});
    },
  };
}

/** Locks whose heartbeat is older than `staleLockMs` — their process is gone. */
export async function findStaleLocks(): Promise<Lock[]> {
  let names: string[];
  try {
    names = await readdir(locksDir());
  } catch {
    return [];
  }
  const stale: Lock[] = [];
  const now = Date.now();
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const lock = JSON.parse(await readFile(join(locksDir(), n), "utf8")) as Lock;
      if (now - Date.parse(lock.lastHeartbeat) > config.staleLockMs) stale.push(lock);
    } catch {
      /* unreadable lock — skip */
    }
  }
  return stale;
}

export async function removeLock(taskId: string): Promise<void> {
  await unlink(fileFor(taskId)).catch(() => {});
}

export async function lockExists(taskId: string): Promise<boolean> {
  try {
    await readFile(fileFor(taskId), "utf8");
    return true;
  } catch {
    return false;
  }
}
