import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/**
 * Durable dedupe store: remembers which task ids have already been handled so
 * a restart or overlapping poll never re-runs the same work.
 */
interface StateShape {
  processed: string[];
  /** ISO time the loop last completed a poll. */
  lastPollAt?: string;
  /** ISO time the harness last ran reflection. */
  lastReflectionAt?: string;
}

let state: StateShape = { processed: [] };
let seen = new Set<string>();

/** Returns true if prior state existed (i.e. this is NOT a cold start). */
export async function loadState(): Promise<boolean> {
  try {
    const raw = await readFile(config.stateFile, "utf8");
    state = JSON.parse(raw) as StateShape;
    seen = new Set(state.processed);
    log.info("state loaded", { processed: seen.size });
    return true;
  } catch {
    log.info("no prior state, starting fresh");
    state = { processed: [] };
    seen = new Set();
    return false;
  }
}

export function isProcessed(id: string): boolean {
  return seen.has(id);
}

export async function markProcessed(id: string): Promise<void> {
  if (seen.has(id)) return;
  seen.add(id);
  state.processed.push(id);
  // Bound growth; keep the most recent 5000 ids.
  if (state.processed.length > 5000) {
    state.processed = state.processed.slice(-5000);
    seen = new Set(state.processed);
  }
  await persist();
}

export async function setLastPoll(): Promise<void> {
  state.lastPollAt = new Date().toISOString();
  await persist();
}

/** Forget a processed id so the task is eligible to run again (stale recovery). */
export async function unmarkProcessed(id: string): Promise<void> {
  if (!seen.has(id)) return;
  seen.delete(id);
  state.processed = state.processed.filter((x) => x !== id);
  await persist();
}

export function getLastReflection(): number {
  return state.lastReflectionAt ? Date.parse(state.lastReflectionAt) : 0;
}

export async function setLastReflection(): Promise<void> {
  state.lastReflectionAt = new Date().toISOString();
  await persist();
}

async function persist(): Promise<void> {
  await mkdir(dirname(config.stateFile), { recursive: true });
  await writeFile(config.stateFile, JSON.stringify(state), "utf8");
}
