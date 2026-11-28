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

* **The number of blobs**: roughly how many files and folders you have.
* **Approximate sizes**: Padmé padding hides exact sizes, but a 4 MB photo still
  looks different from a 2 KB note.
* **When you write**: git commit timestamps and which blobs changed together.
  If that matters, commit less often or in batches.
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
  own machine.
* **AI agents**: whatever the agent reads or writes (`diary context`,
  `diary cat`, your notes) is sent to the model provider like any other
  conversation. Choose a provider and settings you're comfortable with, and
  keep `recentDays` in `.diary/config.json` small if you don't want much
  history loaded every time.
* **Cloud agent sessions** (e.g. Claude Code on the web or mobile): the key is
  configured as an environment variable of the cloud environment. Anyone who
  can see or use that environment can use the key. Use a personal (not shared)
  environment.
* **Web app**: decrypts on your machine and listens on `127.0.0.1` only.
  * Access needs a session obtained through the link printed at startup
    (256-bit token) or by entering the key.
  * Cookies are HttpOnly and SameSite=Strict.
  * The Host header is checked against an allow-list (DNS rebinding).
  * Mutating requests must be same-origin and carry a custom header (CSRF).
  * A strict Content-Security-Policy is applied and nothing is loaded from
    other origins. External images in entries are not fetched.
  * Decrypted files are served with `Content-Security-Policy: sandbox` and
    `nosniff`, so a malicious SVG or HTML file can't run scripts.
  * Markdown is rendered with an escape-first renderer, so raw HTML is never
    interpreted.
  * Listening on other interfaces needs `--allow-remote`. Use an SSH tunnel
    instead.

## Guard rails against accidental plaintext

* `.gitignore` is an allow-list: a photo or note dropped anywhere in the
  project is ignored by git.
* `vault/.gitignore` admits only blob-shaped names.
* `diary install-hooks` enables a pre-commit hook. It rejects any staged vault
  file that isn't a well-formed encrypted blob, and any file outside the known
  project files.
* CI runs `diary check` on every push.
* `diary export` refuses to write decrypted files inside the project.
* `diary attach --move` deletes the plaintext original after encrypting it.
* `diary sync` stages only `vault/` and commits with the content-free message
  "Update diary".

## If your key leaks

1. Run `diary rotate-key` and update `DIARY_KEY` everywhere. Then run
   `diary sync`.
2. Old commits are still encrypted with the **old** key, so anyone holding the
   old key and the history can read past states. To remove them, rewrite
   history, for example by starting a fresh repository from the current state:

   ```sh
   git checkout --orphan fresh && git add -A && git commit -m "Diary"
   git branch -D main && git branch -m main && git push -f origin main
   ```

   Forks, clones and caches made before that may still hold the old history.

## Reporting a vulnerability

Please open a private security advisory on the GitHub repository rather than a
public issue.
