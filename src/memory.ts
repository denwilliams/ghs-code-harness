import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "./config.js";

/**
 * Persistent, human-editable knowledge that is auto-loaded into agent context,
 * stored on the data volume:
 *   memory/global.md          — applies everywhere
 *   memory/<repo>.md          — applies to one repo
 *   skills/global/*.md        — reusable procedures, everywhere
 *   skills/<repo>/*.md        — reusable procedures, one repo
 * Memory = freeform notes/conventions; skills = step-by-step procedures.
 * Both are maintained by the daily reflection agent (or by hand).
 */

export const memoryDir = (): string => join(config.dataDir, "memory");
export const skillsDir = (): string => join(config.dataDir, "skills");
export const repoSlug = (repo: string): string => repo.split("/").pop() ?? repo;

async function readIf(path: string): Promise<string> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return "";
  }
}

/**
 * The operator's editable danger policy — what "risky to merge autonomously"
 * means for them. Global (policy/danger.md) + per-repo (policy/danger.<slug>.md).
 * Danger is subjective, so this is the source of truth the judge model applies;
 * the built-in rubric is only a fallback when no policy is written.
 */
export const policyDir = (): string => join(config.dataDir, "policy");

export async function loadDangerPolicy(repo?: string): Promise<string> {
  const parts: string[] = [];
  const g = await readIf(join(policyDir(), "danger.md"));
  if (g) parts.push(g);
  if (repo) {
    const r = await readIf(join(policyDir(), `danger.${repoSlug(repo)}.md`));
    if (r) parts.push(`Repo-specific policy for ${repo} (takes precedence):\n${r}`);
  }
  return parts.join("\n\n");
}

/** Combined memory to inject for a repo: global first, then repo-specific. */
export async function loadMemory(repo?: string): Promise<string> {
  const parts: string[] = [];
  const g = await readIf(join(memoryDir(), "global.md"));
  if (g) parts.push(`## Global memory\n${g}`);
  if (repo) {
    const r = await readIf(join(memoryDir(), `${repoSlug(repo)}.md`));
    if (r) parts.push(`## Memory for ${repo}\n${r}`);
  }
  return parts.length ? `# Operator memory (learned context — apply it)\n\n${parts.join("\n\n")}` : "";
}

async function skillFiles(repo?: string): Promise<string[]> {
  const out: string[] = [];
  const dirs = [join(skillsDir(), "global"), repo ? join(skillsDir(), repoSlug(repo)) : ""].filter(Boolean) as string[];
  for (const dir of dirs) {
    try {
      for (const e of await readdir(dir)) if (e.endsWith(".md")) out.push(join(dir, e));
    } catch {
      /* dir absent */
    }
  }
  return out;
}

/** Combined skills to inject (global + repo), capped to keep context bounded. */
export async function loadSkills(repo?: string): Promise<string> {
  const blocks: string[] = [];
  let total = 0;
  for (const f of await skillFiles(repo)) {
    const c = await readIf(f);
    if (!c) continue;
    if (total + c.length > 24_000) break;
    total += c.length;
    blocks.push(c);
  }
  return blocks.length ? `# Skills (reusable procedures — use when relevant)\n\n${blocks.join("\n\n---\n\n")}` : "";
}

export async function writeMemory(scope: "global" | "repo", repo: string | undefined, content: string): Promise<string> {
  await mkdir(memoryDir(), { recursive: true });
  const file = join(memoryDir(), scope === "global" ? "global.md" : `${repoSlug(repo ?? "")}.md`);
  await writeFile(file, `${content.trim()}\n`, "utf8");
  return file;
}

export async function writeSkill(
  scope: "global" | "repo",
  repo: string | undefined,
  name: string,
  content: string,
): Promise<string> {
  const dir = join(skillsDir(), scope === "global" ? "global" : repoSlug(repo ?? ""));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${name.replace(/[^a-z0-9-]+/gi, "-").toLowerCase().replace(/^-|-$/g, "") || "skill"}.md`);
  await writeFile(file, `${content.trim()}\n`, "utf8");
  return file;
}

/** Snapshot of current memory + skills, for the reflection agent's context. */
export async function snapshot(repos: string[]): Promise<string> {
  const parts: string[] = [];
  parts.push(`### memory/global.md\n${(await readIf(join(memoryDir(), "global.md"))) || "(empty)"}`);
  for (const repo of repos) {
    parts.push(`### memory/${repoSlug(repo)}.md\n${(await readIf(join(memoryDir(), `${repoSlug(repo)}.md`))) || "(empty)"}`);
  }
  return parts.join("\n\n");
}
