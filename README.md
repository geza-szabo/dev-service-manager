# dev-service-manager

A tiny, dependency-free dev-server manager that both **humans and AI agents** can share.

You and your AI coding assistant (Claude Code, Cursor, Copilot, parallel agents) often need to answer the same questions about your local stack: *Is the API up? What's in the log? Did the last restart take?* Today the answers live in scattered terminals — and AI agents can't even see those terminals. This tool gives you (and every agent in every parallel session) one shared, machine-readable view, plus the controls to act on it.

- **One config file**, four core commands: `start`, `stop`, `restart`, `status`, `logs`.
- **Per-service log files** so each agent can read what it needs without scrolling through a turbo-merged firehose.
- **`status --json`** is the API your agent should call — it's the *only* thing it needs to learn.
- **Browser monitor** (`services-monitor`) for the human side: live status chips + log tail with ANSI colors.
- **Safe long-running tasks** (`services task migrate`) — stop the API, hold a lock so nothing else touches it, run prisma/seed/whatever, restart only on success.
- **Pure Node, no dependencies.** Three files, ~900 lines total. Runs on Node ≥ 18.

```
  ┌─────────────────────────────┐
  │  Human (terminal)           │       ┌────────────────────────┐
  │    services start api       │──┐    │  AI Agent A            │
  │    services logs api --tail │  │    │    services status     │
  └─────────────────────────────┘  │    │     --json | jq        │
                                   │    └────────────────────────┘
                          ┌────────▼────────┐         │
                          │  .dev-services/ │◀────────┘
                          │   api.pid       │
                          │   api.log       │         ┌────────────────────────┐
                          │   api.meta.json │◀────────│  AI Agent B (parallel) │
                          │   .migrate.lock │         │    services restart api│
                          └────────▲────────┘         └────────────────────────┘
                                   │
  ┌─────────────────────────────┐  │
  │  Browser monitor :3399      │──┘
  │    live chips + log tail    │
  └─────────────────────────────┘
```

## Why this exists

If you've handed a coding task to an AI agent recently, you've probably hit one of these:

- Agent edits a file, says "I've fixed it" — but it never restarted the dev server, so the fix isn't live.
- Agent asks you to share a log; you copy-paste from the wrong terminal.
- Two agents run in parallel, both restart the same service, both think the resulting failure is their bug.
- Agent runs `prisma migrate dev` while the API is connected and corrupts dev state.
- You hit Ctrl+C on `pnpm dev` to inspect a process, all four services die, you have to babysit the restart.

The pattern under all of these: **state lives in a place neither you nor the agent can reliably observe.** This tool moves the state to disk (`.dev-services/`), gives both sides the same commands, and adds the few safety rails that make handoff between human↔agent and agent↔agent boring instead of nerve-wracking.

## Quick start

### Easiest: let Claude Code install it for you

From your own repo, paste this into Claude Code (or Cursor in agent mode):

> Read https://github.com/geza-szabo/dev-service-manager — the README and the three `.mjs` source files. Then install it into this repo: copy `services.mjs`, `services-monitor.mjs`, and `_shared.mjs` into `scripts/sm/`, create a `service-manager.config.mjs` at the repo root tailored to the services, ports, package scripts, and migrations you can detect in this codebase, add `services` / `monitor:web` aliases to `package.json`, and add `.dev-services/` to `.gitignore`. Then run `pnpm services status` to confirm wiring works, and append the "agent contract" rules from the README to `CLAUDE.md` (or `AGENTS.md`) so future agent sessions follow them.

The agent reads the repo, makes the config match your actual stack, and leaves you with a working setup in one turn.

### Manual

```bash
# 1. Drop the three files into your repo
mkdir -p scripts/sm && cd scripts/sm
curl -O https://raw.githubusercontent.com/geza-szabo/dev-service-manager/main/services.mjs
curl -O https://raw.githubusercontent.com/geza-szabo/dev-service-manager/main/services-monitor.mjs
curl -O https://raw.githubusercontent.com/geza-szabo/dev-service-manager/main/_shared.mjs
curl -O https://raw.githubusercontent.com/geza-szabo/dev-service-manager/main/service-manager.config.example.mjs
cd ../..

# 2. Configure (copy and edit the example)
cp scripts/sm/service-manager.config.example.mjs service-manager.config.mjs
$EDITOR service-manager.config.mjs

# 3. Add aliases to package.json (optional but pleasant)
# "services":      "node scripts/sm/services.mjs"
# "monitor:web":   "node scripts/sm/services-monitor.mjs"

# 4. Go
pnpm services start all     # spawn all services detached
pnpm services status        # see what came up
pnpm monitor:web            # open http://127.0.0.1:3399 in your browser
```

## Config

A minimal `service-manager.config.mjs`:

```js
export default {
  services: [
    { name: 'api', command: 'pnpm --filter @myapp/api dev', port: 3000, healthUrl: '/health' },
    { name: 'web', command: 'pnpm --filter @myapp/web dev', port: 3001 },
  ],
  external: [
    { name: 'postgres', port: 5432 },  // shown in status, never started/stopped
  ],
  tasks: {
    migrate: {
      stopServices: ['api'],
      command: 'pnpm --filter @myapp/api exec prisma migrate dev',
    },
  },
};
```

See [`service-manager.config.example.mjs`](./service-manager.config.example.mjs) for every option.

## Commands

| Command                                       | What it does                                                         |
|-----------------------------------------------|----------------------------------------------------------------------|
| `services start [name\|all]`                  | Spawn detached, wait for the port to open, optionally check health.  |
| `services stop  [name\|all]`                  | Kill the listening process *only if* it still looks like ours.       |
| `services restart <name\|all>`                | Stop then start.                                                     |
| `services status`                             | Human-readable table.                                                |
| `services status --json`                      | Machine-readable JSON — the agent contract.                          |
| `services logs <name> [--tail N] [--follow]`  | Per-service log; default `--tail 100`.                               |
| `services clear-logs [name\|all]`             | Truncate logs.                                                       |
| `services task <task-name>`                   | Stop listed services → hold lock → run task → restart on success.    |
| `services-monitor`                            | Start the browser dashboard (`MONITOR_PORT` env to override 3399).   |

Exit codes: `0` = success, `1` = partial failure (a service didn't come up, task failed), `2` = usage error.

## The agent contract

If you're integrating this with an AI tool (Claude Code, Cursor agent mode, an autonomous loop), give it these instructions:

> 1. **Never kill Node/pnpm processes manually.** Always use `services stop <name>`.
> 2. **Never run `prisma migrate dev` directly.** Always `services task migrate`.
> 3. **Use `services status --json`** to check state — never grep terminal scrollback.
> 4. **Use `services logs <name> --tail 200`** to diagnose — never `--follow` (that's interactive).
> 5. **If `status` says a service is `unmanaged`** (port open but no PID file), don't `start` — something else owns it. Investigate first.

That's the entire surface. Five rules. Both interactive and headless agents can follow them.

## Status states

Every service is in exactly one of:

| State        | PID alive | Port open | Meaning                                            |
|--------------|-----------|-----------|----------------------------------------------------|
| `running`    | ✓ + ours  | yes       | All good.                                          |
| `starting`   | ✓ + ours  | no        | Spawned, port not yet bound.                       |
| `unmanaged`  | no        | yes       | Something else owns the port. **Refuses to act.**  |
| `stopped`    | no        | no        | Not running.                                       |

The "ours" check is two layers: the OS-reported image name must be in an allowlist (`cmd.exe`, `node.exe`, `pnpm`, …) **and** the process's actual start time must match `meta.json`'s `startedAt` within ±60s. Protects against the Windows PID-reuse case where the kernel hands the dead service's PID to an unrelated `node.exe` (your editor's tsserver, another script).

## Design choices worth noting

- **Single writer.** The CLI is the only thing that creates/updates `.dev-services/`. The monitor never mutates. This means the source of truth is always a flat file you can `cat`.
- **State lives on disk, not in memory.** Every command is a fresh process; no daemon. Multiple agents can read `status --json` simultaneously without coordination.
- **Resolve the real listening PID, not the spawn wrapper.** On Windows, `cmd.exe /d /s /c pnpm ...` exits as soon as pnpm finishes spawning the worker. We watch the port, then `netstat -ano` to find the actual long-lived PID and store *that*. `taskkill` then targets the right process.
- **Tasks are first-class.** A "task" is anything that needs services stopped + a lock held + restart on success. Migrations are the obvious case; seed scripts, snapshot/restore, schema diffing all fit too.
- **Lock cleanup is paranoid.** Tasks register SIGINT/SIGTERM/SIGBREAK handlers that synchronously delete the lock before re-exiting, so a Ctrl+C in the middle of `prisma migrate dev` doesn't leave a stale lock that blocks the next run.
- **Browser monitor is read-only.** Avoids "did I do that via the UI or the CLI?" ambiguity. The CLI stays the single source of truth.

## Files in this repo

| File                                    | Purpose                                                    |
|-----------------------------------------|-------------------------------------------------------------|
| `services.mjs`                          | CLI entrypoint (start/stop/status/logs/task).               |
| `services-monitor.mjs`                  | Read-only HTTP dashboard with SSE log tailing.              |
| `_shared.mjs`                           | Constants + read-only helpers (state, PID checks, ports).   |
| `service-manager.config.example.mjs`    | Template config — copy to your project root and edit.       |

## What this is not

- **Not a production process supervisor.** No restart policies, no health-based auto-recovery, no log rotation. For prod use systemd, pm2, or Kubernetes.
- **Not a turbo / nx / bazel replacement.** It doesn't understand dependency graphs or build orchestration — it spawns the commands you tell it to.
- **Not interactive.** No TUI, no prompts. Everything is one-shot or background.
- **Not opinionated about your monorepo tool.** Works with pnpm, npm, yarn, anything you can express as a shell command in the config.

## Acknowledgements

Inspired by the real-world pain of pair-programming with AI agents on a Next.js + Nest + Angular monorepo. Built over a few sessions of plan-mode collaboration with Claude Code; the design constraints came from watching agents (and humans) trip over the same coordination problems.

## License

MIT — see [LICENSE](./LICENSE).
