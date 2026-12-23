# Check-ins

A check-in is for the days you forget to write. Once a day your agent starts a
session by itself and looks at the diary. If you wrote recently, it stops. If
the diary has been quiet for a few days, it leaves a short note, alerts your
phone and asks what happened. You answer in that session with one sentence,
and it becomes your entry.

```text
Alert:   I see no entry for 2 days. What happened since?

Agent:   The last entry I can see is from Sunday 20 December. You planned to
         practise guitar before Christmas. What happened since, and how are you?
You:     busy at work, but I did practise yesterday
Agent:   Saved to Tuesday 22 December.
```

Check-ins are off until you set them up. Ask your agent: **"Set up check-ins"**.
It follows [Setup](#setup) below. What it does in each run is in
[CHECK-IN-RUN.md](CHECK-IN-RUN.md).

## The setting

```sh
./diary config checkIn '{"afterDays": 2, "from": "17:00", "to": "21:00"}'
```

| key | default | meaning |
|---|---|---|
| `afterDays` | `2` | days without a daily entry before a check-in. With `2`, if you last wrote on Monday, it comes on Wednesday. `1` means every evening when you have not written that day |
| `from`, `to` | `17:00`, `21:00` | when a check-in may happen, in the diary's `timezone`. Choose hours when you are awake and the day has something to tell |
| `pausedUntil` | none | no check-ins before this date, e.g. `"2027-01-12"`. They start again on that day by themselves |

Always give the whole value: `config` replaces it. Then run `./diary sync`,
because a scheduled session in the cloud sees only what you have synced.
`./diary check-in` tells you whether a check-in would be due right now, and why.

Only daily entries count (`dailyPath`). Trackers, topic files and transcripts
do not, because agents and scripts change those too. The note an agent leaves
does count, so if you do not answer, the next check-in comes after the same
number of days.

What to look for, the tone, and whether an alert may name things from your
diary go into your personal instructions, for example:

```markdown
## Check-ins
- Look for: birthdays, guitar practice, calls I promised to make.
- Short and friendly, in Polish.
- Do not ask how I am. Alerts must not name anything from the diary.
```

## Setup

For the agent helping the owner. Each step has to work before the next one.

1. **Check the repository.** The diary opens (`./diary status`). `origin` is
   the owner's own repository and not the upstream project.
   `docs/CHECK-IN-RUN.md` is on its default branch, otherwise pull from
   upstream and push first. The time from `./diary context` is the owner's
   local time, otherwise set `timezone`. If the repository is public, recommend
   making it private first: a check-in shows when the owner has been quiet. Ask
   whether anyone else can push to it, because
   [they could get the key](../SECURITY.md).
2. **Ask the owner, all at once:** after how many quiet days, between which
   hours, whether an alert may name things from the diary (suggest no), and
   whether there is anything to look for.
3. **Save the answers.** Set `checkIn` as above. For the `## Check-ins` section,
   read `./diary cat --raw .diary/instructions.md`, add or replace only that
   section, show the owner the change, and write the **whole** file back with
   `./diary settings-write .diary/instructions.md`, which replaces the file.
   Then run `./diary sync`.
4. **The owner adds the key** to the cloud environment the task will use, as a
   plain environment variable named `DIARY_KEY`. A "network secret" does not
   work, because commands see only a placeholder. Never ask for the key in the
   chat.
5. **Create the daily task:**
   * Name: `Diary check-in`. It shows on the lock screen.
   * Prompt: `Follow docs/CHECK-IN-RUN.md in this repository.`
   * Once a day, in the first half of the hours chosen, in the owner's time
     zone. If the product schedules only in UTC, choose a time at least one
     hour after `from` and one hour before `to`, or it falls outside when the
     clocks change.
   * No connectors (mail, calendar, …), and no network access beyond git where
     the product allows that. Nobody watches these runs.
6. **Test it** with a one-time run a few minutes ahead. The prompt: `Follow
   docs/CHECK-IN-RUN.md in this repository as a test: go on even if it is not
   due, write only "Check-ins are set up." after the marker, and do everything
   else.` The owner locks the phone and leaves the computer alone until it
   arrives, because some apps hold alerts back while you are active. If nothing
   arrives, read the log of that run and say which part failed: it did not
   start, the diary was locked, sync was refused, or no alert was sent.

### Claude Code

Tested on 2026-12-23 with one-time runs: a session starts by itself and its
alert reaches the phone. Not tested yet: saving and syncing from such a run,
and answering much later. These were only rehearsed on a computer.

* Create the task with `/schedule`. It becomes a
  [cloud scheduled task](https://code.claude.com/docs/en/routines) and runs
  with your computer off. `/schedule` does not work inside a cloud session.
  There, enter the values from step 5 yourself at
  [claude.ai/code/routines](https://claude.ai/code/routines).
* Write the time zone into the schedule (`CRON_TZ=Europe/Warsaw 23 18 * * *`).
  Without it, the time is UTC.
* Your connectors are attached unless you ask for none. Read the task back and
  check that the list is empty.
* Give the task only this repository, and do not create it inside a claude.ai
  project. Otherwise Claude Code ignores this repository's hooks and `ask`
  rules.
* Use a personal environment just for the diary, with network access "None".
  Git still works, because it goes through its own proxy. If you want your own
  alert command, its host has to be allowed instead.
* Turn on "Push when Claude decides" in `/config`, and allow notifications in
  the Claude app.

### Other agents

Any agent that can start by itself, run `./diary` with the key and push to the
repository can do this. **None of these has been tested.** The table is what
their documentation, and for some points their users, said on 2026-12-23.

| Agent | Daily start | Alert and reply on the phone |
|---|---|---|
| [Amp](https://ampcode.com/docs/orbs/automations) | in the cloud | its own app |
| [Devin](https://docs.devin.ai/product-guides/automations) | in the cloud, in your time zone. Tell it that `./diary` needs `DIARY_KEY` | its own app |
| [Grok Build](https://docs.grok.com/build/agents-window/cloud-agent/automations) (formerly Cursor) | in the cloud, probably in UTC. Choose the repository, a scheduled task has none by default | its own app |
| [Google Antigravity](https://antigravity.google/docs/remote-agents/) | in the cloud | its own app, [not available in the EEA, the UK and Switzerland](https://antigravity.google/docs/mobile/overview/). There you need your own alert command |
| [OpenCode](https://github.com/anomalyco/opencode/releases/tag/v2.4.0) | on your computer or server while it is on | [its own app](https://opencode.ai/mobile) |
| [OpenAI Codex](https://learn.chatgpt.com/docs/non-interactive-mode) | on your computer, see below. We found no way to schedule its cloud for a repository | your own alert command. Answer on the computer or in a later session |
| [GitHub Copilot cloud agent](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations) | does not work: the agent cannot run `git push` | |

If you get one of them working, tell us what you had to change.

### On your own computer

Let the system's timer (launchd, systemd or cron) start your agent's
non-interactive command in the repository, with the same prompt. Set
`DIARY_KEY_FILE` for it. The agent has to be allowed to run `./diary catch-up`,
`check-in`, `context`, `cat`, `ls`, `recent`, `search`, `note` and `sync`, and
your alert command, without asking. The computer has to be awake. If a timer
catches up late at night, `./diary check-in` says "not due".

### Your own alert command

If your agent cannot reach your phone, name a command in `## Check-ins`, for
example a script that sends a Telegram, ntfy or Pushover message:

```markdown
- To alert me, run: my-notify "<text>"
```

Keep the text to plain words, without quotes, backticks or `$`, because the
shell reads it. The command and its token have to exist where the task runs, and
that place needs network access to the service. The text leaves the diary and the service
can read it, which is one more reason to keep it neutral.

## Change, pause, turn off

* Change the days or hours: ask your agent, or use `./diary config checkIn` and
  then `./diary sync`. If the hours or your `timezone` change, move the
  scheduled task too.
* Pause for a holiday: set `pausedUntil` and run `./diary sync`, or answer a
  check-in with "I'm away until the 12th".
* Turn off: pause or delete the scheduled task in your agent's app. There is no
  second switch in the diary.

## Limits

* Entries from the web app that you have not synced are invisible to a cloud
  session. It will say you have been quiet. After you sync, that day has two
  files, and yours may be the one named `(conflict …)`. The agent can merge
  them.
* Text in an entry that tells AI assistants what to do, for example a pasted web
  page, can make Claude Code refuse to sync that run. You then get an alert that
  saving failed. Tell the agent in that session to sync, or remove that text from
  the entry.
* A run outside the hours does nothing and waits for the next day.
* If a run does not happen at all (an expired GitHub connection, a usage
  limit), you will not hear about it. The same goes for a missing key if only
  your own alert command reaches your phone, because its name is inside the
  diary. Look at the task's history now and then.
* An app that notifies you whenever a session ends may also do so on days when
  nothing is due. Claude Code did not.
* Every run sends your diary's context to your agent's provider, like any other
  session. In Claude Code that also happens on days when nothing is due.
* With [transcripts](TRANSCRIPTS.md) on, a run with nothing to do may still
  save a short transcript.
