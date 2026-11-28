---
name: diary
description: Write to or read from the owner's encrypted diary. Use when the user wants to note something down, add a diary entry, save a photo to the diary, look something up in past entries, or reorganise diary folders. Usage - /diary <what to note>
---

# Diary

The diary is encrypted in `vault/`. Work only through the `./diary` CLI from
the repository root, and follow the security rules in `CLAUDE.md` (no plaintext
files, nothing personal in commit messages, never reveal `DIARY_KEY`).

## Steps

1. **Load context:** run `./diary context`. Read the owner's personal
   instructions in its output and follow them (language, tone, where things go).
   If it fails because `DIARY_KEY` is missing, tell the user how to set it and stop.
2. **Decide where it goes.**
   - A thought, event or note about today → today's entry: `./diary note`.
   - A note about another day → `./diary note --date YYYY-MM-DD`.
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
4. **Images / files** the user sent: `./diary attach <local-file> <folder> --move`
   (the folder of the entry that mentions it), then add a relative markdown
   reference in the entry: `![short description](file-name.jpg)`. Rename to a
   meaningful file name when the original is something like `IMG_1234.jpg`
   (`./diary attach in.jpg journal/2026/11/2026-11-28-lake.jpg --move`).
5. **Save:** `./diary sync`. If pushing is restricted to a particular branch in
   this environment, use `./diary sync --no-push` and push the allowed branch.
6. **Report** briefly: which path(s) you wrote. Don't paste the whole entry back.

## Reading

Answer questions about the past with `./diary search <words>`, `./diary cat <path>`,
`./diary recent` and `./diary ls -r <folder>`. Quote only what is needed.

## Request

$ARGUMENTS
