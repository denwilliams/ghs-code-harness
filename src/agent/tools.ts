import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { config } from "../config.js";
import { addLabels, createPr, hasSignoff, mergePr, postComment } from "../github.js";
import { notify } from "../slack.js";
import { assessDanger } from "./danger.js";
import { captureUi } from "./screenshots.js";
import type { Role } from "./model.js";

/** Per-task execution context shared with the custom tools via closure. */
export interface AgentContext {
  repo: string;
  number: number;
  isPullRequest: boolean;
  workdir: string;
  branch: string;
  baseBranch: string;
  /** Set by open_pull_request. */
  prUrl?: string;
  prNumber?: number;
  dangerLevel?: "high" | "low";
}

/** Pi tool results are content blocks; wrap a status string as text. */
function text(s: string) {
  return { content: [{ type: "text" as const, text: s }], details: {} };
}

// Pi ships the coding tools (read/write/edit/bash/grep/find/ls). These custom
// tools add only the product-specific GitHub actions Pi can't know about.

function openPullRequest(ctx: AgentContext): ToolDefinition {
  return defineTool({
    name: "open_pull_request",
    label: "Open Pull Request",
    description:
      "Open a PR for committed+pushed work on the current branch. Does NOT merge — call merge_pull_request afterwards for low-danger PRs. Call only after a clean build/test.",
    parameters: Type.Object({
      title: Type.String(),
      body: Type.String({ description: "Markdown: what changed and why." }),
    }),
    execute: async (_id, p) => {
      const { title, body } = p as { title: string; body: string };
      try {
        // Deterministic danger check on the actual diff — not the model's say-so.
        const danger = await assessDanger(ctx.repo, ctx.workdir, ctx.baseBranch);
        ctx.dangerLevel = danger.level;

        // Ensure issue-originated PRs auto-close their issue on merge.
        let finalBody = body;
        if (!ctx.isPullRequest) {
          const linked = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+#${ctx.number}\\b`, "i");
          if (!linked.test(body)) finalBody = `${body}\n\nCloses #${ctx.number}`;
        }
        const pr = await createPr(ctx.repo, ctx.workdir, { title, body: finalBody, base: ctx.baseBranch, head: ctx.branch });
        ctx.prUrl = pr.url;
        ctx.prNumber = pr.number;

        if (danger.level === "high") {
          await addLabels(ctx.repo, pr.number, ["danger:high", "review:needs-signoff"]).catch(() => {});
          await postComment(
            ctx.repo,
            pr.number,
            `⚠️ **High-danger PR — will NOT be merged by the agent; human sign-off required.**\n\nReasons:\n${danger.reasons.map((r) => `- ${r}`).join("\n")}\n\nA maintainer: review, then add the \`review:signed-off\` label (or comment \`/agent signoff\`) and merge.`,
          );
          await notify(`:warning: HIGH-danger PR <${pr.url}|#${pr.number}> on ${ctx.repo} — held for human sign-off`);
          return text(`Opened PR ${pr.url} — HIGH danger (${danger.reasons.length} reasons). Do NOT merge; human sign-off required.`);
        }

        await addLabels(ctx.repo, pr.number, ["danger:low"]).catch(() => {});
        await notify(`:rocket: Opened PR <${pr.url}|#${pr.number}> on ${ctx.repo}`);
        return text(`Opened PR ${pr.url} (LOW danger). Call merge_pull_request to merge it.`);
      } catch (err) {
        return text(`error opening PR: ${String(err)}`);
      }
    },
  });
}

function mergePullRequest(ctx: AgentContext): ToolDefinition {
  return defineTool({
    name: "merge_pull_request",
    label: "Merge Pull Request",
    description:
      "Deliberately merge the PR you opened (immediate squash merge). Refused for high-danger PRs unless a human has signed off.",
    parameters: Type.Object({
      prNumber: Type.Optional(Type.Integer({ description: "Defaults to the PR you just opened" })),
    }),
    execute: async (_id, p) => {
      const num = (p as { prNumber?: number }).prNumber ?? ctx.prNumber;
      if (!num) return text("no PR to merge — open one first");
      if (!config.agentMerge) return text("agent merge is disabled (AGENT_MERGE=false); leaving the PR open for a human");
      // Deterministic gate: high-danger requires human sign-off.
      if (ctx.dangerLevel === "high" && !(await hasSignoff(ctx.repo, num))) {
        return text(`refusing to merge #${num}: HIGH-danger PR requires human sign-off (label review:signed-off or comment /agent signoff)`);
      }
      const res = await mergePr(ctx.repo, num);
      if (res.code !== 0) return text(`merge failed: ${res.stderr.slice(-400)}`);
      await notify(`:white_check_mark: Merged PR #${num} on ${ctx.repo}`);
      return text(`merged PR #${num}`);
    },
  });
}

function captureScreenshots(ctx: AgentContext): ToolDefinition {
  return defineTool({
    name: "capture_screenshots",
    label: "Capture UI Screenshots",
    description:
      "Run the app (per the repo's .agent/preview.json) and post full-page screenshots of the given routes to the PR/issue. Use for UI/visual changes. Best-effort: returns a reason if no recipe or the app can't start.",
    parameters: Type.Object({
      routes: Type.Optional(
        Type.Array(Type.Object({ path: Type.String(), name: Type.String() }), {
          description: "Routes to capture; defaults to those in .agent/preview.json",
        }),
      ),
    }),
    execute: async (_id, p) => {
      const routes = (p as { routes?: { path: string; name: string }[] }).routes;
      const r = await captureUi(ctx, routes);
      return text(r.message);
    },
  });
}

function postCommentTool(ctx: AgentContext): ToolDefinition {
  return defineTool({
    name: "post_comment",
    label: "Post Comment",
    description: "Post a comment back on the triggering issue or pull request.",
    parameters: Type.Object({ body: Type.String() }),
    execute: async (_id, p) => {
      try {
        await postComment(ctx.repo, ctx.number, (p as { body: string }).body);
        return text("comment posted");
      } catch (err) {
        return text(`error: ${String(err)}`);
      }
    },
  });
}

function addLabelsTool(ctx: AgentContext): ToolDefinition {
  return defineTool({
    name: "add_labels",
    label: "Add Labels",
    description: "Add labels to the triggering issue or pull request.",
    parameters: Type.Object({ labels: Type.Array(Type.String(), { minItems: 1 }) }),
    execute: async (_id, p) => {
      try {
        const ls = (p as { labels: string[] }).labels;
        await addLabels(ctx.repo, ctx.number, ls);
        return text(`added labels: ${ls.join(", ")}`);
      } catch (err) {
        return text(`error: ${String(err)}`);
      }
    },
  });
}

/** Custom (product) tools for a role. */
export function customToolsFor(ctx: AgentContext, role: Role): ToolDefinition[] {
  switch (role) {
    case "coder":
      return [
        openPullRequest(ctx),
        mergePullRequest(ctx),
        captureScreenshots(ctx),
        postCommentTool(ctx),
        addLabelsTool(ctx),
      ];
    case "triager":
      return [postCommentTool(ctx), addLabelsTool(ctx)];
    case "reviewer":
    default:
      // Comments + labels (for the danger/sign-off gate) + screenshots, but never mutates code.
      return [postCommentTool(ctx), addLabelsTool(ctx), captureScreenshots(ctx)];
  }
}

/** Built-in Pi tools enabled for a role (constrain by capability). */
export function builtinToolsFor(role: Role): string[] {
  switch (role) {
    case "coder":
      return ["read", "write", "edit", "bash", "grep", "find", "ls"];
    case "reviewer":
      return ["read", "bash", "grep", "find", "ls"]; // can run tests, can't write
    case "triager":
    default:
      return ["read", "grep", "find", "ls"];
  }
}

/** Full allowlist (built-ins + custom names) to pass to createAgentSession. */
export function toolAllowlist(ctx: AgentContext, role: Role): string[] {
  return [...builtinToolsFor(role), ...customToolsFor(ctx, role).map((t) => t.name)];
}
