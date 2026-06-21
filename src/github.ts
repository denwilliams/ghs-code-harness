import { config } from "./config.js";
import { run, type ExecResult } from "./exec.js";
import { log } from "./logger.js";

/** Environment that authenticates both `gh` and `git` against GitHub. */
const ghEnv = { GH_TOKEN: config.ghToken, GITHUB_TOKEN: config.ghToken };

/** Run the `gh` CLI and throw on failure. */
async function gh(args: string[], cwd?: string): Promise<string> {
  const res = await run("gh", args, { env: ghEnv, cwd });
  if (res.code !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (${res.code}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

/** Run `gh api` and parse the JSON response. */
async function ghJson<T>(args: string[]): Promise<T> {
  const out = await gh(args);
  return JSON.parse(out) as T;
}

/** One-time git config so `git push` uses the gh credential helper. */
export async function setupGit(): Promise<void> {
  await gh(["auth", "setup-git"]);
}

// ---- Polling sources -------------------------------------------------------

export interface IssueLite {
  number: number;
  title: string;
  body: string;
  url: string;
  author: { login: string };
  isPullRequest?: boolean;
  labels?: string[];
  assignees?: string[];
}

/** All open issues (not PRs) with their labels + assignees, for triage routing. */
export async function listOpenIssues(repo: string): Promise<IssueLite[]> {
  const out = await ghJson<
    {
      number: number;
      title: string;
      body: string;
      url: string;
      author: { login: string };
      labels: { name: string }[];
      assignees: { login: string }[];
    }[]
  >([
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--json",
    "number,title,body,url,author,labels,assignees",
    "--limit",
    "50",
  ]);
  return out.map((i) => ({
    number: i.number,
    title: i.title,
    body: i.body,
    url: i.url,
    author: i.author,
    isPullRequest: false,
    labels: i.labels.map((l) => l.name),
    assignees: i.assignees.map((a) => a.login),
  }));
}

export async function listAssigned(repo: string, login: string): Promise<IssueLite[]> {
  // Covers both issues and PRs assigned to the bot.
  const issues = await ghJson<
    { number: number; title: string; body: string; url: string; author: { login: string } }[]
  >([
    "issue",
    "list",
    "--repo",
    repo,
    "--assignee",
    login,
    "--state",
    "open",
    "--json",
    "number,title,body,url,author",
    "--limit",
    "30",
  ]);
  const prs = await ghJson<
    { number: number; title: string; body: string; url: string; author: { login: string } }[]
  >([
    "pr",
    "list",
    "--repo",
    repo,
    "--assignee",
    login,
    "--state",
    "open",
    "--json",
    "number,title,body,url,author",
    "--limit",
    "30",
  ]);
  return [
    ...issues.map((i) => ({ ...i, isPullRequest: false })),
    ...prs.map((i) => ({ ...i, isPullRequest: true })),
  ];
}

export interface CommentLite {
  id: number;
  body: string;
  user: { login: string };
  created_at: string;
  /** Issue/PR number this comment belongs to. */
  issueNumber: number;
  isPullRequest: boolean;
  html_url: string;
}

/** Issue + PR conversation comments across the repo, newest first. */
export async function listIssueComments(repo: string): Promise<CommentLite[]> {
  const raw = await ghJson<
    {
      id: number;
      body: string;
      user: { login: string };
      created_at: string;
      html_url: string;
      issue_url: string;
    }[]
  >(["api", `/repos/${repo}/issues/comments`, "--paginate=false", "-X", "GET", "-f", "per_page=50", "-f", "sort=created", "-f", "direction=desc"]);
  return raw.map((c) => {
    const num = Number(c.issue_url.split("/").pop());
    // Issue comments API doesn't say PR vs issue; html_url contains /pull/ for PRs.
    return {
      id: c.id,
      body: c.body ?? "",
      user: c.user,
      created_at: c.created_at,
      issueNumber: num,
      isPullRequest: c.html_url.includes("/pull/"),
      html_url: c.html_url,
    };
  });
}

/** PR review (diff-line) comments across the repo, newest first. */
export async function listReviewComments(repo: string): Promise<CommentLite[]> {
  const raw = await ghJson<
    {
      id: number;
      body: string;
      user: { login: string };
      created_at: string;
      html_url: string;
      pull_request_url: string;
    }[]
  >(["api", `/repos/${repo}/pulls/comments`, "--paginate=false", "-X", "GET", "-f", "per_page=50", "-f", "sort=created", "-f", "direction=desc"]);
  return raw.map((c) => ({
    id: c.id,
    body: c.body ?? "",
    user: c.user,
    created_at: c.created_at,
    issueNumber: Number(c.pull_request_url.split("/").pop()),
    isPullRequest: true,
    html_url: c.html_url,
  }));
}

// ---- Actions ---------------------------------------------------------------

export async function postComment(repo: string, number: number, body: string): Promise<void> {
  await gh(["api", `/repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`]);
}

export async function addLabels(repo: string, number: number, labels: string[]): Promise<void> {
  const args = ["api", `/repos/${repo}/issues/${number}/labels`];
  for (const l of labels) args.push("-f", `labels[]=${l}`);
  await gh(args);
}

export async function cloneRepo(repo: string, dir: string): Promise<void> {
  await gh(["repo", "clone", repo, dir, "--", "--depth", "50"]);
}

/** Return the head branch name for a PR. */
export async function prHeadBranch(repo: string, number: number): Promise<string> {
  const { headRefName } = await ghJson<{ headRefName: string }>([
    "pr",
    "view",
    String(number),
    "--repo",
    repo,
    "--json",
    "headRefName",
  ]);
  return headRefName;
}

export interface CreatedPr {
  url: string;
  number: number;
}

export async function createPr(
  repo: string,
  cwd: string,
  opts: { title: string; body: string; base?: string; head: string },
): Promise<CreatedPr> {
  const args = ["pr", "create", "--repo", repo, "--title", opts.title, "--body", opts.body, "--head", opts.head];
  if (opts.base) args.push("--base", opts.base);
  const out = await gh(args, cwd);
  const url = out.trim().split("\n").pop() ?? "";
  const number = Number(url.split("/").pop());
  return { url, number };
}

/** Deliberately merge a PR now (immediate, not GitHub auto-merge). */
export async function mergePr(repo: string, number: number): Promise<ExecResult> {
  const flag =
    config.mergeMethod === "merge" ? "--merge" : config.mergeMethod === "rebase" ? "--rebase" : "--squash";
  const res = await run("gh", ["pr", "merge", String(number), "--repo", repo, flag, "--delete-branch"], {
    env: ghEnv,
  });
  if (res.code !== 0) log.warn("mergePr failed", { repo, number, stderr: res.stderr.trim() });
  return res;
}

/**
 * Human sign-off on a PR, via ANY of:
 *  - a GitHub review Approval (reviewDecision === "APPROVED")   ← the natural one
 *  - the `review:signed-off` label
 *  - a `/agent signoff` comment
 */
export async function hasSignoff(repo: string, number: number): Promise<boolean> {
  try {
    const { labels, comments, reviewDecision } = await ghJson<{
      labels: { name: string }[];
      comments: { body: string }[];
      reviewDecision: string;
    }>(["pr", "view", String(number), "--repo", repo, "--json", "labels,comments,reviewDecision"]);
    if (reviewDecision === "APPROVED") return true;
    if (labels.some((l) => l.name === "review:signed-off")) return true;
    return comments.some((c) => /\/agent\s+signoff/i.test(c.body ?? ""));
  } catch {
    return false;
  }
}

/** Open PR numbers carrying a given label (e.g. review:needs-signoff). */
export async function listLabeledPrs(repo: string, label: string): Promise<number[]> {
  const prs = await ghJson<{ number: number }[]>([
    "pr",
    "list",
    "--repo",
    repo,
    "--label",
    label,
    "--state",
    "open",
    "--json",
    "number",
    "--limit",
    "50",
  ]);
  return prs.map((p) => p.number);
}

/** Whether a PR can be merged right now (no conflicts, not blocked/draft). */
export async function isMergeable(repo: string, number: number): Promise<boolean> {
  try {
    const { mergeable, mergeStateStatus } = await ghJson<{ mergeable: string; mergeStateStatus: string }>([
      "pr",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "mergeable,mergeStateStatus",
    ]);
    return mergeable === "MERGEABLE" && !["BLOCKED", "DIRTY", "DRAFT"].includes(mergeStateStatus);
  } catch {
    return false;
  }
}

/** Remove a label from an issue/PR (best-effort). */
export async function removeLabel(repo: string, number: number, label: string): Promise<void> {
  await run("gh", ["api", "--method", "DELETE", `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`], {
    env: ghEnv,
  });
}

// ---- Image hosting (for screenshots) ---------------------------------------

/**
 * Host an image on a GitHub *release asset* and return its browser_download_url.
 *
 * Why releases and not a branch + raw.githubusercontent.com: for PRIVATE repos,
 * raw URLs are fetched anonymously by GitHub's image proxy (camo) → 404 → broken
 * inline images. Release-asset download URLs are served through GitHub's
 * authenticated proxy, so they render inline for anyone with repo access. PAT-only.
 *
 * @param filePath local path to the image; its basename becomes the asset name.
 */
export async function putReleaseAsset(repo: string, tag: string, filePath: string): Promise<string> {
  const name = filePath.split("/").pop() ?? "asset.png";
  // Ensure the (pre)release exists.
  const exists = await run("gh", ["release", "view", tag, "--repo", repo], { env: ghEnv });
  if (exists.code !== 0) {
    const created = await run(
      "gh",
      ["release", "create", tag, "--repo", repo, "--title", `Agent assets: ${tag}`, "--notes", "Screenshots uploaded by the agent.", "--prerelease"],
      { env: ghEnv },
    );
    if (created.code !== 0 && !/already exists/i.test(created.stderr)) {
      throw new Error(`release create failed: ${created.stderr || created.stdout}`);
    }
  }
  const up = await run("gh", ["release", "upload", tag, filePath, "--repo", repo, "--clobber"], { env: ghEnv });
  if (up.code !== 0) throw new Error(`release upload failed: ${up.stderr || up.stdout}`);

  const rel = await ghJson<{ assets: { name: string; browser_download_url: string }[] }>([
    "api",
    `repos/${repo}/releases/tags/${tag}`,
  ]);
  const asset = rel.assets.find((a) => a.name === name);
  if (!asset) throw new Error(`uploaded asset ${name} not found on release ${tag}`);
  return asset.browser_download_url;
}
