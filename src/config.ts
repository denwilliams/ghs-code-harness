/** Centralised, validated environment configuration. */
import { join } from "node:path";

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v.trim();
}

function optional(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() !== "" ? v.trim() : fallback;
}

function list(name: string): string[] {
  return optional(name, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const botLogin = required("BOT_LOGIN");

/**
 * Single root for ALL persistent state so the container needs exactly one
 * volume mount (-v ./data:/data). Everything below derives from it.
 */
const dataDir = optional("DATA_DIR", "/data");
const agentDir = optional("AGENT_DIR", join(dataDir, "pi")); // Pi config (auth.json, models.json)

export const config = {
  /** GitHub PAT / app token. Consumed by the `gh` CLI and git via GH_TOKEN. */
  ghToken: required("GH_TOKEN"),

  /** The bot's own GitHub login — used to detect assignments and mentions. */
  botLogin,

  /** Repositories to watch, e.g. ["acme/api", "acme/web"]. */
  repos: (() => {
    const r = list("REPOS");
    if (r.length === 0) throw new Error("REPOS must list at least one owner/repo");
    return r;
  })(),

  /** Label that marks an issue as work for the agent (set by triager or a human). */
  triggerLabel: optional("TRIGGER_LABEL", "agent"),

  /** Label marking an issue as human-only; the harness never acts on these. */
  humanLabel: optional("HUMAN_LABEL", "human"),

  /** Phrase that triggers the agent when found in a comment. */
  mention: optional("MENTION", `@${botLogin}`),

  /**
   * Default provider for any model id written without a "provider:" prefix.
   * "openai-codex" = ChatGPT/Codex subscription auth (cheap); "openai" = API key.
   */
  aiProvider: optional("AI_PROVIDER", "openai-codex"),

  /** OAuth provider id used by `npm run login` to authenticate the subscription. */
  oauthProvider: optional("OAUTH_PROVIDER", "openai-codex"),

  /**
   * Per-role models. Each role runs its own model so cost/capability can be
   * tuned independently. Defaults are subscription (openai-codex) models.
   */
  models: {
    orchestrator: optional("ORCHESTRATOR_MODEL", "gpt-5.4-mini"),
    coder: optional("CODER_MODEL", "gpt-5.5"),
    reviewer: optional("REVIEWER_MODEL", "gpt-5.4"),
    triager: optional("TRIAGER_MODEL", "gpt-5.4-mini"),
    /** Reads a PR diff and reasons about merge risk (the danger gate). */
    judge: optional("JUDGE_MODEL", "gpt-5.4"),
  },

  /** Slack bot token (xoxb-…) + target channel for outbound notifications. */
  slackBotToken: process.env.SLACK_BOT_TOKEN?.trim() ?? "",
  slackChannel: process.env.SLACK_CHANNEL?.trim() ?? "",

  pollIntervalMs: Number(optional("POLL_INTERVAL_MS", "30000")),

  /** How often the harness reflects on recent sessions to update memory/skills. */
  reflectionIntervalHours: Number(optional("REFLECTION_INTERVAL_HOURS", "24")),

  /** Hard cap on a single subagent run; aborted past this so a hang can't freeze the harness. */
  subagentTimeoutMs: Number(optional("SUBAGENT_TIMEOUT_MS", "900000")),

  /** How often an active task touches its lock file (liveness heartbeat). */
  heartbeatMs: Number(optional("HEARTBEAT_MS", "30000")),
  /** A lock older than this (no heartbeat) is considered stale — its process died. */
  staleLockMs: Number(optional("STALE_LOCK_MS", "300000")),

  /** Everything persistent lives under dataDir (single volume mount). */
  dataDir,
  agentDir,
  /** Per-task repo clones (ephemeral, but kept inside dataDir for one mount). */
  workspaceDir: optional("WORKSPACE_DIR", join(dataDir, "workspace")),
  /** Persisted dedupe state. */
  stateFile: optional("STATE_FILE", join(dataDir, "state.json")),
  /** Pi credential + custom-model files (live inside agentDir). */
  authPath: join(agentDir, "auth.json"),
  modelsPath: join(agentDir, "models.json"),

  /** "squash" | "merge" | "rebase". */
  mergeMethod: optional("MERGE_METHOD", "squash"),
  /**
   * When true, the coder deliberately merges its own LOW-danger PRs (immediate
   * squash merge) after opening them. High-danger PRs are never auto-merged.
   * (GitHub's native auto-merge is not used — it needs branch protection.)
   * Falls back to the legacy AUTO_MERGE var for compatibility.
   */
  agentMerge: optional("AGENT_MERGE", optional("AUTO_MERGE", "true")) === "true",
} as const;

export type Config = typeof config;
