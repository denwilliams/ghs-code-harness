# The `.agent/` contract

The harness is **generic**. Each repo declares how it wants to be worked on through a
standard `.agent/` folder (plus `AGENTS.md`). The harness reads this contract; repos
implement it. Everything is optional — a repo that implements none of it still works,
just with conservative defaults.

This is the single source of truth for "how should the agent treat *this* repo." It's
version-controlled and reviewed via PR, like the rest of the codebase.

## Files

### `.agent/danger.md` — merge-risk policy
Plain-markdown description of what counts as risky to merge autonomously vs. safe.
The judge model reads the PR diff and applies THIS policy to label the PR `danger:high`
(held for human sign-off) or `danger:low` (auto-merged). Risk is subjective — this is
where the team defines it.

Fallbacks if absent: `docs/danger.md`, `.github/danger.md`, then the harness's
built-in default rubric.

### `.agent/screenshots.json` — how to produce UI screenshots
The harness runs the repo's own screenshot script and posts the images it emits
(hosted as GitHub release assets so they render on private repos). To add/remove
screens, edit the repo script — never the harness.

```json
{
  "install": "bun install && bunx playwright install chromium",
  "command": "bun run screenshot",
  "outDir": "screenshots"
}
```

- `command` (required) — produces image files under `outDir`.
- `outDir` (default `screenshots`) — directory the harness scans recursively for
  `.png`/`.jpg`/`.webp`.
- `install` (optional) — run before `command`; if omitted the harness installs deps
  from the detected lockfile.

Fallback if absent: a `screenshot` npm script (run via the repo's package manager),
with `screenshots/` as the output dir; a `screenshot:install` npm script is run first
if present.

## `AGENTS.md` — conventions
Read into the agent's context. Document anything the agent must follow: stack, dev
commands, and contribution rules (e.g. "update `CHANGELOG.md` for user-visible changes").

## How the harness uses it (summary)

| Capability | Repo declares | Harness does |
|------------|---------------|--------------|
| Merge gate | `.agent/danger.md` | judge reads diff, applies policy, gates auto-merge |
| Screenshots | `.agent/screenshots.json` (or `screenshot` script) | runs it, hosts + posts the images |
| Conventions | `AGENTS.md` | injects into agent context; agent follows them |

## Adding a new repo
Implement as much of the contract as you want. Start with `AGENTS.md` and
`.agent/danger.md`; add `.agent/screenshots.json` when you want PR screenshots.
