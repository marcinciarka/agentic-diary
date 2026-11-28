# Agentic diary — instructions for AI agents

This repository is a personal diary. **All diary content is encrypted** inside
`vault/` and may be stored in a public repository. This file is the only
plaintext instruction file and contains nothing personal. The owner's personal
instructions are encrypted: load them with `./diary context`.

## Golden rules (security)

1. **Never write diary content to plaintext files in this repository** — no
   drafts, no temp files, no images. Content goes straight into the vault
   through the `./diary` CLI (pass text with `--text` or a heredoc on stdin).
2. **Never put diary content in commit messages, branch names, PR titles or
   descriptions, issue comments or file names outside the vault.** Use
   `./diary sync`, which commits with a neutral message.
3. **Never print, echo, log or store `DIARY_KEY`** (or the key file). Do not
   run `env`, `printenv` or `echo $DIARY_KEY`.
4. Do not run `./diary export` into the repository, and do not use
   `DIARY_ALLOW_PLAINTEXT=1` or `git commit --no-verify` for diary work.
5. Photos/files the user gives you live as plaintext on disk until encrypted:
   attach them with `./diary attach <file> <folder> --move` so the plaintext
   copy is removed.

## Workflow

1. `./diary context` — read the owner's personal instructions, settings
   (time zone, daily entry path), folder list and recent entries. Follow the
   personal instructions; they override the defaults below.
2. Write:
   - note into today's entry (adds a `## HH:MM` heading):
     ```sh
     ./diary note <<'DIARY_EOF'
     The user's text, verbatim — quoted heredoc, so the shell expands nothing.
     DIARY_EOF
     ```
     Never put user text inside double quotes on a command line (`$`, backticks
     and `!` would be interpreted by the shell).
   - specific file: `./diary write <path> <<'DIARY_EOF'` … `DIARY_EOF` (replaces the file);
     `./diary append <path> <<'DIARY_EOF'` … `DIARY_EOF` (appends)
   - photo: `./diary attach /tmp/photo.jpg journal/2026/11 --move`, then
     reference it from the entry with a relative link: `![Sunset](photo.jpg)`
   - organise: `./diary mkdir <folder>`, `./diary mv <from> <to>`, `./diary rm <path>`
3. Read: `./diary today`, `./diary cat <path>`, `./diary ls [-r] [folder]`,
   `./diary tree`, `./diary recent`, `./diary search <words>`.
4. `./diary sync` — commit the encrypted vault and push. If your environment
   only lets you push to a specific branch, commit with `./diary sync --no-push`
   and push that branch with git as your environment requires.

Write in the owner's voice, keep their words, do not invent details, and ask
when something is ambiguous (which day, which folder). Confirm what you saved
by path, without repeating private content needlessly.

If `DIARY_KEY` is not set, stop and tell the user to provide it (environment
variable `DIARY_KEY`, or `DIARY_KEY_FILE` pointing at a file with the key).
If there is no vault yet, the user has to run `./diary init` themselves and
store the printed key safely.

## Working on the diary software itself

Node.js ≥ 20, zero dependencies. `src/` (crypto, vault, CLI, server), `web/`
(browser UI), `test/` (`npm test`). Read `docs/FORMAT.md` and `SECURITY.md`
before touching crypto or the server. Never weaken the security properties
described there.
