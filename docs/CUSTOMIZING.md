# Customising the web app

You can change how `diary serve` looks and what its buttons and messages say.
Everything you change is stored **encrypted in your vault**, in the `.diary/`
folder, so it syncs with your diary and never conflicts with upstream updates.

The easiest way is to ask your agent ("make it cozy", "rename the Today
button to Dziś"). This page is what it follows.

> **Never edit `web/` or `src/` for personal changes.** Those files come from
> upstream; editing them causes merge conflicts when you pull updates.

An open web view picks up every change live. The unlock screen always uses
the default look and English text, because your customisations are encrypted.

## The three layers

Later layers win:

1. `web/style.css`: the default look.
2. A built-in theme, chosen with `./diary config theme <name>`.
3. Your own CSS in `.diary/theme.css`.

## Built-in themes

```sh
./diary config theme cozy      # warm paper, serif type, soft corners
./diary config theme default   # back to the default
```

`./diary config theme nope` lists the available names. Your `.diary/theme.css`
applies on top of whichever theme is active, so you can start from `cozy` and
adjust a few values.

## Your own theme: `.diary/theme.css`

Plain CSS. The supported part is setting the variables below on `:root`.
Read the current file first (`./diary cat .diary/theme.css`; it may not exist
yet), then write the whole file back. `settings-write` asks the owner to
approve on purpose: plain `write` refuses `.diary/`.

```sh
./diary settings-write .diary/theme.css <<'DIARY_EOF_3c9e71a0'
:root {
  --accent: #2e6b4f;
  --radius: 12px;
  --font-read: "Palatino", "Book Antiqua", Georgia, serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --accent: #7fc4a2;
  }
}
DIARY_EOF_3c9e71a0
```

Set colours for dark mode in the `@media (prefers-color-scheme: dark)` block,
or they will be used in both modes. Keep text readable: aim for a contrast of
at least 4.5:1 between `--text`/`--muted` and `--bg`.

### Supported variables (stable)

| Variable | What it changes |
|----------|-----------------|
| `--bg` | Page background |
| `--surface` | Cards, inputs, dialogs |
| `--sidebar` | Sidebar and top bar background |
| `--text` | Main text |
| `--muted` | Secondary text (dates, hints) |
| `--faint` | Least important text, icons |
| `--border`, `--border-strong` | Lines and outlines |
| `--accent` | Links, primary buttons, focus rings |
| `--accent-text` | Text on accent-coloured buttons |
| `--accent-weak` | Selected row in the sidebar |
| `--hover` | Hover background |
| `--danger`, `--danger-weak` | Delete buttons and errors |
| `--warning-bg`, `--warning-border` | Warning banners |
| `--mark` | Search highlights and the "just changed" flash |
| `--code-bg` | Code and image placeholders |
| `--shadow` | Shadow of dialogs and cards |
| `--font-ui` | Font of the interface |
| `--font-read` | Font of entries |
| `--font-heading` | Font of headings and page titles |
| `--font-mono` | Font of code and JSON |
| `--heading-weight` | Boldness of headings (e.g. `600`) |
| `--ui-size` | Base size of interface text (e.g. `15px`) |
| `--read-size` | Size of entry text (e.g. `18px`) |
| `--read-leading` | Line height of entry text (e.g. `1.72`) |
| `--read-width` | Width of the entry text column (e.g. `68ch`) |
| `--view-width` | Width of the main column |
| `--view-padding` | Space around the main column (CSS `padding` value) |
| `--radius` | Roundness of corners; larger panels scale with it |
| `--page-bg-image` | Background image: gradients or `data:` URLs only |
| `--tag-l`, `--tag-c` | Lightness (0–1) and colourfulness (about 0–0.2) of folder colours. Each top-level folder gets a hue from its name; these set how bright and strong all of them are. Set the dark-mode values too |
| `--sidebar-w` | Sidebar width |
| `--series-1` … `--series-8` | Colours of data blocks ([BLOCKS.md](BLOCKS.md)): series and categories take them in order. The defaults are chosen so neighbours stay distinguishable with colour blindness; set the dark-mode values too |

Fonts must be installed on the computer you read on. Web fonts and other
external files are blocked on purpose, so nothing outside your machine learns
when you read your diary.

### Anything else (may need fixing after updates)

Any other CSS works too, for example `.tree-link { letter-spacing: 0.02em; }`.
Class names are not a stable contract: after an upstream update such rules
may stop matching, and need adjusting. The variables above stay stable.
`@import` is ignored.

## Home page: folder groups and descriptions

The home page is a timeline of what was added, edited, moved and deleted,
day by day (see "Activity timeline" in [SECURITY.md](../SECURITY.md) for
where the history comes from). Each day lists that day's journal entry
first, then the other files by group, in this order:

| group | what goes there |
|-------|-----------------|
| `journal` | files matching `dailyPath` |
| `notes` | everything not matched otherwise (default; shown without a heading) |
| `topics` | files matching `contextPinned` (your always-current files) |
| `tools` | for example scripts, templates, cheat sheets |
| `media` | for example generated images, recordings |
| `hidden` | not shown unless "Show transcripts and hidden folders" is ticked; transcripts and `.diary/` are always here |

Give folders a group and a short description with the `folders` setting.
Keys are folder globs (`*`, `**`, `?`); the first match wins:

```sh
./diary config folders '{
  "dziennik/**": {"group": "journal"},
  "tematy/**": {"group": "topics", "description": "One file per living topic"},
  "gitara/narzedzia/**": {"group": "tools", "description": "Tabs and practice tools"},
  "memy/out/**": {"group": "media"}
}'
```

The description is shown as a tooltip on the timeline, under the folder's
title on its page, and next to the folder in `./diary context`, so agents
learn the layout too. Both keys are optional; a folder without a group is
`notes`. Up to 300 characters per description.

Many changes of one kind in one folder on one day become one row that
expands ("12 files added"): from 6 Markdown files, or from 2 other files
(images, data, audio).

## Labels: `.diary/labels.json`

A flat JSON object of `"key": "text"` pairs. Only the keys you list change;
everything else keeps the default. All keys and their English defaults are in
[`web/labels.js`](../web/labels.js).

```sh
./diary settings-write .diary/labels.json <<'DIARY_EOF_8a41d2c7'
{
  "nav.today": "Dziś",
  "recent.title": "Ostatnie wpisy",
  "items.one": "{count} element",
  "items.few": "{count} elementy",
  "items.many": "{count} elementów",
  "items.other": "{count} elementu"
}
DIARY_EOF_8a41d2c7
```

- `{name}` placeholders are filled in by the app; keep them in your text.
- Text that depends on a number has plural keys: `<key>.zero`, `.one`, `.two`,
  `.few`, `.many`, `.other`. Which ones a language uses follows its plural
  rules. English needs `.one` and `.other`; Polish uses `.one`, `.few`,
  `.many` and `.other`. A missing form falls back to `.other`.
- Plural rules and dates follow the diary's locale:
  `./diary config locale pl` (default `en-GB`).
- Unknown keys are ignored. If the file is not valid JSON, the app shows the
  default labels and one message saying what is wrong.
- Error messages that come from the server stay in English.
- Labels on buttons and dialogs that delete or discard your writing are fixed
  and cannot be overridden: `action.delete`, `delete.*`, `editor.discard*`,
  `editor.loadTheirs`, `editor.overwrite`, `upload.replace`,
  `lock.discardAndLock` and `leave.discard`. A changed labels file must not be
  able to disguise them.
