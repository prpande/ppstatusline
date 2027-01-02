# ppstatusline

Custom [Claude Code](https://claude.com/claude-code) status line. Two rows: live metrics on top, identity on bottom. Each row truncates to fit the terminal width so neither row ever wraps and gets eaten by the host UI.

```
🤖 Opus   📊 ████------ 40%   🚦 23%/5h 78%/7d   ✏️ +156 −23   💰 $0.1234   ⏱ 2.3m │ api 42s
📁 C:\src\my-project    me/my-project   🌿 main   🌳 fix-auth   🔗 #1234   ⚡ high
```

Personal-use project. See `docs/design/2026-04-26-statusline-design.md` for the full spec.

## Requirements

- Node 20+ (built and tested on 24)
- Git for Windows 2.38 or later (`git` on PATH)
- GitHub CLI (`gh` on PATH, authenticated) — only needed for the PR segment; otherwise it just hides
- A Nerd Font installed and configured in your terminal (e.g. `CaskaydiaCove Nerd Font`) — only required for the orange git glyph in the repo segment; everything else is plain emoji

## Setup

```bash
cd C:\src\ppstatusline
npm install
npm run build
```

Then add to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node C:/src/ppstatusline/dist/index.js"
  }
}
```

Restart Claude Code.

## Customizing

Defaults work without any config. To customize, create `~/.claude/statusline-config.json` — see `statusline-config.example.json` for the full schema with defaults.

Common tweaks:

```json
{
  "row1": ["model", "context", "cost", "time"],
  "row2": ["dir", "repo", "branch", "worktree", "pr", "effort"],
  "showSevenDayLimit": false,
  "contextBarWidth": 20,
  "iconOverrides": { "branch": "🌱" }
}
```

## Git and PR state

A filter set only in a repository's own config is not run, so files it covers can show the changes marker. The marker also shows when your own settings for such a filter differ between the repository and a submodule. The last known PR stays on the line while `gh` gives no answer.

## Rate-limit file

On every render that carries `rate_limits`, the script writes `~/.claude/statusline-cache/rate-limits.json` (temp file, then rename):

```json
{"seven_day": {"used_percentage": 41.0, "resets_at": 1794091800}, "five_hour": {"used_percentage": 12.0, "resets_at": 1793990000}, "at": 1793981234}
```

`resets_at` and `at` are Unix seconds. Either window is `null` when the payload lacks it. Other tools (the orchestrator's budget guard) read this file; a missing or old `at` means no session has rendered recently.

## Iterating

```bash
npm run dev   # tsc --watch in the background
npm test      # node:test, runs test/*.test.ts directly (Node 22.18+)
```

Edit a segment in `src/segments/`. The status line updates next time Claude Code re-runs it (next assistant message).

## Manually testing the script

Pipe a Claude Code payload (real or synthetic) at `dist/index.js`:

```bash
echo '{"model":{"display_name":"Opus"},"workspace":{"current_dir":"C:\\\\src\\\\ppstatusline"}}' | node dist/index.js
```

For a more representative payload schema, see the `Available data` section of the [official docs](https://code.claude.com/docs/en/statusline).

## Acknowledgements

Inspiration drawn from [ccstatusline](https://github.com/sirmalloc/ccstatusline). Different scope (single-user opinionated build vs. ccstatusline's full TUI-configured framework), but several patterns — segment composition, git worktree handling, threshold-colored bars — were borrowed.
