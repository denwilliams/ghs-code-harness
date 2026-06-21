import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";

/** A completed subagent run, appended to sessions.jsonl for daily reflection. */
export interface SessionRecord {
  ts: string; // ISO
  role: string;
  repo: string;
  number: number;
  ok: boolean;
  summary: string;
  prUrl?: string;
}

const file = (): string => join(config.dataDir, "sessions.jsonl");

export async function recordSession(rec: SessionRecord): Promise<void> {
  try {
    await mkdir(config.dataDir, { recursive: true });
    await appendFile(file(), JSON.stringify(rec) + "\n", "utf8");
  } catch (err) {
    log.warn("session record failed", { err: String(err) });
  }
}

export async function readSessionsSince(sinceMs: number): Promise<SessionRecord[]> {
  try {
    const lines = (await readFile(file(), "utf8")).split("\n").filter(Boolean);
    return lines
      .map((l) => JSON.parse(l) as SessionRecord)
      .filter((r) => Date.parse(r.ts) >= sinceMs);
  } catch {
    return [];
  }
}
