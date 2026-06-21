import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";
import { log } from "./logger.js";
import { repoSlug } from "./memory.js";

/**
 * Append-only, human-readable log per issue/PR, persisted on the volume at
 * tickets/<repo>/<number>.md. It accumulates across every run on that ticket so
 * (a) humans get an audit trail and (b) a later subagent is given the ticket's
 * history as context — giving continuity across separate triggers (e.g. a
 * follow-up @mention knows what the earlier coder already did).
 */

const ticketFile = (repo: string, number: number): string =>
  join(config.dataDir, "tickets", repoSlug(repo), `${number}.md`);

export interface TicketEntry {
  ts: string; // ISO
  role: string;
  trigger: string;
  ok: boolean;
  summary: string;
  prUrl?: string;
}

export async function appendTicketLog(repo: string, number: number, e: TicketEntry): Promise<void> {
  try {
    const file = ticketFile(repo, number);
    await mkdir(join(config.dataDir, "tickets", repoSlug(repo)), { recursive: true });
    const block =
      `\n## ${e.ts} — ${e.role} (${e.trigger}) — ${e.ok ? "ok" : "FAILED"}\n` +
      `${e.summary.trim()}\n` +
      (e.prUrl ? `PR: ${e.prUrl}\n` : "");
    await appendFile(file, block, "utf8");
  } catch (err) {
    log.warn("ticket log append failed", { repo, number, err: String(err) });
  }
}

/** The ticket's prior history, for injection into a subagent's context. */
export async function loadTicketLog(repo: string, number: number): Promise<string> {
  try {
    const body = (await readFile(ticketFile(repo, number), "utf8")).trim();
    if (!body) return "";
    // Cap to keep context bounded — keep the most recent tail.
    const clipped = body.length > 8000 ? "…(earlier history trimmed)…\n" + body.slice(-8000) : body;
    return `# History of ${repo}#${number} (prior agent actions on THIS ticket — build on them, don't repeat)\n\n${clipped}`;
  } catch {
    return "";
  }
}
