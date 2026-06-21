import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { run } from "../exec.js";
import { postComment, putReleaseAsset } from "../github.js";
import { log } from "../logger.js";
import type { AgentContext } from "./tools.js";

interface Route {
  path: string;
  name: string;
}

/**
 * Per-repo preview recipe, read from `.agent/preview.json` in the target repo:
 *   { "install": "npm ci", "build": "npm run build",
 *     "start": "npm run preview -- --port 4173", "url": "http://localhost:4173",
 *     "readySeconds": 40, "routes": [{ "path": "/", "name": "home" }] }
 */
interface PreviewConfig {
  install?: string;
  build?: string;
  start: string;
  url: string;
  readySeconds?: number;
  routes?: Route[];
}

export interface ScreenshotResult {
  ok: boolean;
  message: string;
  count: number;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "shot";
const shortId = () => Math.random().toString(36).slice(2, 8);

async function readRecipe(workdir: string): Promise<PreviewConfig | null> {
  try {
    return JSON.parse(await readFile(join(workdir, ".agent/preview.json"), "utf8")) as PreviewConfig;
  } catch {
    return null;
  }
}

async function waitForUrl(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (res.status < 500) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

/**
 * Run the app per its preview recipe, screenshot the requested routes, host the
 * PNGs on the agent-assets branch, and post them as one PR comment. Fully
 * self-contained and best-effort — returns ok:false with a reason on any miss
 * so the caller can continue the review.
 */
export async function captureUi(ctx: AgentContext, routesOverride?: Route[]): Promise<ScreenshotResult> {
  const cfg = await readRecipe(ctx.workdir);
  if (!cfg) return { ok: false, message: "No .agent/preview.json in repo — cannot run the app for screenshots.", count: 0 };
  if (!cfg.start || !cfg.url) return { ok: false, message: ".agent/preview.json is missing `start` or `url`.", count: 0 };

  const routes = routesOverride?.length ? routesOverride : cfg.routes ?? [{ path: "/", name: "home" }];
  const base = cfg.url.replace(/\/$/, "");

  // 1. install / build (synchronous, bounded).
  for (const step of [cfg.install, cfg.build].filter(Boolean) as string[]) {
    log.info("screenshots: running", { step });
    const r = await run("bash", ["-lc", step], { cwd: ctx.workdir, timeoutMs: 600_000 });
    if (r.code !== 0) return { ok: false, message: `preview step failed: \`${step}\`\n${r.stderr.slice(-500)}`, count: 0 };
  }

  // 2. start the server in its own process group so we can kill the whole tree.
  log.info("screenshots: starting app", { start: cfg.start, url: cfg.url });
  const server = spawn("bash", ["-lc", cfg.start], { cwd: ctx.workdir, detached: true, stdio: "ignore", env: process.env });

  try {
    if (!(await waitForUrl(cfg.url, (cfg.readySeconds ?? 40) * 1000))) {
      return { ok: false, message: `app did not become ready at ${cfg.url} within ${cfg.readySeconds ?? 40}s.`, count: 0 };
    }

    // 3. capture each route → host as a release asset (renders inline on private repos).
    const tag = `agent-screenshots-pr-${ctx.number}`;
    const assetDir = join(tmpdir(), `pi-shots-${shortId()}`);
    await mkdir(assetDir, { recursive: true });
    const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const sections: string[] = [];
    try {
      for (const r of routes) {
        try {
          const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
          await page.goto(base + r.path, { waitUntil: "networkidle", timeout: 30_000 }).catch(() => {});
          await page.waitForTimeout(800);
          const buf = await page.screenshot({ fullPage: true });
          await page.close();
          const file = join(assetDir, `${slug(r.name)}-${shortId()}.png`);
          await writeFile(file, buf);
          const url = await putReleaseAsset(ctx.repo, tag, file);
          sections.push(`#### ${r.name} — \`${r.path}\`\n![${r.name}](${url})`);
        } catch (err) {
          log.warn("screenshots: route failed", { route: r.path, err: String(err) });
        }
      }
    } finally {
      await browser.close();
      await rm(assetDir, { recursive: true, force: true }).catch(() => {});
    }

    if (sections.length === 0) return { ok: false, message: "captured no screenshots.", count: 0 };
    await postComment(ctx.repo, ctx.number, `📸 **UI screenshots** (PR branch)\n\n${sections.join("\n\n")}`);
    return { ok: true, message: `posted ${sections.length} screenshot(s).`, count: sections.length };
  } finally {
    // 4. tear down the server process group.
    try {
      if (server.pid) process.kill(-server.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}
