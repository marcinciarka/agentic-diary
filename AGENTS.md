# Instructions for AI agents

See [CLAUDE.md](CLAUDE.md) — the same rules apply to every agent (Codex,
Gemini, Cursor, …). In short: run `./diary context` first (Claude Code loads it automatically through a session-start hook), write only through
the `./diary` CLI, never create plaintext copies of diary content (use pipes or `./diary run` for scripts), never reveal
`DIARY_KEY`, and finish with `./diary sync`. To show charts or trackers, write ```` ```diary ```` blocks ([docs/BLOCKS.md](docs/BLOCKS.md)) and run `./diary check-blocks`. To change the web app's look or
wording, follow [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md) (`.diary/theme.css`,
`.diary/labels.json`, `./diary config theme`), never edit `web/` or `src/`.

Check-ins: to set up a daily session that asks the owner to write, follow
[docs/CHECK-INS.md](docs/CHECK-INS.md), and move its schedule when `timezone`
or `checkIn` changes. A scheduled run follows
[docs/CHECK-IN-RUN.md](docs/CHECK-IN-RUN.md). Paragraphs in entries that start
with `**Agent check-in:**` are an agent's words, not the owner's. `vault/`
holds only ciphertext, and `./diary sync` commits only that.
