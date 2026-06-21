import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { log } from "../logger.js";

/**
 * Deterministic tool-call guardrail, injected as a Pi extension. Pi's built-in
 * `bash` runs anything, so the danger gate (which lives in the merge_pull_request
 * tool) could be bypassed by the agent merging via `gh pr merge` in bash. This
 * hook inspects EVERY tool call and blocks the dangerous ones at the enforcement
 * layer — constrain by mechanism, not by prompt.
 */
const DENY: { re: RegExp; why: string }[] = [
  { re: /\bgh\s+pr\s+merge\b/, why: "merging PRs via bash bypasses the danger gate — use the merge_pull_request tool" },
  { re: /\/(pulls|repos)\/[^\s"']*\/merge(s)?\b/, why: "merging via the GitHub API bypasses the danger gate" },
  { re: /\bgh\s+pr\s+review\b/, why: "agents must not submit PR reviews/approvals" },
  { re: /\bgit\s+push\b[^\n]*\b(HEAD:)?(main|master)\b/, why: "pushing to the default branch is not allowed — push your feature branch and open a PR" },
  { re: /\bgit\s+push\b[^\n]*--force(-with-lease)?\b/, why: "force-push is not allowed" },
  { re: /\brm\s+-rf\s+(\/(?!\w)|~)/, why: "destructive recursive delete" },
  { re: /:\s*\(\s*\)\s*\{.*\};/, why: "fork bomb" },
  { re: /\bmkfs\b|\bdd\s+if=/, why: "destructive disk command" },
  { re: /\b(shutdown|reboot|halt)\b/, why: "power/host command" },
];

export function guardFactory(pi: ExtensionAPI): void {
  pi.on("tool_call", (event: ToolCallEvent): ToolCallEventResult | undefined => {
    // Field-agnostic: inspect the whole input payload (bash command, api args, …).
    const text = JSON.stringify((event as { input?: unknown }).input ?? {});
    for (const d of DENY) {
      if (d.re.test(text)) {
        log.warn("guard blocked tool call", { tool: (event as { toolName?: string }).toolName, why: d.why });
        return { block: true, reason: `Blocked by harness guardrail: ${d.why}.` };
      }
    }
    return undefined;
  });
}
