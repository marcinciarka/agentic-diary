# Instructions for AI agents

See [CLAUDE.md](CLAUDE.md) — the same rules apply to every agent (Codex,
Gemini, Cursor, …). In short: run `./diary context` first (Claude Code loads it automatically through a session-start hook), write only through
the `./diary` CLI, never create plaintext copies of diary content (use pipes or `./diary run` for scripts), never reveal
`DIARY_KEY`, and finish with `./diary sync`. To change the web app's look or
wording, follow [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md) (`.diary/theme.css`,
`.diary/labels.json`, `./diary config theme`), never edit `web/` or `src/`.
