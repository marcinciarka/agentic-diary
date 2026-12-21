---
name: diary
description: Write to or read from the owner's encrypted diary. Use when the user wants to note something down, add a diary entry, save a photo to the diary, look something up in past entries, or reorganise diary folders. Usage - /diary <what to note>
---

# Diary

The diary is encrypted in `vault/`. Work only through the `./diary` CLI from
the repository root, and follow the security rules in `CLAUDE.md` (no plaintext
files, nothing personal in commit messages, never reveal `DIARY_KEY`).

## Steps

1. **Load context:** if the conversation already holds the diary context
   from the session-start hook ("Loaded by the session-start hook"), use it
   and skip this step, unless it says it was shortened or may be stale.
   Otherwise run `./diary catch-up`, then `./diary context`. If either says
   a diary branch could not be merged, tell the user. Read the owner's personal
   instructions in its output and follow them (language, tone, where things go).
   If it fails because no key is set, tell the user to set `DIARY_KEY` (or
   `DIARY_KEY_FILE`, the path of a file containing the key) and stop.
   Files printed under "Pinned files" are always-relevant (e.g. one
   current-state file per topic). When the request changes what one of them
   describes, update that file too, writing the whole file back.
2. **Decide where it goes.**
   - A thought, event or note about today → today's entry: `./diary note`.
   - A note about another day → `./diary note --date YYYY-MM-DD` (or
     `--date yesterday`). Back-dated notes get no `## HH:MM` heading, because
     the time would be wrong; mention the time in the text if the user gave one.
   - Something that belongs in a topic folder (e.g. a trip, a project, a list) →
     use or create a file there (`./diary ls -r <folder>` to look first).
   - If the user's text is ambiguous about the day or place, ask briefly.
3. **Write it** in the owner's voice, preserving their wording:
   ```sh
   ./diary note <<'DIARY_EOF_<random>'
   Text of the note…
   DIARY_EOF_<random>
   ```
   Always use a quoted heredoc delimiter with a fresh random suffix (e.g.
   `DIARY_EOF_4b9e1d07`) that does not occur in the text, so the shell neither
   expands `$`, backticks or `!` nor ends the heredoc early. Never pass user
   text inside quotes on the command line.
   Use `./diary write <path>` / `./diary append <path>` (same heredoc style)
   for files other than the daily entry, and `--no-time` to skip the `## HH:MM`
   heading.
4. **Images / files** the user sent:
   1. Encrypt it into the folder of the entry that mentions it. Give a
      meaningful name when the original is something like `IMG_1234.jpg`:
      `./diary attach /path/IMG_1234.jpg journal/2026/11/2026-11-28-lake.jpg --move`
      (`--move` deletes the plaintext original).
   2. Attaching doesn't link anything, so add the reference to the entry
      yourself, with a path relative to the entry's folder:
      `![The lake at sunrise](2026-11-28-lake.jpg)`.
   3. If attach refuses a file in a hidden or system location, copy it to a
      normal place (e.g. `/tmp/photo.jpg`), attach that copy with `--move`,
      and delete the original if you can. Never use `--any-path` yourself.
5. **Save:** `./diary sync`. On a side branch it also tries to update main. If
   sync cannot push in this environment, use `./diary sync --no-push` and push
   the allowed branch.
6. **Report** briefly: which path(s) you wrote. Don't paste the whole entry back.

## Changing the personal instructions or settings

To change `.diary/instructions.md`, run `./diary cat .diary/instructions.md`,
edit the text, and write the **whole** file back with
`./diary settings-write .diary/instructions.md` (quoted heredoc; this command
is deliberately not pre-approved, so the owner is asked to confirm). Replace lines that
conflict with the new instruction instead of appending, and show the user the
change. For settings use `./diary config <key> <value>`, e.g.
`./diary config timezone Europe/Warsaw`.

To change how the web app looks or what its labels say, follow
`docs/CUSTOMIZING.md`: `./diary config theme cozy`, `.diary/theme.css` (CSS
variables) and `.diary/labels.json` (text overrides). Read the current file
first and write the whole file back. Never edit `web/` or `src/` for this.

## Running scripts on diary data

For one file, pipe it: `./diary cat --raw data/x.json | python3 t.py | ./diary write data/x.json`.
Always use `--raw` when piping `cat` into another command, or `cat` pages its output under Claude Code.
Binary files (PDF, images) can be piped into a tool the same way
(`./diary cat --raw scan.pdf | pdftotext - -`). For scripts that need whole
folders, use
`./diary run --in <folder>... [--out <folder>] -- <command> [args...]`:
the folders are decrypted into a private temp dir (`$DIARY_RUN_DIR`, also the
working directory, paths as in the diary), and new or changed files under
`--out` are encrypted back when the command exits with 0. Never write
decrypted files into the repository.

## Charts and trackers

To show data, write a Markdown file with ```` ```diary ```` blocks (see
`docs/BLOCKS.md` for the components and samples), keep the data in a
`.json`/`.csv` file next to it, then run `./diary check-blocks <file>` and fix
what it reports. You can't see the rendered page; the check can. Blocks in a
daily entry should usually set `"anchor": "entry"` so they count from that
day, not from whenever the page is read.

## Reading

Answer questions about the past with `./diary search <words>`, `./diary cat <path>`,
`./diary recent` and `./diary ls -r <folder>`. Quote only what is needed.
Long files come in pages: `cat` ends with a `[truncated: ...]` line, so continue with `./diary cat <path> --offset <N>`.
Entries are summaries. When a detail matters (a diagnosis, a dose, the
wording of a decision) and `transcripts/` exists, check it in that day's
transcript (`./diary search <words>`, then `./diary cat`), fix the entry if it
lost a nuance, and never quote a transcript outside the vault.

## Request

$ARGUMENTS
