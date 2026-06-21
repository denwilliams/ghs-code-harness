import { config } from "./config.js";
import {
  listAssigned,
  listIssueComments,
  listOpenIssues,
  listReviewComments,
} from "./github.js";
import { log } from "./logger.js";
import type { Task } from "./types.js";

/**
 * Inspect every watched repo across all four trigger sources and return the
 * current set of candidate tasks. Deduping against persisted state is the
 * caller's job — this function only describes "what GitHub looks like now".
 */
export async function collectTasks(): Promise<Task[]> {
  const tasks: Task[] = [];
  for (const repo of config.repos) {
    try {
      tasks.push(...(await collectForRepo(repo)));
    } catch (err) {
      log.warn("poll failed for repo", { repo, err: String(err) });
    }
  }
  // Oldest first so we work through a backlog in order.
  return tasks.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

async function collectForRepo(repo: string): Promise<Task[]> {
  const out: Task[] = [];

  // 1. Open issues → triage routing:
  //    - labeled `human`            → ignore entirely
  //    - labeled `agent`            → ready for the coder (labeled-issue)
  //    - assigned to the bot        → handled by the assigned source below; skip here
  //    - otherwise (untriaged)      → send to the triager
  for (const i of await listOpenIssues(repo)) {
    const labels = i.labels ?? [];
    if (labels.includes(config.humanLabel)) continue;
    if ((i.assignees ?? []).includes(config.botLogin)) continue;

    const isLabeled = labels.includes(config.triggerLabel);
    out.push({
      id: `${isLabeled ? "labeled-issue" : "untriaged-issue"}:${repo}#${i.number}`,
      trigger: isLabeled ? "labeled-issue" : "untriaged-issue",
      repo,
      number: i.number,
      isPullRequest: false,
      title: i.title,
      body: `${i.title}\n\n${i.body ?? ""}`.trim(),
      author: i.author.login,
      url: i.url,
      createdAt: new Date(0).toISOString(), // labels have no event time; treat as oldest
    });
  }

  // 2. Issues / PRs assigned to the bot.
  for (const i of await listAssigned(repo, config.botLogin)) {
    out.push({
      id: `assigned:${repo}#${i.number}`,
      trigger: "assigned",
      repo,
      number: i.number,
      isPullRequest: Boolean(i.isPullRequest),
      title: i.title,
      body: `${i.title}\n\n${i.body ?? ""}`.trim(),
      author: i.author.login,
      url: i.url,
      createdAt: new Date(0).toISOString(),
    });
  }

  // 3. Conversation comments that @mention the bot.
  for (const c of await listIssueComments(repo)) {
    if (c.user.login === config.botLogin) continue;
    if (!c.body.includes(config.mention)) continue;
    out.push({
      id: `mention:${repo}:${c.id}`,
      trigger: "mention",
      repo,
      number: c.issueNumber,
      isPullRequest: c.isPullRequest,
      title: `Comment on #${c.issueNumber}`,
      body: c.body,
      author: c.user.login,
      url: c.html_url,
      createdAt: c.created_at,
    });
  }

  // 4. PR review (diff-line) comments that @mention the bot.
  for (const c of await listReviewComments(repo)) {
    if (c.user.login === config.botLogin) continue;
    if (!c.body.includes(config.mention)) continue;
    out.push({
      id: `review-comment:${repo}:${c.id}`,
      trigger: "review-comment",
      repo,
      number: c.issueNumber,
      isPullRequest: true,
      title: `Review comment on #${c.issueNumber}`,
      body: c.body,
      author: c.user.login,
      url: c.html_url,
      createdAt: c.created_at,
    });
  }

  return out;
}
