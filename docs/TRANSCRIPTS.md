# Conversation transcripts

Daily entries are summaries written by the agent, and every summary loses
some nuance ("borderline", "probably", "the doctor said maybe"). Later
sessions only see the summary. With transcripts turned on, the diary also
keeps an encrypted transcript of each Claude Code conversation, so a later
session can check the source when a detail matters.

Transcripts are off by default.

## Turn it on or off

```sh
./diary config transcripts '{"enabled": true}'
./diary config transcripts '{"enabled": false}'
```

`.claude/settings.json` already has the `Stop` hook that runs
`./diary transcript --hook` after every turn. While transcripts are off, or
the diary is locked, the command does nothing. To remove the hook itself,
delete the `Stop` entry from `.claude/settings.json`.

## Codex

In the local project’s `.codex/hooks.json`, use a command hook for `Stop`
running `"/absolute/path/to/diary" transcript --hook --codex`. Review the
hook in Codex after editing it. The same encrypted opt-in setting applies.
The hook reads completed UserMessage and AgentMessage items from the
matching project session under `$CODEX_HOME/sessions` (default
`~/.codex/sessions`). Logs without these events cannot be imported.
Replies are labeled **GPT (Codex)**. New files use the full session ID
because concurrent sessions can share the same first eight characters.
An existing short-name transcript under the default template is reused
when its header matches the full ID, even if filed under a different day.

## What is stored, and where

One file per Claude Code session, by default at
`transcripts/{YYYY}-{MM}-{DD}-{session}.md`. The date is the day the session
started in your `timezone`, and `{session}` is the first 8 characters of the
session id. Choose another place with `path` (it must contain `{session}` and
may use `{YYYY}`, `{MM}`, `{DD}`):

```sh
./diary config transcripts '{"enabled": true, "path": "talks/{YYYY}/{YYYY}-{MM}-{DD}-{session}.md"}'
```

The file has a header with the date, the local time range and the session id,
then the turns as **Me:** and **Claude:** with local times. It keeps:

* what you typed (a slash command as `/name args`), with `[image]` in place
  of pasted images;
* Claude's visible replies.

It leaves out Claude's thinking, tool calls and tool output, hook output such
as the session-start context, system reminders, and subagent messages.

The hook runs after every turn, not at the end of the session, because cloud
sessions can stop at any time. Each run rewrites the same file. The
transcript is written into the vault, encrypted, and is committed by the
next `./diary sync`. Changes from the last turn of a session wait for the
sync after that, so in a cloud session that ends right away they can be lost.

`diary context` never loads transcripts (they are large), but
`./diary search <words>` and `./diary cat <path>` reach them.

## Delete old transcripts

```sh
./diary ls transcripts
./diary rm transcripts/2026-12-17-abcdef12.md
./diary rm -r transcripts          # all of them
./diary sync
```

Old versions stay in git history, encrypted, like any deleted entry.

## Security

The transcript holds everything you said in the session, including things
you chose not to put in an entry. The command reads only `.jsonl` files under
`~/.claude/projects/` (or `$CLAUDE_CONFIG_DIR/projects/`), parses them in
memory and writes only encrypted data. See [SECURITY.md](../SECURITY.md).
