import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import { config } from "../config.js";
import { run } from "../exec.js";
import { log } from "../logger.js";
import { loadDangerPolicy } from "../memory.js";
import { authStorage, modelRegistry, resolveModel } from "./model.js";

/**
 * Resolve the danger policy, repo-first:
 *   1. repo-local .agent/danger.md (or docs/danger.md) — version-controlled, team-owned
 *   2. harness-side operator policy (/data/policy) — fallback for repos without one
 *   3. built-in default rubric (handled by the caller)
 */
async function resolvePolicy(repo: string, workdir: string): Promise<{ policy: string; source: string }> {
  for (const rel of [".agent/danger.md", "docs/danger.md", ".github/danger.md"]) {
    try {
      const text = (await readFile(join(workdir, rel), "utf8")).trim();
      if (text) return { policy: text, source: `repo:${rel}` };
    } catch {
      /* not present */
    }
  }
  const fromData = await loadDangerPolicy(repo);
  if (fromData) return { policy: fromData, source: "harness:/data/policy" };
  return { policy: "", source: "default-rubric" };
}

export interface Danger {
  level: "high" | "low";
  reasons: string[];
}

/** Fallback rubric, used only when the operator hasn't written a danger policy. */
const DEFAULT_RUBRIC = `Default risk guidance (the operator has not written a custom policy):
HIGH (hold for human): changes that could break/alter EXISTING behaviour, or touch database
migrations/schema/data, auth/permissions/security/secrets, payments/billing, infra/deploy/CI/config,
dependency/version bumps, deletions or substantial rewrites, or anything hard to roll back.
LOW (auto-merge): additive, self-contained work — new features in new files, tests, docs, styling,
small localized edits that don't alter critical existing behaviour.`;

function rubric(policy: string): string {
  return `You are a release-risk classifier for an autonomous coding agent. Given a PR diff, decide
whether it is safe to MERGE AUTONOMOUSLY (no human review) or must be HELD for a human.

Risk is SUBJECTIVE and defined by the operator's policy below — apply IT, not your own defaults.
Reason about what the change actually DOES; do not judge by size alone (a tiny diff can be
high-risk, a large one low-risk). When genuinely uncertain, choose HIGH.

=== Operator danger policy ===
${policy || DEFAULT_RUBRIC}
=== end policy ===

Respond with ONLY a JSON object, no prose:
{"level":"high"|"low","reasons":["short reason citing files",...]}`;
}

function names(out: string): string[] {
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

/** Cheap deterministic hints to hand the model alongside the diff. */
async function gatherDiff(workdir: string, range: string): Promise<{ stat: string; patch: string; deletions: string[] }> {
  const [stat, patch, del] = await Promise.all([
    run("git", ["diff", "--stat", range], { cwd: workdir }),
    run("git", ["diff", range], { cwd: workdir }),
    run("git", ["diff", "--name-only", "--diff-filter=D", range], { cwd: workdir }),
  ]);
  const full = patch.stdout;
  const clipped = full.length > 24_000 ? full.slice(0, 24_000) + "\n…[diff truncated]" : full;
  return { stat: stat.stdout.trim(), patch: clipped, deletions: names(del.stdout) };
}

function parseVerdict(text: string): Danger | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as { level?: string; reasons?: unknown };
    const level = o.level === "low" ? "low" : o.level === "high" ? "high" : null;
    if (!level) return null;
    const reasons = Array.isArray(o.reasons) ? o.reasons.map(String).slice(0, 25) : [];
    return { level, reasons };
  } catch {
    return null;
  }
}

/**
 * Assess merge risk by having the judge model READ the diff and reason about it,
 * applying the operator's (subjective, per-repo, editable) danger policy.
 * Fails safe to HIGH if the diff is unavailable or the model can't be parsed.
 */
export async function assessDanger(repo: string, workdir: string, baseBranch: string): Promise<Danger> {
  const range = `${baseBranch}...HEAD`;
  let diff: { stat: string; patch: string; deletions: string[] };
  try {
    diff = await gatherDiff(workdir, range);
  } catch (err) {
    log.warn("danger: diff unavailable, defaulting HIGH", { err: String(err) });
    return { level: "high", reasons: ["could not read the diff to assess risk"] };
  }
  if (!diff.patch.trim()) return { level: "low", reasons: ["no changes"] };

  try {
    const { policy, source } = await resolvePolicy(repo, workdir);
    log.info("danger policy source", { source });
    const loader = new DefaultResourceLoader({
      cwd: workdir,
      agentDir: config.agentDir,
      systemPrompt: rubric(policy),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: workdir,
      authStorage,
      modelRegistry,
      model: resolveModel(config.models.judge),
      thinkingLevel: "low",
      sessionManager: SessionManager.inMemory(workdir),
      noTools: "all",
      resourceLoader: loader,
    });

    let text = "";
    const unsub = session.subscribe((e: any) => {
      if (e?.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") {
        text += e.assistantMessageEvent.delta ?? "";
      }
    });
    try {
      await session.prompt(
        `Classify the merge risk of this PR.\n\n--- diff --stat ---\n${diff.stat}\n` +
          (diff.deletions.length ? `\nDeleted files: ${diff.deletions.join(", ")}\n` : "") +
          `\n--- diff ---\n${diff.patch}`,
      );
    } finally {
      unsub();
    }
    session.dispose();

    const verdict = parseVerdict(text);
    if (!verdict) {
      log.warn("danger: unparseable verdict, defaulting HIGH", { text: text.slice(0, 200) });
      return { level: "high", reasons: ["risk classifier returned no clear verdict"] };
    }
    log.info("danger verdict", { level: verdict.level, reasons: verdict.reasons.length });
    return verdict;
  } catch (err) {
    log.warn("danger: judge failed, defaulting HIGH", { err: String(err) });
    return { level: "high", reasons: ["risk classifier error"] };
  }
}
