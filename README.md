# gh-agent-harness

A **headless, fully-autonomous AI coding harness**. No chat UI — it lives in a
Docker container, watches GitHub via a `gh` CLI polling loop, and acts through
GitHub comments and pull requests. Slack is used for outbound status only.

Built on principles from OpenAI's
[harness engineering](https://openai.com/index/harness-engineering/) writeup —
**constrain, inform, verify, correct, keep humans in the loop** — with
[**Pi**](https://pi.dev) (`@earendil-works/pi-coding-agent`, the minimal
embeddable coding-agent harness behind [OpenClaw](https://open-claw.bot)) as the
inner loop. Our code is the *outer* loop: GitHub triggers, routing, and the
single-agent guarantee.

## Architecture: orchestrator + subagents

```
        ┌────────────── poll loop (gh CLI) ───────────────┐
        │  every POLL_INTERVAL_MS, per watched repo:       │
        │   1. labeled issues   2. bot-assigned items      │
        │   3. @mention comments  4. PR review comments     │
        └───────────────────────┬─────────────────────────┘
                                 │ new tasks
                                 ▼
                   ┌──────────────────────────┐
                   │  ORCHESTRATOR (persistent)│  cheap model, ONE long-lived
                   │  Pi session; routes only  │  Pi session (auto-compacted)
                   └──────────┬───────────────┘  tools: dispatch / skip
                  dispatch(taskId, role, notes)   ← suspends until subagent returns
                              ▼
              ┌──── SUBAGENT = fresh Pi AgentSession ───────┐  one at a time
              │  coder    → read/write/edit/bash + PR        │
              │  reviewer → read/bash, comment only          │
              │  triager  → read, label + comment            │
              └─────────────────────────────────────────────┘
```

- **Two tiers, both on Pi.** A **long-running orchestrator** = one persistent Pi
  `AgentSession` (cheap model, `noTools: "builtin"`) that responds to polling and
  does nothing but route — it has no code tools, so it physically can't do the
  work. Each task spawns a **fresh, isolated Pi session** (its own context) with
  its own model + tools, and the orchestrator suspends until it returns.
- **One agent at a time.** A global single-flight lock means exactly one
  subagent ever runs, even if the orchestrator dispatches several at once.
- **Pi gives us the inner loop for free**: the coding tools, the agent loop, and
  **automatic context compaction** as the conversation grows — none of which we
  maintain. Provider-agnostic via Pi's `ModelRegistry`.
- **Per-role model + prompt + tools** — see the table below. Role prompts are
  injected via Pi's `appendSystemPrompt` (Pi's tool guidance stays underneath).
- **Deterministic merge gate.** The coder opens a PR; the harness enables GitHub
  **auto-merge**, so code lands only after required checks pass.
- **Guardrails by capability.** Non-coder roles are handed *no* write/PR tools at
  all; all file work is confined to the per-task clone (deleted afterwards).
- **Durable dedupe.** Handled task ids persist to `STATE_FILE`; restarts never
  re-run or double-reply. Cold starts seed historical `@mentions` as handled.

## Roles

| Role | Default model | Pi built-ins | Custom tools | Job |
|------|---------------|--------------|--------------|-----|
| orchestrator | `gpt-5-mini` | none | dispatch, skip | Route tasks to subagents |
| coder | `gpt-5.5` | read, write, edit, bash, grep, find, ls | open_pull_request, post_comment, add_labels | Write/fix code, open & update PRs |
| reviewer | `gpt-5.4` | read, bash, grep, find, ls | post_comment | Review a PR diff, comment (no code changes) |
| triager | `gpt-5-mini` | read, grep, find, ls | add_labels, post_comment | Classify/label issues, recommend next steps |

The coding tools (`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`) are Pi's
built-ins — battle-tested in OpenClaw — so we only define the GitHub-specific
custom tools.

## Auth: subscription vs API token

Two ways to authenticate, via Pi's auth layer:

- **Subscription (default, ~10× cheaper).** `AI_PROVIDER=openai-codex` uses your
  ChatGPT/Codex plan. Authenticate **once**:
  ```bash
  npm run login        # device-code flow: open a URL, enter a code, approve
  ```
  The OAuth token is saved to `AGENT_DIR/auth.json` on the mounted volume; the
  harness then runs fully headless and Pi auto-refreshes the token. The device
  flow needs no browser/callback in the container, so you can also run it as
  `docker run -it ... gh-agent-harness npm run login`.
  The `openai-codex` provider exposes `gpt-5.5`, `gpt-5.4`, `gpt-5.4-mini` —
  the role defaults.
- **API token.** Set `AI_PROVIDER=openai` and `OPENAI_API_KEY`. Pays per token
  (materially pricier for always-on use) but exposes the full API model list.

## Models & providers

`src/agent/model.ts` is the only provider-aware file. A role's model is either a
bare id (uses `AI_PROVIDER`) or `provider:model` to pin a vendor per role:

```env
AI_PROVIDER=openai-codex
CODER_MODEL=gpt-5.5
REVIEWER_MODEL=openai:gpt-5.4              # this role on API-key billing
TRIAGER_MODEL=deepseek:deepseek-v4-pro     # or a different vendor entirely
```

Pi supports OpenAI (API + Codex subscription), Anthropic, DeepSeek, Google,
Groq, xAI, Mistral, and others. Model ids must exist in Pi's registry or be
added via `models.json` (kept under `AGENT_DIR`, on the volume).

## Layout

| File | Responsibility |
|------|----------------|
| `src/index.ts` | Poll loop, cold-start seeding, hand tasks to orchestrator |
| `src/poller.ts` | Build tasks from the four GitHub trigger sources |
| `src/github.ts` | `gh` CLI wrapper (poll sources + actions) |
| `src/state.ts` | Durable dedupe store |
| `src/slack.ts` | Outbound notifications via Slack bot token (no-op if unset) |
| `src/agent/orchestrator.ts` | Persistent Pi router session; dispatch/skip |
| `src/agent/subagent.ts` | Spawn a fresh Pi role session; clone, branch, run |
| `src/agent/tools.ts` | Role-scoped custom (GitHub) tools + built-in allowlists |
| `src/agent/prompt.ts` | Per-role system prompts + orchestrator prompt |
| `src/agent/model.ts` | Pi `ModelRegistry` resolution (the swappable point) |
| `src/agent/danger.ts` | Deterministic diff danger assessment (gates merge) |
| `src/agent/screenshots.ts` | Run app + Playwright capture + host on assets branch |
| `src/agent/reflection.ts` | Daily review of sessions → update memory/skills |
| `src/memory.ts` | Load/write memory + skills |
| `src/tickets.ts` | Per-issue/PR append-only log (audit + agent continuity) |
| `src/locks.ts` | Per-task lock + heartbeat; stale detection for recovery |
| `src/sessions.ts` / `src/usage.ts` | Session log + token usage log |

## Memory, skills & daily reflection

The harness learns over time. Under `DATA_DIR` (on the volume):

```
memory/global.md         auto-loaded into every agent (+ orchestrator)
memory/<repo>.md         auto-loaded for that repo
skills/global/*.md       reusable procedures, everywhere
skills/<repo>/*.md       reusable procedures, one repo
sessions.jsonl           one line per completed subagent run
usage.jsonl              token usage (npm run usage)
```

Memory and skills are injected into each subagent's system prompt. They're plain
markdown — edit by hand any time. Once every `REFLECTION_INTERVAL_HOURS` (24 by
default) the **reflection agent** reviews the period's sessions and rewrites
memory / writes skills (e.g. "teacher-tools dev server: `npm run preview`").

### Per-ticket log

`tickets/<repo>/<number>.md` is an append-only record of every run on that
issue/PR (timestamp, role, trigger, outcome, PR link). It's both a human audit
trail and **continuity for agents**: a subagent is given the ticket's prior
history, so a follow-up trigger (e.g. "also add screenshots") knows what the
earlier run already did instead of starting blind.

## Durability (crash + hang safety)

- **Lock + heartbeat** (`locks/<task>.json`): each run heartbeats every
  `HEARTBEAT_MS` (30s). If the process dies, the lock goes stale after
  `STALE_LOCK_MS` (5m); the next poll cleans the orphan clone and **re-queues**
  the task — nothing is silently abandoned across a crash/restart.
- **Run timeout** (`SUBAGENT_TIMEOUT_MS`, 15m): a hung-but-alive subagent is
  aborted so it can't freeze the (serial) harness.
- **Mark-after-action**: a task is marked done only once the orchestrator's
  `dispatch`/`skip` actually handles it — a dropped task is re-presented next
  poll (≤3 times, then auto-skip), so no trigger is silently lost.

## PR merge & danger gate

The coder opens a PR then **deliberately merges** it (`merge_pull_request`,
immediate squash) — GitHub native auto-merge is not used. `danger.ts` assesses
the diff: **HIGH** (DB changes, or modifying existing files) PRs are labeled
`danger:high`, held, and merge is refused until a human adds `review:signed-off`
(or comments `/agent signoff`); **LOW** (only new files) PRs merge. The reviewer
applies the same gate before reviewing.

## Screenshots

For UI changes, coder/reviewer call `capture_screenshots`, which runs the app and
captures full-page shots. Add a run recipe at **`.agent/preview.json`** in the
target repo:

```json
{
  "install": "npm ci",
  "build": "npm run build",
  "start": "npm run preview -- --port 4173 --host",
  "url": "http://localhost:4173",
  "readySeconds": 40,
  "routes": [{ "path": "/", "name": "home" }, { "path": "/changelog", "name": "changelog" }]
}
```

Images are pushed to an `agent-assets` branch (via the Contents API) and posted
as a PR comment. Best-effort: with no recipe it's skipped, not failed.

## Run it

```bash
cp .env.example .env          # GH_TOKEN, BOT_LOGIN, REPOS (subscription auth by default)
docker build -t gh-agent-harness .

# One-time subscription login (writes /data/pi/auth.json):
docker run -it --rm -v "$PWD/data:/data" --env-file .env gh-agent-harness npm run login

# Run the harness — ONE volume mount holds clones, dedupe state, and auth:
docker run --rm --env-file .env -v "$PWD/data:/data" gh-agent-harness
```

Everything persistent lives under `DATA_DIR` (`/data`): per-task clones
(`/data/workspace`), dedupe state (`/data/state.json`), and Pi credentials
(`/data/pi/`). A single `-v ./data:/data` is all you need.

Local dev: `npm install`, `npm run login`, then `npm run dev` (needs `gh`, `git`).
Typecheck: `npm run typecheck`.

## Triggering

| Trigger | How |
|---------|-----|
| Labeled issue | Add the `agent` label to an issue |
| Assignment | Assign an issue/PR to the bot account |
| Mention | Comment `@<bot> …` on an issue/PR |
| Review comment | `@<bot> …` on a PR diff line |

> The bot needs a real GitHub account/token (fine-grained PAT or GitHub App with
> contents + pull-requests + issues write on the watched repos).

## Roadmap / TODO

- **Slack Socket Mode** for **two-way** comms — reuses the same bot token, no
  public endpoint needed. Not needed until we add a second
  input channel; today GitHub is the sole input surface.
- Pi extensions/skills per repo (currently disabled for safety on cloned repos).
- Cross-repo concurrency (still one subagent per repo).
