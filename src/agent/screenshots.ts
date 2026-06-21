import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { run } from "../exec.js";
import { postComment, putReleaseAsset } from "../github.js";
import { log } from "../logger.js";
import type { AgentContext } from "./tools.js";

/**
 * Screenshots are produced by the REPO'S OWN screenshot script — the harness just
 * runs it and posts the images. To add/remove screens you edit the repo script,
 * not the harness. Resolution:
 *   1. .agent/screenshots.json  { "install"?, "command", "outDir" }
 *   2. else: a `screenshot` npm script + the conventional `screenshots/` output dir
 */
interface ScreenshotConfig {
  install?: string;
  command: string;
  outDir: string;
}

export interface ScreenshotResult {
  ok: boolean;
  message: string;
  count: number;
}

const shortId = () => Math.random().toString(36).slice(2, 8);

async function has(workdir: string, f: string): Promise<boolean> {
  return stat(join(workdir, f)).then(() => true).catch(() => false);
}

async function packageManager(workdir: string): Promise<string> {
  if ((await has(workdir, "bun.lock")) || (await has(workdir, "bun.lockb"))) return "bun";
  if (await has(workdir, "pnpm-lock.yaml")) return "pnpm";
  if (await has(workdir, "yarn.lock")) return "yarn";
  return "npm";
}

async function resolveConfig(workdir: string): Promise<ScreenshotConfig | null> {
  // 1. explicit .agent/screenshots.json
  try {
    const c = JSON.parse(await readFile(join(workdir, ".agent/screenshots.json"), "utf8")) as Partial<ScreenshotConfig>;
    if (c.command) return { install: c.install, command: c.command, outDir: c.outDir ?? "screenshots" };
  } catch {
    /* not present */
  }
  // 2. detect a `screenshot` npm script (+ optional `screenshot:install` for its browser/deps)
  try {
    const pkg = JSON.parse(await readFile(join(workdir, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    if (pkg.scripts?.screenshot) {
      const pm = await packageManager(workdir);
      const inst = pkg.scripts["screenshot:install"]
        ? `${pm} install && ${pm} run screenshot:install`
        : undefined;
      return { install: inst, command: `${pm} run screenshot`, outDir: "screenshots" };
    }
  } catch {
    /* no package.json */
  }
  return null;
}

async function defaultInstall(workdir: string): Promise<string> {
  const pm = await packageManager(workdir);
  return pm === "npm" ? "npm ci || npm install" : `${pm} install`;
}

/** Recursively collect image files under a directory. */
async function collectImages(root: string): Promise<string[]> {
  try {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name))
      .map((e) => join(e.parentPath ?? root, e.name))
      .sort();
  } catch {
    return [];
  }
}

const MAX_IMAGES = 24;

/**
 * Run the repo's screenshot script, then host each produced image as a GitHub
 * release asset (renders inline on private repos) and post them to the PR/issue.
 * Best-effort: returns ok:false with a reason if the repo has no screenshot setup
 * or the script fails — never throws into the agent loop.
 */
export async function captureUi(ctx: AgentContext): Promise<ScreenshotResult> {
  const cfg = await resolveConfig(ctx.workdir);
  if (!cfg) {
    return {
      ok: false,
      message:
        "No screenshot setup in this repo. Add a `screenshot` npm script (or .agent/screenshots.json) that captures the screens to an output dir.",
      count: 0,
    };
  }

  // Ensure deps, then run the repo's own screenshot script.
  const install = cfg.install ?? ((await has(ctx.workdir, "node_modules")) ? null : await defaultInstall(ctx.workdir));
  for (const step of [install, cfg.command].filter(Boolean) as string[]) {
    log.info("screenshots: running", { step });
    const r = await run("bash", ["-lc", step], { cwd: ctx.workdir, timeoutMs: 600_000 });
    if (r.code !== 0) {
      return { ok: false, message: `screenshot step failed: \`${step}\`\n${r.stderr.slice(-600)}`, count: 0 };
    }
  }

  const outAbs = join(ctx.workdir, cfg.outDir);
  const images = await collectImages(outAbs);
  if (images.length === 0) {
    return { ok: false, message: `the screenshot script produced no images in ${cfg.outDir}/.`, count: 0 };
  }

  const tag = `agent-screenshots-pr-${ctx.number}`;
  const sections: string[] = [];
  for (const img of images.slice(0, MAX_IMAGES)) {
    const label = relative(outAbs, img);
    try {
      const url = await putReleaseAsset(ctx.repo, tag, img);
      sections.push(`#### ${label}\n![${label}](${url})`);
    } catch (err) {
      log.warn("screenshots: upload failed", { img: label, err: String(err) });
    }
  }
  if (sections.length === 0) return { ok: false, message: "captured images but failed to host them.", count: 0 };

  const extra = images.length > MAX_IMAGES ? `\n\n_(${images.length - MAX_IMAGES} more not shown)_` : "";
  await postComment(ctx.repo, ctx.number, `📸 **UI screenshots** (from \`${cfg.command}\`)\n\n${sections.join("\n\n")}${extra}`);
  return { ok: true, message: `posted ${sections.length} screenshot(s) from ${cfg.command}.`, count: sections.length };
}
