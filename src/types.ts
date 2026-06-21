/** A unit of work detected on GitHub that the agent should act on. */
export interface Task {
  /** Stable dedupe key, e.g. "comment:owner/repo:123456". */
  id: string;
  /** What kind of GitHub signal triggered this task. */
  trigger: "untriaged-issue" | "labeled-issue" | "mention" | "review-comment" | "assigned";
  repo: string; // "owner/repo"
  /** Issue or PR number the task is attached to. */
  number: number;
  /** True when `number` refers to a pull request rather than an issue. */
  isPullRequest: boolean;
  title: string;
  /** The instruction text the agent should act on. */
  body: string;
  author: string;
  url: string;
  createdAt: string; // ISO timestamp
}

/** Result returned by the agent runner for a single task. */
export interface TaskResult {
  ok: boolean;
  summary: string;
  prUrl?: string;
  steps: number;
  error?: string;
}
