<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/wordmark-dark.png">
  <img src="docs/images/wordmark-light.png" alt="Agentic Diary" width="360">
</picture>

A private diary that you keep in an ordinary git repository, even a public
one. You can write to it from anywhere through an AI agent. Everything you put
in it is encrypted: entries, photos, file and folder names, and the agent's
personal instructions. Reading it requires your key and a small local web app.

```text
 you ──"note that I finished the book"──▶ AI agent ──▶ ./diary note … ──▶ vault/ (encrypted) ──▶ git push
                                                                               │
 you ◀──────────── readable, editable diary ◀── ./diary serve (localhost) ◀────┘  needs DIARY_KEY
```

![The web app's home page: a timeline of what was written, added and edited each day](docs/images/home.png)

## What you get

* **Everything encrypted.** Entries, photos and other files, file and folder
  names, your settings and theme, the agent's personal instructions, and your
  own scripts and their data. AES-256-GCM, a key per blob, padded sizes and
  random file names, so the repository only holds blobs like
  `vault/d/7f3c…e91a`. See [SECURITY.md](SECURITY.md) and
  [docs/FORMAT.md](docs/FORMAT.md).
* **Agent-friendly.** A `diary` CLI, a [CLAUDE.md](CLAUDE.md), a `/diary`
  skill and a session-start hook for Claude Code, and [AGENTS.md](AGENTS.md)
  for other agents. The agent can keep "living" files in the diary and use
  them as long-term memory.
* **A calm web app.** A timeline of what changed each day as the home page,
  folder tree, Today, search, a Markdown editor with live preview, and live
  updates when an agent writes. It runs only on your
  machine.
* **Images and files.** Paste, drag or upload photos in the web app, or hand
  them to the agent. The web app encrypts them on upload, the agent with
  `diary attach --move`, and entries show them inline. External images are never loaded, so nobody learns when
  you read your diary.
* **Built-in components.** Write a small JSON block in any Markdown file and
  the web app draws it: `stat`, `progress`, `bar`, `line`, `ranges` (sleep
  phases across midnight), `calendar`, `timeline`, `gallery` and `table`. The
  data comes from `.json` or `.csv` files in the diary. Ask the agent for "a
  habit tracker for my reading" and it writes the page and the data, then
  checks them. See [docs/BLOCKS.md](docs/BLOCKS.md) and the
  [reading tracker screenshot](docs/images/tracker.png).
* **Your own scripts.** Keep scripts in the diary and run them on decrypted
  copies in a private temp dir with `diary run`. Their output goes straight
  back into the vault.
* **Your own structure.** Create, rename and move folders however you like,
  with a configurable path for the daily journal.
* **No dependencies.** It needs Node.js 20 or later and nothing else, so there
  is no `npm install` and no supply chain.

## Make it yours and keep getting updates

Everything you customise lives in the vault, encrypted, next to your entries:

| What | Where | How |
|------|-------|-----|
| How the agent writes, who the people in your life are, where things go | `.diary/instructions.md` | web app, or `./diary settings-write .diary/instructions.md` |
| Time zone, daily path, language, what the agent loads | `.diary/config.json` | `./diary config <key> <value>` |
| Look of the web app | built-in theme + `.diary/theme.css` | `./diary config theme cozy`, or ask the agent ("make it cozy") |
| Button and message texts, another language | `.diary/labels.json` | ask the agent ("call the Today button Dziś") |
| Dashboards and trackers | any Markdown file with ```` ```diary ```` blocks | ask the agent |
| Your own tools | scripts and data in any diary folder | `./diary run` |

Upstream only changes the code (`src/`, `web/`, `docs/`) and never touches
`vault/`, so pulling a new version doesn't conflict with your diary or your
customisations. The one rule is not to edit `src/` or `web/` for personal
changes. CLAUDE.md tells agents the same. Themes that set only the
[documented CSS variables](docs/CUSTOMIZING.md#supported-variables-stable)
keep working across updates. See [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md).

The same page in the default look, in dark mode, with the built-in `cozy`
theme, and with a custom `theme.css`. The logo takes its colours from the
theme.

| Default | Dark mode |
|---------|-----------|
| ![Default theme](docs/images/theme-default.png) | ![Default theme in dark mode](docs/images/theme-dark.png) |
| **Cozy** | **Custom `theme.css`** |
| ![Cozy theme](docs/images/theme-cozy.png) | ![Custom green theme with monospace headings](docs/images/theme-custom.png) |

Labels and the `locale` setting change the interface text and date format.
Your entries stay as you wrote them.

| French | Italian |
|--------|---------|
| ![Interface in French](docs/images/labels-fr.png) | ![Interface in Italian](docs/images/labels-it.png) |

## Get your own diary

1. **Create your copy.** Use **Use this template**, or fork the repo and clone
   it.

   > A fork of a public repo is public. That's fine, because everything is
   > encrypted, but you can also make the copy private for extra peace of
   > mind.

2. **Create the vault and key:**

   ```sh
   ./diary init
   ```

   It prints a key like `adk1-Vb3…`. **Store it in your password manager now.**
   Without it, nobody can read the diary, including you. Then clear your
   terminal scrollback, which still contains it.

3. **Make the key available.** `init` offers to save the key to
   `~/.diary-key`, readable only by you (Enter = yes; `--save-key <file>`
   picks another file and skips the question). If you say no, it prints the
   command to do it yourself. Either way it sets `DIARY_KEY_FILE` for Claude
   Code in `.claude/settings.local.json`, which git ignores, so start a new
   Claude Code session afterwards.

   For the CLI in your own shell, add this to your profile:

   ```sh
   export DIARY_KEY_FILE=~/.diary-key
   ```

   Other agents see that variable only after you restart the editor. You can
   also set the key itself with `export DIARY_KEY='adk1-…'`, but typed in a
   terminal that line lands in your shell history.

4. **Set your time zone**, so "today" is your today even when an agent runs
   in UTC:

   ```sh
   ./diary config timezone Europe/Warsaw
   ```

5. **Turn on the plaintext guard and save.** First check that
   `git remote -v` points at **your own** repository. A fresh clone of the
   template may still point at the project you copied.

   ```sh
   ./diary install-hooks
   ./diary sync          # commits vault/ with the message "Update diary" and pushes
   ```

Have an existing diary in plain files? Import it, then delete the plaintext
copy yourself:

```sh
./diary import ~/Documents/old-diary            # keeps its folder structure
./diary import ~/Documents/old-diary archive    # or put it under archive/
```

## Writing through an agent

Open the repository in Claude Code (or another coding agent) and say what you
want:

> /diary Had lunch with Anna at the new ramen place, she's moving to Lisbon in March.

> Add this photo to today's entry, it's the view from the hike. *(attach the image)*

> What did I write about the job interview last month?

In Claude Code, a session-start hook in `.claude/settings.json` runs
`./diary context --hook` and puts the context into the session for you.
Without a key it prints only `diary locked: set DIARY_KEY or DIARY_KEY_FILE`
and the session starts normally. Claude Code limits hook output to 10,000
characters, so the hook version is shortened when needed and tells the agent
to run `./diary context` for the rest. Other agents run `./diary context`
first. That loads your **encrypted personal
instructions** (`.diary/instructions.md`), your settings and recent entries,
so it knows your style, the people in your life and where things go. Edit those
instructions in the web app, or with
`./diary settings-write .diary/instructions.md` (the agent's tool asks you for
approval before it runs). When the agent is done it runs
`./diary sync`.

### Using the diary as the agent's long-term memory

If the agent keeps "living" files up to date (a current-state file per topic,
small data files), tell `diary context` what to load:

```sh
./diary config contextPinned '["topics/*.md", "context.md"]'   # always printed in full
./diary config contextExclude '["**/*.json", "data/**"]'      # never printed as recent entries
```

Patterns use `*` (within a folder), `**` (any folders) and `?`. Recent
entries are the journal of the last `recentDays` days, picked by the date in
`dailyPath`, followed by other text files changed in that period. Each file is
printed once. If everything together exceeds `contextMaxBytes` (default
25 KB), the oldest recent entries are skipped first and the output lists
them.

### Conversation transcripts (optional)

Entries are summaries, and summaries lose nuance ("borderline", "the doctor
said maybe"). Turn on transcripts and a `Stop` hook in Claude Code saves an
encrypted transcript of each conversation, at
`transcripts/{YYYY}-{MM}-{DD}-{session}.md`: what you typed and what Claude
replied, without tool calls or their output. Later sessions can check a
detail in the transcript instead of trusting the summary. Transcripts are
not loaded at session start, but `diary search` finds them.

```sh
./diary config transcripts '{"enabled": true}'
```

Details, turning it off and deleting old transcripts:
[docs/TRANSCRIPTS.md](docs/TRANSCRIPTS.md).

### On the go (Claude Code on the web or mobile)

1. Connect your diary repository to Claude Code on the web.
2. In the cloud environment settings, add the environment variable
   `DIARY_KEY` with your key. Use a **personal** environment, not one shared
   with others. Anyone who can use that environment can read your diary.
3. Start a session on your phone and dictate:
   `/diary <what happened>`.

Cloud sessions can often push only to their own work branch. You don't have
to merge those by hand: `diary sync` also tries to update main, and every new
session, local or cloud, first merges any branch that changes only the diary.
If it can't merge one (for example a branch that also changes code), the
session tells you. `./diary catch-up` does the same on demand.

> **Photos from your phone:** the agent can encrypt a photo only if it
> receives it as a file. If your client only shows images to the model, add
> photos later through the web app's Upload or image paste.

> **Use a private repository for cloud sessions.** Some platforms
> automatically name branches, pull requests or session titles after your
> first message, and that is diary content. Encryption can't protect names the
> platform generates outside the repository.

### Check-ins (optional)

For the days you forget to write. Once a day your agent starts a session by
itself. If the diary has been quiet for a few days, it leaves a short note,
alerts your phone, and saves your answer as an entry. You choose after how many
days, between which hours, and what it looks for. It is made for Claude Code in
the cloud, where the daily start and the alert are tested, and should work with
other agents that can start on a schedule.

Ask your agent to *set up check-ins*, or see
[docs/CHECK-INS.md](docs/CHECK-INS.md).

## Reading: the web app

```sh
./diary serve           # → prints http://127.0.0.1:4321/auth?token=…
```

Open the printed link. It signs you in, and works once within 10 minutes.
After that, open `http://127.0.0.1:4321` and paste your key. With no `DIARY_KEY` set,
the server starts locked and unlocks only in the browser.

![The web app showing a daily entry with a photo and a list of upcoming events](docs/images/hero-entry.png)

You get a folder tree, Today, search, a markdown editor with live preview,
image paste or drag-and-drop, uploads, and move, rename and delete. Changes
made elsewhere, for example by an agent through the CLI, show up live, and
what changed is briefly highlighted.

To change the look or the wording, ask your agent ("make it cozy", "call the
Today button Dziś") or see [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md). There
is a built-in cozy theme (`./diary config theme cozy`), and your own theme and
labels are stored encrypted in the vault, so they never conflict with
upstream updates. To read
from another device, use an SSH tunnel (`ssh -L 4321:127.0.0.1:4321 host`)
rather than exposing the server.

## CLI

```text
diary note [text]                 append a timestamped note to today's entry (or stdin)
                                  [--date YYYY-MM-DD|yesterday] [--no-time]
diary today                       show today's entry
diary check-in                    say whether a check-in is due (for a scheduled agent)
diary context [--days N]          personal instructions + settings + pinned files + recent entries (for agents)
diary write <path> [--text T]     create/replace a file from --text or stdin   [--create-only]
diary append <path> [text]        append to a file
diary cat <path>...               print files
diary attach <file>... <dest>     encrypt local files into the diary            [--move]
diary ls [folder] [-r] [--json]   list
diary tree [folder]               folder tree
diary recent [--limit N]          recently changed files
diary search <text> [--regex] [--in folder]   files containing all the words
diary mkdir | mv | rm [-r]        organise
diary run [--in F]... [--out F] -- <cmd> [args...]   run a script on decrypted copies in a private temp dir
diary transcript --hook           save this Claude Code conversation, encrypted (Stop hook, if enabled)
diary check-blocks [path]         check the ```diary data blocks in Markdown files (file:line)
diary sync [--no-push]            check + commit the vault (content-free message) and push
diary serve [--port P]            web app on 127.0.0.1
diary config [key value]          settings: timezone, dailyPath, locale, recentDays, contextPinned, …
diary status | verify [--fix] | check | rotate-key | recover | import | export | install-hooks | keygen
```

`./diary` works without installing anything. To get a global `diary`
command, run `npm link`.

### Settings (`.diary/config.json`, encrypted)

| key          | default                                     | meaning                                   |
|--------------|---------------------------------------------|-------------------------------------------|
| `dailyPath`  | `journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md`   | where `note` / Today write                |
| `timezone`   | system time zone at `init`                  | IANA zone used for "today" and timestamps |
| `locale`     | `en-GB`                                     | language of the daily heading, and of dates and plural forms in the web app |
| `recentDays` | `7`                                         | how many days of journal (and other recent changes) `diary context` loads |
| `contextPinned` | `[]`                                     | glob patterns of files `diary context` always prints in full, e.g. `["topics/*.md", "context.md"]` |
| `contextExclude` | `[]`                                    | glob patterns of files `diary context` never prints as recent entries, e.g. `["**/*.json", "data/**"]` |
| `contextMaxBytes` | `25000`                                | size limit for the files `diary context` prints; the oldest recent entries are skipped first |
| `transcripts` | `{"enabled": false, "path": "transcripts/{YYYY}-{MM}-{DD}-{session}.md"}` | save encrypted Claude Code conversation transcripts; see [docs/TRANSCRIPTS.md](docs/TRANSCRIPTS.md) |
| `checkIn`    | `{"afterDays": 2, "from": "17:00", "to": "21:00"}` | when a scheduled agent may ask you to write, optionally with `pausedUntil`; see [docs/CHECK-INS.md](docs/CHECK-INS.md) |
| `theme`      | `default`                                   | built-in web app theme (`default`, `cozy`); see [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md) |
| `folders`    | `{}`                                        | folder globs with a timeline group and a description, e.g. `{"topics/**": {"group": "topics", "description": "…"}}`; see [docs/CUSTOMIZING.md](docs/CUSTOMIZING.md#home-page-folder-groups-and-descriptions) |

## Charts and trackers

A Markdown file can hold data blocks that the web app draws as stats,
progress dots, bar and line charts, time ranges (e.g. sleep phases across
midnight), calendars, timelines, galleries and tables:

````markdown
```diary
{"type": "bar", "title": "Pages per day", "source": "reading.json", "path": "days", "x": "date", "y": "pages"}
```
````

Ask your agent for "a habit tracker for my reading" and it writes the data
file and the page, then checks them with `./diary check-blocks`. The page
updates live when the data changes. Components, fields and samples:
[docs/BLOCKS.md](docs/BLOCKS.md).

## Scripts on diary data

Keep small scripts and their data in the diary and run them without
decrypting anything into the repository:

```sh
./diary run --in memes/templates --in memes/data --out memes/out -- python3 memes/templates/make.py
```

`run` decrypts each `--in` folder (or file), keeping its diary path, into a
private temp dir under the system temp folder (mode 700, refused if it is
inside the project). The command runs there, with `DIARY_RUN_DIR` set to that
dir and without `DIARY_KEY`/`DIARY_KEY_FILE` in its environment. If it exits
with 0, files that are new or changed under `--out` (default: the first
`--in`) are encrypted back and listed. Deleted files are not deleted in the
diary, and symlinks are ignored. The temp dir is always removed, also on an
error or Ctrl+C. Removed means unlinked, not overwritten. The exit code is the
command's.

For a single file a pipe is enough:
`./diary cat --raw data/x.json | python3 transform.py | ./diary write data/x.json`.

## Images in entries

Store images next to the entry, or anywhere in the diary, and reference them
with relative paths:

```markdown
![The lake at sunrise](2026-11-28-lake.jpg)
![Old photo](/photos/1999/summer.jpg)     <!-- leading / = diary root -->
```

External images (`https://…`) are deliberately not loaded. Loading them would
tell a third party when you read your diary.

The same syntax on an audio file (mp3, m4a, aac, wav, ogg/oga, opus, flac, weba)
shows a player, with the text in brackets as its caption. A plain link
(`[listen](song.mp3)`) stays a link. Players never autoplay, and a recording
is loaded only when its player scrolls into view. Opening an audio file on
its own shows the same player.

```markdown
![Voice memo from the walk](2026-11-28-walk.m4a)
```

## Backups and leaving

* The git remote is an encrypted backup. Clone it anywhere.
* `./diary export / ~/diary-plain` decrypts everything back to normal files.
  You are never locked in.
* `./diary verify` decrypts every blob to check integrity.

## Keeping up with upstream

Your diary and your customisations live only in `vault/`, which upstream
never touches. To get new features:

```sh
git remote add upstream https://github.com/marcinciarka/agentic-diary.git   # once
git pull upstream main
```

A copy made with **Use this template** has its own history, so the first
pull needs `--allow-unrelated-histories`. A fork doesn't.

## Development

```sh
npm test        # node --test, no dependencies
```

Code lives in `src/` (crypto, vault, CLI, server), `web/` (UI) and `test/`.
See [docs/FORMAT.md](docs/FORMAT.md) before changing anything in the format.

## License

MIT
