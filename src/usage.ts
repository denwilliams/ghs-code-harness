import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/** One token-usage event, appended as a line to data/usage.jsonl. */
export interface UsageRecord {
  ts: string; // ISO
  kind: "subagent" | "orchestrator";
  role?: string;
  repo?: string;
  number?: number;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  /** Pi's cost estimate (USD, from list pricing — informational under a subscription). */
  cost: number;
}

/** Token counts as returned by Pi's SessionStats. */
export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export const usageFile = (): string => join(config.dataDir, "usage.jsonl");

export async function recordUsage(rec: UsageRecord): Promise<void> {
  try {
    await mkdir(config.dataDir, { recursive: true });
    await appendFile(usageFile(), JSON.stringify(rec) + "\n", "utf8");
  } catch (err) {
    log.warn("usage record failed", { err: String(err) });
  }
}
