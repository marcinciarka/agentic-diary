# Security

agentic-diary is designed so that the repository, including every commit in
its history, can be **public** without revealing anything personal. This page
lists what that protects, what it doesn't, and how to keep it that way.

## What is protected

Everything you put in the diary is encrypted before it touches the disk:

* text, markdown, JSON, images and any other files
* file and folder **names** and the folder structure
* dates of entries (`created`/`updated`), file types and exact sizes
* your personal agent instructions and settings (`.diary/`)

Without the key, the repository shows only random file names containing
authenticated ciphertext (see [docs/FORMAT.md](docs/FORMAT.md)).

## What is still visible to someone with the repository

* **The number of blobs**: how many files + folders you have in total (each
  has one fixed-size metadata blob; files also have a content blob).
* **Approximate content sizes**: with Padmé padding, sizes leak to within
  about 3-6 %. Data blobs under 4 KiB all look the same, but a 4 MB photo
  still looks different from a 2 KB note.
* **When you write and how much**: git commit timestamps, and which blobs a
  commit added and removed. An edit deletes the old blobs and adds new ones in
  the same commit, so commits link the old and new blobs of the same file and
  show "one file was edited and grew". A rename or move rewrites only metadata
  blobs (one per item in a moved folder), so renames, edits and folder sizes
  are distinguishable. Batch writes (`diary sync` less often) if that matters
  to you.
* **Commit metadata**: the author name and email are public. Commits made by
  `diary sync` carry only the date (midnight UTC), not the time of day or time
  zone, but GitHub still records when you push, and commits made with plain
  git keep their real time. Set a pseudonymous `git config user.name` and
  `user.email` in this repository, and prefer a private repository with a
  neutral name.
* **That you use agentic-diary**: the code is in the repo.

## Cryptography

* 256-bit random master key, generated with `crypto.randomBytes`.
* Per-blob key from HKDF-SHA256 with a 256-bit random salt, then AES-256-GCM
  with a random nonce. The blob id and kind are authenticated as associated
  data, so blobs can't be swapped, renamed or edited without detection.
* Only Node's built-in `node:crypto`. **The project has no third-party
  dependencies**, so there is no npm supply chain to attack.
* Because the key is random rather than password-derived, brute force is not a
  realistic attack. The flip side: **if you lose the key, the diary is gone.**
  Keep it in a password manager.
* Decrypted metadata is schema-validated before use, so even a buggy client
  holding the key cannot make another client touch files outside the vault.

### Known limitations

* **Rollback**: someone with write access to the repo can restore an old
  version of a blob (an old, validly encrypted state) or delete blobs. They
  can't forge or read content. Protect your repo with GitHub's normal controls
  (branch protection, 2FA) and look at `git log` if something seems off.
* **Memory**: decrypted data lives in process memory while the CLI or web app
  runs. Keys and buffers are wiped where practical, but JavaScript can't
  guarantee it.

## Where your key and decrypted text go

* **DIARY_KEY / DIARY_KEY_FILE**: whoever can read your environment or key
  file can read the diary. Prefer `DIARY_KEY_FILE` with `chmod 600` on your
  own machine. `diary init` offers to save the key to `~/.diary-key` with mode
  600, and points Claude Code at it through `.claude/settings.local.json`
  (git-ignored). Answer no if you would rather keep the key only in a password
  manager. The deny rules in `.claude/settings.json` stop Claude Code's Read
  tool from opening `~/.diary-key` and stop the plain commands `env` and
  `printenv`. They do not stop `cat ~/.diary-key` through Bash or other ways
  to dump the environment, so they guard against accidents and are not a
  sandbox.
* **AI agents**: whatever the agent reads or writes (`diary context`,
  `diary cat`, your notes) is sent to the model provider like any other
  conversation. Choose a provider and settings you're comfortable with, and
  keep `recentDays` in `.diary/config.json` small if you don't want much
  history loaded every time. `contextPinned` files are sent in every session,
  `contextExclude` keeps files out of the recent entries, and
  `contextMaxBytes` caps the total. In Claude Code the shipped
  `SessionStart` hook loads this context into every session in this project
  that has the key, before you ask anything. It never prints the key and
  stays under Claude Code's 10,000-character hook limit, so Claude Code does
  not save it to a separate file. Remove the `hooks` entry from
  `.claude/settings.json` if you would rather load the context only on
  request.
* **Agent transcripts**: Claude Code stores tool output and heredoc text,
  which is decrypted diary text, in `~/.claude/projects/<project>/*.jsonl`,
  and large outputs in `tool-results/` next to them. The `cleanupPeriodDays`
  setting in Claude Code controls how long they are kept. Logs of cloud
  sessions are outside this tool's control.
* **Diary transcripts** (off by default, see
  [docs/TRANSCRIPTS.md](docs/TRANSCRIPTS.md)): when enabled, a `Stop` hook
  runs `diary transcript --hook` after every Claude Code turn. It reads the
  session log named in the hook input, and only if that is a regular
  `.jsonl` file under `~/.claude/projects/` (or `$CLAUDE_CONFIG_DIR/projects/`)
  after resolving symlinks. With `--codex` the allowed directory is instead
  `$CODEX_HOME/sessions/` (default `~/.codex/sessions/`). The session ID
  and project directory are checked against the log metadata.
  It parses the log in memory, keeps only what you typed and the agent's
  visible replies (tool calls and tool output, which hold decrypted diary
  text, are dropped), and writes it straight into the vault, encrypted. It
  writes no plaintext to disk, starts no other program, prints only a status
  line and never quotes the log in error messages. A transcript holds
  everything you said in the session, including things you chose not to put
  in an entry: delete it with `diary rm` if you don't want it kept.
* **Cloud agent sessions** (e.g. Claude Code on the web or mobile): the key is
  configured as an environment variable of the cloud environment. Anyone who
  can see or use that environment can use the key. Use a personal (not shared)
  environment.
* **Check-ins** (off until you set them up, see
  [docs/CHECK-INS.md](docs/CHECK-INS.md)) are cloud sessions that start by
  themselves, with nobody watching:
  * *The key.* Every run clones the default branch and runs its code with
    `DIARY_KEY` in the environment. **Anyone who can push to that branch can
    get the key at the next run.** The code-change check in `diary sync` does
    not help, because a fresh clone has nothing older to compare with. Keep the
    repository private and to yourself, use 2FA, and pause the task if
    something looks wrong.
  * *What is sent.* Each run sends the diary context to the model provider and
    leaves it in that session's log. In Claude Code this happens also when
    nothing is due, because the session-start hook loads it first.
  * *Injection.* A run reads the diary to find things to mention, so a pasted
    text in an entry could try to steer it. The run instructions allow it only
    to mention what it finds and only a few commands until you answer. Setup
    recommends no connectors and no network beyond git. In Claude Code the
    `ask` rules below stop it from changing your settings. Some other agents
    run every command without asking, and there only the instructions protect
    you. None of this is a sandbox.
  * *Alerts* go through your agent's app, or a service you choose, to your lock
    screen. The alerts your agent writes hold no diary content unless you allow
    it. If its app sends notifications of its own, check what they show.
  * *Metadata.* Pushes at the same time of day show your evening hours, that
    you had been quiet, and when you answered. Commits from the cloud may carry
    your GitHub name instead of the pseudonym set on your computer.
* **Branch names, pull requests, session titles**: some agent platforms name
  branches/PRs after your first message — which is diary content. In a public
  repository those names are public. The agent instructions forbid putting
  content there, but platform-generated names are outside their control:
  prefer a **private** repository when you write from cloud sessions, and
  merge work branches without opening descriptive PRs.
* **Agent permissions**: `.claude/settings.json` pre-approves only diary
  commands that read or add content, or merge diary branches. `config`,
  `settings-write`, `run`, `rm`, `export`, `import` and `rotate-key` have an
  `ask` rule, so Claude Code asks you every time, also in auto mode. The
  pre-approvals have no effect in Claude Code's cloud sessions. The `ask` and
  `deny` rules do, if the session has only this repository and is not part of a
  claude.ai project. `attach` and `mv` have neither rule: they ask, or in auto
  mode a classifier decides. `write`, `append`, `mv` and `attach` refuse
  `.diary/` (your instructions and settings), so an injected instruction in a
  diary entry cannot quietly rewrite the instructions future sessions load.
  The rules match the command as written (`./diary config …`), so they guard
  against accidents and simple injections, not against an agent that sets out
  to avoid them. `run` executes any command it is given, so
  pre-approving `./diary run:*` would pre-approve every command. `attach` refuses system locations (`/proc`, `/sys`,
  `/dev`, `/etc`, `/run`, also when reached through a symlink such as macOS
  `/private/etc`), hidden files and the key file unless `--any-path` is
  given, and the CLI drops `DIARY_KEY` from its environment
  before starting any other program. A permission allow-list is not a
  sandbox, though: an agent that can run arbitrary shell commands can read
  its own environment, including the key.
* **Web app**: decrypts on your machine and listens on `127.0.0.1` only.
  * Access needs a session token obtained through the link printed at startup
    (single use, valid 10 minutes) or by entering the key.
  * The token is sent as a bearer header and kept in `sessionStorage`. No
    cookies are used, because browsers share cookies between all ports of
    `127.0.0.1`, and any other local web server could receive them. Lock ends
    every session.
  * The Host header is checked against an allow-list (DNS rebinding).
  * Mutating requests must be same-origin and carry a custom header (CSRF).
  * A strict Content-Security-Policy is applied and nothing is loaded from
    other origins. External images in entries are not fetched.
  * Decrypted files are served with `Content-Security-Policy: sandbox` and
    `nosniff`, so a malicious SVG or HTML file can't run scripts.
  * Images and audio are shown inline only for an allow-list of types (raster
    images; mp3, m4a, aac, wav, ogg, opus, flac, weba). The file's extension and
    its stored type must both be on the list. The app fetches the bytes with
    the session token and plays them from a `blob:` URL whose type it sets
    itself, never the server's `Content-Type`. Anything else, SVG included,
    is download-only.
  * Markdown is rendered with an escape-first renderer, so raw HTML is never
    interpreted.
  * Data blocks (```` ```diary ````, see [docs/BLOCKS.md](docs/BLOCKS.md))
    are JSON naming one of a fixed set of built-in components. The app builds
    their SVG with DOM calls, inserts all data as text, runs no code from the
    diary, reads sources only through the same vault API (paths that leave
    the vault are rejected), and shows images only through the same
    allow-listed raster path as entries. Sources and rows are size-capped.
  * Live updates (`/api/events`) need the same session token; the stream ends
    when the session ends or the diary is locked.
  * Activity timeline (`/api/activity`): the history is derived from the git
    log of `vault/m` by decrypting old metadata blobs; the vault format is
    unchanged. The result lives in server memory (dropped on lock) and in a
    local cache, `.git/agentic-diary/history`, encrypted with the vault key
    as a normal blob (kind `history`, mode 600). It is inside `.git/`, so it
    is never committed or pushed. After a key rotation it no longer decrypts
    and is rebuilt; blobs written under an earlier key are skipped and
    counted. Limits: several edits between two syncs show as one, and a
    deletion only has the date of the commit that recorded it.
  * Your own theme (`.diary/theme.css`) is applied as a constructed
    stylesheet. It can restyle the page but the CSP still blocks every
    external `url()`, font and `@import`, so a theme cannot make the browser
    contact anyone. Label overrides (`.diary/labels.json`) are inserted as
    plain text, never as HTML. Both are encrypted in the vault, so the unlock
    screen always shows the defaults.
  * Listening on other interfaces needs `--allow-remote`. Use an SSH tunnel
    instead.

## Guard rails against accidental plaintext

* `.gitignore` is an allow-list: a file dropped in the project root is ignored,
  and media/document types (`*.jpg`, `*.pdf`, …) are ignored everywhere.
* `vault/.gitignore` admits only names of exactly 32 hex characters plus the
  fixed marker files.
* `diary sync` runs the same staged-content check as the pre-commit hook
  before committing (so it protects fresh clones where no hook is installed).
  It also verifies that every blob in every outgoing commit decrypts with
  your key, and it won't push without the key. It refuses to push if the key was rotated on another device, and
  refuses to pull changes to the software itself unless you pass
  `--allow-code-changes`, so a compromised writer can't silently get code run
  on your computer.
* `diary install-hooks` (also enabled automatically by the first
  `diary sync` or `diary context`) adds a pre-commit hook for manual commits. It accepts only
  well-formed blobs and exact marker files in the vault, and only known
  code-like project files outside it.
* CI runs `diary check` on every push. That is a last line of defence: by
  then, the commit is already public.
* `diary export` refuses to write decrypted files inside the project.
* `diary run` decrypts only into a fresh mode-700 folder in the system temp
  directory (`/dev/shm` on Linux when `TMPDIR` is unset), refuses one inside the project, keeps the key out of the
  command's environment, and deletes the folder when the command ends (also
  on errors, SIGINT and SIGTERM). After SIGKILL or a power cut the decrypted
  copy stays in the temp folder until the next `diary run` removes it (or the
  OS clears the temp dir). Files are unlinked, not shredded. While the command runs, its files are
  readable to your user account like any other temp file. Removing
  `DIARY_KEY` from the child's environment is not a security boundary: a
  command running as your user can read the key from a parent's
  `/proc/<pid>/environ` (Linux) or from the key file. Only run commands you
  trust.
* `diary attach --move` deletes the plaintext original after encrypting it.
* `diary sync` stages only `vault/` and commits with the content-free message
  "Update diary".

## If your key leaks

1. First stop or update every device and cloud environment that uses the
   key, so nothing keeps writing with it.
2. Run `diary rotate-key`, store the new key, update `DIARY_KEY` everywhere,
   then run `diary sync`. A device that later tries to push entries made with
   the old key is stopped, because `diary sync` checks every blob in every
   outgoing commit against the current key and refuses to push without a key. `diary recover --old-key-file <file>` re-encrypts
   those entries under the new key.
3. Old commits are still encrypted with the **old** key, so anyone holding the
   old key and the history can read past states. Force-pushing a rewritten
   history is **not enough**: GitHub keeps old commits reachable by their
   SHA, and through pull request refs and forks. Delete the repository and
   create a new one from the current state:

   ```sh
   rm -rf .git && git init -b main && git add -A && git commit -m "Diary"
   # create a NEW empty repository, then:
   git remote add origin <new-url> && git push -u origin main
   ```

   For a public repository, also ask GitHub Support to purge cached views.
   Clones made before that may still hold the old history.

## How this has been reviewed

The cryptography uses standard primitives from Node's `node:crypto`
(AES-256-GCM, HKDF-SHA256, `randomBytes`). How they are combined (per-blob
keys, padding, random names) is this project's own design, and **it has not
had an independent security audit**. The reviews so far were done by the
author together with AI agents, in several rounds. Each finding was fixed with
a test or documented as a limitation on this page. Before you rely on it, read
the [What is still visible](#what-is-still-visible-to-someone-with-the-repository)
and [Known limitations](#known-limitations) sections.

What those rounds changed:

* **Backend:** invisible characters and empty `--date` values are rejected in
  paths, and `attach` refuses system locations even through symlinks (it used
  to be possible to reach `/etc` through macOS `/private/etc`).
* **Web app:** SVG files are served only as downloads, never as same-origin
  blobs. Autolinking runs in linear time and paste and upload got safer.
  Search words stay out of the URL and the tab title is always "Diary", so
  neither lands in browser history. Locking in one tab locks every tab, and
  DNS prefetch is off.
* **Sizes:** every data blob is padded to at least 4 KiB, so short notes all
  look the same.
* **Prompt injection:** writes to `.diary/` (your instructions, theme,
  labels) need `settings-write`, which always asks you. Data blocks can't
  read `.diary/`, and the Delete and Discard buttons can't be relabelled.
* **Accidental plaintext:** the commit guard allows only known file types
  per folder, `diary check` in CI also checks tracked files outside the
  vault, and the guard installs itself on the first `diary context`.
* **Metadata:** `diary sync` sets commit dates to midnight UTC.
* **Agent transcripts:** the default context budget went from 200 KB to
  25 KB, and `cat` pages long files under Claude Code.
* **`diary run`:** temp dirs are tagged with the process id, and stale ones
  left after a crash are removed. On Linux they live in RAM (`/dev/shm`).
* **Denial of service:** the glob matcher was rewritten to run in linear
  time.
* **Docs:** this page used to overstate some guarantees (blob identity
  across commits, the key being hidden from `diary run`). Those claims were
  corrected.

Decided against, for now: decoy re-encryptions to hide which file was edited,
a real sandbox for `diary run`, and an encrypted manifest that would hide the
number of blobs.

## Reporting a vulnerability

Please open a private security advisory on the GitHub repository rather than a
public issue.
