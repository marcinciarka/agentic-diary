# Data blocks: charts and trackers inside Markdown

Any Markdown file in the diary can show small dashboards: a habit tracker, sleep
bars, a countdown, a gallery of generated images. You write a fenced code block
with the language `diary` and a JSON object naming a built-in component. The
web app draws it, in the reader and in the editor preview, and redraws it live
when the Markdown file or its data changes.

````markdown
```diary
{"type": "bar", "title": "Per day", "source": "data/habit.json", "path": "days",
 "x": "date", "y": "count"}
```
````

No user or agent code runs. The app has a fixed set of components and builds
the SVG itself. All text from your data is inserted as text, never as HTML,
and nothing is loaded from outside the vault. A block with a mistake shows a
red box with the reason, and the rest of the page still renders.

Agents usually can't see the page, so check blocks from the command line after
writing them:

```sh
./diary check-blocks                 # every Markdown file
./diary check-blocks dash/habits.md  # one file (or a folder)
```

It prints `path:line: problem` for each broken block (bad JSON, unknown type or
field, missing source, missing field, a path that leaves the vault, too much
data) and exits with 1 if there was any. It needs the key but no browser or
terminal, so it works in cloud sessions.

## Common fields

| Field | Meaning |
|-------|---------|
| `type` | Component: `stat`, `progress`, `bar`, `line`, `ranges`, `calendar`, `timeline`, `gallery`, `table`. Required. |
| `title` | Shown above the component. Required. |
| `caption` | Optional line below it. |
| `data` | The rows inline: an array of objects. |
| `source` | Or: a `.json` or `.csv` file in the diary. Relative to the Markdown file's folder, or to the diary root with a leading `/`. It may not leave the diary (`../../x` is an error). |
| `path` | For JSON sources: dotted path to the array inside the file, e.g. `"days"` or `"log.entries"`. Omit when the file itself is an array. |
| `where` | Keep only rows whose fields equal these values, e.g. `{"status": "missed"}`. |
| `anchor` | The date the block counts from: `"today"` (default) or `"entry"`, the date of the daily entry the block is in (see below). |
| `window` | Keep only rows whose date lies within a number of days around the anchor: `{"field": "date", "from": -1, "to": 3}` keeps yesterday up to three days ahead, both ends included. `field` defaults to `"date"`; `from` or `to` may be left out for an open end. |

CSV files need a header row. Their values are strings; number fields accept
numeric strings, and an empty cell counts as no value.

Dates are `YYYY-MM-DD`. Datetimes are `YYYY-MM-DDTHH:MM` (your local wall
time), or with `Z` or an offset (then converted to the diary's time zone from
`diary config timezone`). "Today" is always today in the diary's time zone.

### Anchor: blocks inside daily entries

Everything that compares with today (the upcoming/past split and "in 3 days"
of a timeline, `daysSince` and `daysUntil`, the highlighted day and the
default month of a calendar, and `window`) uses the block's **anchor**. By
default that is today. With `"anchor": "entry"` it is the date of the daily
entry that contains the block, read from the file's path and the `dailyPath`
setting (`journal/2026/11/2026-11-28.md` → 28 November 2026). So a block in
last Tuesday's entry keeps showing last Tuesday's view, and the same block can
be copied into every day's entry. In a daily entry, a calendar without
`month`/`year` shows the entry's month.

`"anchor": "entry"` in a file that is not a daily entry is an error, and
`diary check-blocks` reports it. If you change `dailyPath`, older entries
under the previous pattern no longer count as daily entries.

Unknown fields are errors, so a typo is reported instead of silently ignored.
Every chart has a **Data** section (a `<details>` table of the values it
shows) for screen readers and exact numbers. Hovering a bar, point, dot or cell
shows its value.

Limits per block: 20,000 characters of JSON, 1 MB per source file, 5,000 rows,
1,100 days on a date axis, 200 images, 8 series or categories (one colour
each, never repeated).

Colours come from the theme variables `--series-1` … `--series-8` (see
[CUSTOMIZING.md](CUSTOMIZING.md)). Series and categories take them in order.
List `categories` to fix which category gets which colour.

## Components

### `stat`: one big number

| Field | Meaning |
|-------|---------|
| `value` | A fixed number or text, or for `daysSince`/`daysUntil` without data, a date. |
| `aggregate` | `count` (rows), `sum` (of `field`), `last` (`field` of the last row), `daysSince` (days from the latest `field` date up to today), `daysUntil` (days to the next `field` date from today on). |
| `field` | The field to aggregate. |
| `label`, `unit` | Text under the number, and after it. |

`{"type": "stat", "title": "Until the trip", "aggregate": "daysUntil", "value": "2027-02-14", "unit": "days"}`

### `progress`: value out of total

| Field | Meaning |
|-------|---------|
| `total` | The goal. Required. |
| `value` | Progress. Default: the number of rows. |
| `dots` | A field; draws one dot per row, coloured by its value (e.g. done / partial / missed), and empty dots up to `total`. |
| `categories`, `labels` | Order of the dot categories, and their display names: `{"partial": "Half"}`. |
| `label` | Text next to "11 / 25". |

### `bar` and `line`: series over categories or dates

| Field | Meaning |
|-------|---------|
| `x` | Category or date field. If every value is a date, the axis is continuous: days without a row stay empty (a gap, not a zero). |
| `y` | A numeric field, or a list of them for several series. |
| `labels` | Display names of the series: `{"min": "Minutes"}`. |

### `ranges`: time segments per row

For sleep phases, shifts, sessions. One row per item; each row has a list of
`[start, end, category]` segments. Times are `HH:MM` or datetimes.

| Field | Meaning |
|-------|---------|
| `label` | Row name field. Default `"label"`. |
| `segments` | Segment list field. Default `"segments"`. |
| `axis` | `"day"` (default, 00:00–24:00) or `"night"`: times from the `cutoff` on count as the evening, earlier ones as the next morning, so a night from 23:00 to 07:00 is one bar. |
| `cutoff` | Start of the night axis. Default `"18:00"`. |
| `categories`, `labels` | Order and display names of the categories (legend). |

On the day axis a segment that ends before it starts is an error ("crosses
midnight? use axis night"). On the night axis, the same goes for one that
crosses the cutoff.

### `calendar`: month grid or year heatmap

| Field | Meaning |
|-------|---------|
| `date` | Date field. Default `"date"`. |
| `value` | Numeric field: the darker the cell, the higher the value. |
| `category` | Or: a field whose value colours the cell (with `categories`, `labels`). Without either, a day with a row is filled. |
| `view` | `"month"` (default) or `"year"`. |
| `month`, `year` | Which month (`"2026-11"`) or year (`2026`). Default: that of the latest date in the data. |

### `timeline`: dated events

Upcoming events (from today on, soonest first), then past ones (newest first),
each with "in 5 days" / "3 days ago".

| Field | Meaning |
|-------|---------|
| `date` | Date field. Default `"date"`. |
| `label` | Text field. Default `"title"`. |
| `kind` | Optional field for the colour, with `labels` for the legend. |
| `limit` | How many past events to show. |

### `gallery`: images from the vault

| Field | Meaning |
|-------|---------|
| `images` | A glob (`"out/*.png"`, `"/memes/**/*.jpg"`; `*`, `**`, `?`) or a list of paths, relative like `source`. Newest first. Only jpg, png, gif, webp, avif and bmp. |
| `captions` | Optional `.json` file: `{"file name.png": "caption"}`. |
| `limit` | Show at most this many. |

No `data` or `source`. Clicking an image opens it.

### `table`

| Field | Meaning |
|-------|---------|
| `columns` | Fields to show, in order. Default: all (up to 16). |
| `limit` | At most this many rows. |

## Complete samples

Each sample is one data file and one Markdown file. Write the data with
`./diary write <path>` (quoted heredoc), the Markdown the same way, then run
`./diary check-blocks <markdown file>`.

### Habit tracker

`habits/reading.json`:

```json
{"goal": 25, "days": [
  {"date": "2026-11-01", "pages": 12, "status": "done"},
  {"date": "2026-11-02", "pages": 4, "status": "partial"},
  {"date": "2026-11-03", "pages": 0, "status": "missed"},
  {"date": "2026-11-04", "pages": 20, "status": "done"},
  {"date": "2026-11-06", "pages": 15, "status": "done"},
  {"date": "2026-11-07", "pages": 9, "status": "partial"}
]}
```

`habits/reading.md`:

````markdown
# Reading challenge

```diary
{"type": "stat", "title": "Since the last missed day", "source": "reading.json", "path": "days",
 "aggregate": "daysSince", "field": "date", "where": {"status": "missed"}, "unit": "days"}
```

```diary
{"type": "progress", "title": "November challenge", "source": "reading.json", "path": "days",
 "total": 25, "dots": "status", "categories": ["done", "partial", "missed"],
 "labels": {"done": "Read", "partial": "A little", "missed": "Missed"}, "label": "days logged"}
```

```diary
{"type": "bar", "title": "Pages per day", "source": "reading.json", "path": "days",
 "x": "date", "y": "pages", "labels": {"pages": "Pages"}, "caption": "5 November has no entry, so it stays empty."}
```
````

### Sleep log

`health/sleep.json` (phases from a sleep tracker export):

```json
[
  {"night": "Mon 23", "phases": [["23:10", "23:40", "light"], ["23:40", "01:50", "deep"],
                                 ["01:50", "02:30", "rem"], ["02:30", "06:55", "light"]]},
  {"night": "Tue 24", "phases": [["22:45", "00:30", "deep"], ["00:30", "00:45", "awake"],
                                 ["00:45", "04:10", "light"], ["04:10", "06:40", "rem"]]},
  {"night": "Wed 25", "phases": [["2026-11-26T00:20", "2026-11-26T03:00", "deep"],
                                 ["2026-11-26T03:00", "2026-11-26T07:30", "light"]]}
]
```

`health/sleep.md`:

````markdown
# Sleep

```diary
{"type": "ranges", "title": "Sleep phases", "source": "sleep.json", "label": "night",
 "segments": "phases", "axis": "night", "categories": ["deep", "light", "rem", "awake"],
 "labels": {"deep": "Deep", "light": "Light", "rem": "REM", "awake": "Awake"}}
```
````

### Upcoming events

`plans/events.csv`:

```csv
date,title,kind
2026-12-03,Dentist,health
2026-12-24,Christmas Eve at my parents',family
2027-02-14,Trip to Lisbon,travel
2026-11-10,Concert,fun
```

`plans/index.md`:

````markdown
# Plans

```diary
{"type": "timeline", "title": "What's coming", "source": "events.csv", "kind": "kind",
 "labels": {"health": "Health", "family": "Family", "travel": "Travel", "fun": "Fun"}, "limit": 5}
```

```diary
{"type": "stat", "title": "Lisbon", "aggregate": "daysUntil", "value": "2027-02-14", "unit": "days to go"}
```
````

### Image gallery

Images generated by a script with `./diary run --in memes --out memes/out -- …`
land in `memes/out/`. Optional captions in `memes/captions.json`:

```json
{"monday.png": "Monday again", "coffee.png": "Fourth cup"}
```

`memes/index.md`:

````markdown
# Memes

```diary
{"type": "gallery", "title": "Latest", "images": "out/*.png", "captions": "captions.json", "limit": 24}
```
````

### In a daily entry

Blocks to add to each daily entry (for example with
`./diary append <today's entry>`, using the path from `./diary today --path`).
They read `plans/events.csv` from the sample above and count from the entry's
own date, so old entries stay as they were on that day.

````markdown
```diary
{"type": "timeline", "title": "Next 3 days", "source": "/plans/events.csv", "kind": "kind",
 "anchor": "entry", "window": {"from": 0, "to": 3}}
```

```diary
{"type": "stat", "title": "Since I quit coffee", "aggregate": "daysSince", "value": "2026-10-31",
 "anchor": "entry", "label": "the first coffee-free day was 1 November", "unit": "days"}
```
````

`daysSince` counts whole days between the two dates. To show "day N" with the
start date as day 1, use the day before the start as `value`, as above
(1 November is day 1, 28 November is day 28).

## Not supported

There is no way to run your own JavaScript or HTML in a page. If a component is
missing, the plan is to add new built-in types rather than run custom code.
