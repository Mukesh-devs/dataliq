# Design decisions

Design decisions and clarifications, with the reasoning.

## D1 — Repository root is the project root

The plan shows a `dataliq/` folder. This repository *is* the project, so
`src-tauri/`, `src/`, `scripts/` etc. live at the repo root. A Cargo workspace
at the root lets `cargo fmt/clippy/test` run from the root as the check script
expects.

## D2 — Dependency versions

Pinned to the newest stable releases that were at least two weeks old when the
project started (2026-10-26), with these exceptions:

- **React 18.3.1, not 19.** The data grid (`@glideapps/glide-data-grid` 6.0.3,
  its latest stable) declares React `16–18` as its peer range. Only an alpha
  supports React 19. The grid is the core of the app, so we stay on React 18
  until a stable grid release supports 19.
- **TypeScript 6.0.3, not 7.** `typescript-eslint` 8.71 supports TypeScript
  `< 6.1`. TypeScript 7 (the native port) is not yet supported by the lint stack.

## D3 — License: MIT

The plan allows Apache-2.0 or MIT. MIT is the shortest and the most common in
the Tauri ecosystem.

## D4 — Optimized dependencies in debug builds

`[profile.dev.package."*"] opt-level = 2` in the root `Cargo.toml`. DuckDB is
compiled from bundled C++ and is far too slow unoptimized; this keeps
`cargo test` and `tauri build --debug` usable without changing our own crate's
debug experience.

## D5 — Playwright UI flows run on Linux only

UI flows run against the Vite dev server in Chromium with Tauri IPC mocked, so
they test our frontend, not the OS webview. Screenshot baselines depend on font
rasterization, which differs per OS; baselines are rendered on Ubuntu 24.04 and
the e2e CI job runs there only. Native builds are still checked on all 3 OSes.
`@playwright/test` is pinned to 1.63.0 to match the Chromium build available in
the development container.

## D6 — UI settings persisted in local storage (for now)

Theme and density live in a Zustand store persisted to the webview's local
storage. Backend settings (memory limit, cache) use a JSON settings file from
step 3; UI settings move there when the settings screen arrives.

## D7 — `query_arrow` (materialized) instead of `stream_arrow`

The duckdb crate's Arrow iterators **panic** if fetching a chunk fails, and a
streaming fetch can fail mid-way (for example after a cancel). We use
`Statement::query_arrow`, which executes the whole statement before the
iterator starts, so errors and interrupts surface as `Result`s. This is safe
because every query the UI runs is bounded: grid pages and previews use
`LIMIT`, and user SQL results (v0.3) are materialized into a temp table and
paged. `run_query` also caps responses at 100,000 rows.

## D8 — Parameters inside table functions

User values (including file paths) are bound as parameters even inside table
functions, e.g. `read_csv(?, delim = ?)`. DuckDB re-binds such prepared
statements at execution time; this is covered by the engine tests.

## D9 — No debug info for dependencies

DuckDB's bundled C++ build produces ~6 GB of debug info per build
configuration. `[profile.dev.package."*"] debug = false` keeps `target/` small;
our own crate keeps full debug info.

## D10 — `.zst` support

DuckDB reads `.zst` CSV/JSON through the zstd file system registered by its
Parquet extension, which we compile in. So `.csv.zst`, `.tsv.zst`,
`.json.zst` and `.ndjson.zst` are supported in addition to `.gz`.

## D11 — Fixture generator written in Rust

`scripts/gen_fixtures` is a Rust crate rather than a Python script: it reuses
DuckDB (Parquet) and rust_xlsxwriter (Excel) with no extra toolchain, and works
the same on all 3 OSes. Text output uses an in-crate SplitMix64 PRNG so files are
byte-identical everywhere; a test pins the SHA-256 of a small sample.

## D12 — Truncated .gz files

DuckDB treats an unexpected end of a gzip stream as the end of the data
(`CompressedFile::ReadData` stops when the underlying file returns 0 bytes), so
a truncated `.gz` reads "successfully" with missing rows. The preview shows the
readable rows; the full import (v0.1 step 7) runs our own gzip integrity check
(`flate2`, which validates the stream end and CRC) alongside DuckDB and reports
"This compressed file looks damaged or incomplete" instead of silently
caching partial data.

## D13 — Delimiter fallback when one row is bad

DuckDB's sniffer requires every sampled row to have the same column count; one
bad row makes it fall back to a single text column. When auto-detection yields
a single column whose header contains `,` `;` tab or `|`, we retry with that
delimiter. The read then fails on the real problem, and we locate the first bad
line with DuckDB's `store_rejects` tables over the sniffer sample, giving
"Line 7 has 4 columns, expected 3. Try "Ignore bad rows" in Import settings."
Messages say "Line" (file line numbers) rather than "Row".

## D14 — UI flows replay recorded backend responses

`e2e/tauri-mock.ts` installs a fake `window.__TAURI_INTERNALS__` and replays
responses recorded from the real backend (`e2e/recordings/backend.json`,
written by `src-tauri/tests/ui_recordings.rs`). A normal `cargo test` fails if
the recordings drift from what the backend returns.

## D15 — Playwright runs against the production bundle

The plan says UI flows run against the Vite dev server. Glide Data Grid's
`useDebouncedMemo` sets a `mountedRef` to false in an effect cleanup and never
resets it, so under React StrictMode's dev-only double mount the grid's
accessible cell mirror (`role="gridcell"`) never renders. Production builds
are unaffected. Playwright therefore runs `vite build` + `vite preview`, which
also tests the bundle that ships.

## D16 — Go to row bypasses Glide's `scrollTo`

Browsers cap element heights at ~33M px; 50M rows × 28 px is 1.4B px. Glide
compensates by mapping scroll positions proportionally after big jumps, but
its own `scrollTo` (and scroll-to-selected-cell) adds a relative delta that the
mapping then misreads, landing at the end of the table. `scrollToRow.ts`
computes the real scrollTop for the wanted virtual position, and the cell is
selected only after the jump has rendered.

## D17 — Import progress through DuckDB's C API

The `duckdb` crate does not expose `duckdb_query_progress` or the raw
connection handle. The engine therefore opens the database itself through the
C API (`engine/raw.rs`, `duckdb_open_ext` with our settings) and wraps it with
`Connection::open_from_raw` for normal queries. Imports run on a raw
connection with `enable_progress_bar` on; a second thread polls
`duckdb_query_progress` (atomics inside DuckDB) every 250 ms and emits
`import-progress` events. For CSV, DuckDB's percentage is based on bytes read
— compressed bytes for `.gz` — which is what the plan asks for.

## D18 — Caching disabled and low disk space

With caching off, imports still write a DuckDB file (paging needs a table with
contiguous rowids) but into a per-process temp folder deleted on exit. When the
cache disk lacks room for the estimated database (0.5× the file size, or
1.5× for compressed input, plus 1 GB — measured databases are ~0.2× and
~0.4×), the import stops with a plain message and the UI
offers **Read directly**: the grid then pages `read_csv(...)` with
LIMIT/OFFSET — no disk needed, slower when jumping deep into the file.

## D19 — Parquet paging by `file_row_number`

Parquet is queried in place. Pages use
`read_parquet(?, file_row_number = true) WHERE file_row_number BETWEEN …`,
which DuckDB pushes down to row groups: ~23–28 ms per page anywhere in a
50M-row file, versus 36 → 86 ms for LIMIT/OFFSET as the offset grows. Files
that already have a `file_row_number` column fall back to LIMIT/OFFSET.

## D20 — Arrow IPC recordings are compared decoded

Arrow buffers under NULL slots carry whatever memory DuckDB left there, so
IPC bytes for the same result differ between runs. Tests that guard recorded
or committed IPC data compare decoded record batches, never raw bytes.

## D21 — Excel: calamine + Appender, rules for headers and blank rows

Excel files are read with calamine (no DuckDB extension needed, works
offline). For `.xlsx` the preview streams cells and stops after the first
rows (54 ms for a 1M-row sheet); the full import reads the sheet, infers one
type per column from all values (integral numbers → BIGINT, other numbers →
DOUBLE, dates → DATE/TIMESTAMP, mixed → VARCHAR) and appends rows with
DuckDB's Appender into the cached database. Formula cells use their cached
values. Fully empty rows are skipped. The header row is the first non-empty
all-text row, skipping title rows that have fewer cells than the rows below;
users can pick another row or "No header row". The legacy `.xls` fixture is
written by `scripts/make_xls.py` (xlwt), since no Rust crate writes BIFF8.

## D22 — Native menu on macOS only

_Replaced by D47 (v1.0): every OS has a menu bar now._

macOS apps are expected to have a menu bar (and it provides Copy/Paste in
text fields), so DataLiq installs the standard menu plus File > Open… /
Close Tab there. On Windows and Linux a menu bar would add a row of chrome
the layout doesn't have; the same actions are on the keyboard (Ctrl+O,
Ctrl+W, Ctrl+Tab), in the tab bar, and in the command palette (v0.2).

## D23 — One integration-test binary

Every Rust integration-test binary links DuckDB statically (~100 MB each).
All integration tests live in `src-tauri/tests/it/` as modules of one binary,
which cut `target/` growth and link time considerably.

## D24 — AppImage size is outside the installer budget

The 40 MB installer budget is met by the `.deb` and `.rpm` (19.4 MB), which
use the distribution's WebKitGTK. An AppImage must bundle WebKitGTK and
GStreamer to run everywhere, which makes it ~92 MB; there is no way to get
it near 40 MB without dropping the format. We keep it (it is the only
package for distributions without .deb/.rpm) and record its size separately.

## D25 — Idle memory is measured as PSS and reported with private memory

"Idle memory (whole app incl. webview)" is measured as the PSS of all app
processes, which counts shared library pages proportionally. On Linux under
Xvfb this is 241 MiB, over the 200 MB budget, but only 77 MiB of it is
private memory; the rest is WebKitGTK/JavaScriptCore code, the DuckDB code
in our binary, and llvmpipe (software GL, absent with a GPU). We report both
numbers and revisit on real desktops with GPUs on all three OSes in v1.0
rather than chase library pages now.

## D26 — Benchmark baselines come from the CI runner

The regression guard compares against `bench/baseline/<os>.json`, recorded
by the Bench workflow itself, because timings from a developer machine don't
transfer to a CI runner. Without a baseline the workflow only reports (and
uploads the results to commit as the baseline). The guard keeps the fastest
of 5 runs and ignores slowdowns under 5 ms, because shared runners are noisy.
It runs on version tags, on demand, and on pushes that change the benchmark
itself (to record a baseline), not on every push.

## D27 — View SQL: bound values, local "today", NULL-friendly negation

Views (`src-tauri/src/view/`) are built from a serializable `ViewSpec`.
Column names are looked up in the dataset's schema (unknown names are a plain
error) and quoted; every value, including regex patterns and search text, is
a bound parameter. Text tests (`contains`, `starts_with`, `ends_with`,
`regexp_matches`) run on a column's text form, so they work on any type;
comparisons use the column's own type, so dates are given as ISO text.

DuckDB's `current_date` lives in the ICU extension, which we don't bundle
(and extensions are never downloaded), so "last N days" binds both ends of
the range from the user's local date, computed in Rust. That is also what
the user means by "today", and it makes the SQL testable with a fixed date.

A negated filter is `NOT coalesce(test, FALSE)`, so "doesn't contain x"
keeps NULL cells instead of silently dropping them, as SQL's three-valued
logic would. Sorts are always `NULLS LAST`, in both directions.

## D28 — A quoted empty CSV field is an empty string

DuckDB's CSV reader treats `""` as NULL by default (`allow_quoted_nulls`).
That erases the difference between "no value" and "an empty string" that a
file states explicitly, and DataLiq shows NULL and empty text differently.
We read CSV/TSV with `allow_quoted_nulls = false`: an unquoted empty field is
NULL and `""` is an empty string. The cache format version was bumped so
files imported before the change are imported again.

## D29 — Sorted views: first and last rows first, full sort in the background

A sort has to read every row, and writing 50M sorted rows takes 20–40 s on
a 4-core machine — over the 10 s budget. What the user needs first is the
top of the sort (and often the bottom), which DuckDB answers with a single
scan using a top-N heap (about 1 s). So a sorted view writes its first
10,000 rows at once and opens; a background job then writes the last 10,000
(from the exact reverse order: every key flipped, NULLs first, tiebreak
descending) and finally the full sort into the session's scratch database,
and the dataset switches to that table. Pages in the head or tail are served
immediately; pages in the middle wait for the full table. A `view-ready`
event tells the UI when it is done ("first rows in …, sorting the rest…" →
"sorted in …").

Filter-only views are counted immediately (and read through their query)
and written out in the background too, so deep pages get fast without
delaying the count. Views live in a scratch database on disk (compressed,
not counted against the memory limit) that is deleted on exit; leftovers
from a crash are removed at the next start. Ties keep file order for
imported tables (rowid tiebreak).

Sorting only the row ids (15.6 s) and joining back for each page was
rejected as a replacement: pages took over a second each. Measured again
at v1.0 (DuckDB 1.5.6) it is a good bridge: over an imported table, the
background job writes the view's order by row id right after the tail
(one 8-byte value per row: 50M rows in about 4 s), and pages in the middle
are read through it (0.3 s each) until the full sort lands (then about
10 ms). Every page of a 50M-row sort by date and price is readable after
5.7 s instead of 24 s, by a text column after 12.2 s instead of 43 s;
the 10 s budget is met for number and date keys. Views over a query or a
Parquet file (no stable row ids) still wait for the full sort.

## D30 — Column profiles from one aggregate query per column, not SUMMARIZE

The plan suggests DuckDB's `SUMMARIZE`. It profiles every column of a
relation at once, computing approximate quantiles and `approx_unique` for
all of them, so profiling one column of a 9-column, 50M-row view pays for
all nine. Instead a profile runs three queries over the view (filters and
search, no sort): one aggregate (count, non-null count, min, max, mean,
sample std dev, distinct — exact up to 10M rows, HyperLogLog above, marked
"≈"), a fixed-width histogram, and the 10 most common values, grouped by the
typed value and cast to text only for the rows kept. Each column takes
0.4–2.8 s on 50M rows (budget < 3 s).

Header mini-histograms use the same histogram query for every number, date
and boolean column, after a single scan for all their ranges. They are
exact (not sampled) and load behind the grid; the headers grow from 32 to
46 px to fit them, and the status bar has a toggle to turn them off
(persisted).

## D31 — "Copy as SQL" reads the file itself; copy and cancel rules

"Copy view as SQL" must run as-is in plain DuckDB and give the rows on
screen, so it cannot name the app's cache table. It selects from the file's
own reader call (`read_csv(...)` with the detected dialect, `read_json`,
`read_parquet`) with every value inlined as a literal (`?` inside quoted
strings and identifiers left alone), the shown columns in display order
under their display names, and, when sorted, a `row_number() OVER ()`
tiebreak so equal keys keep file order as they do in the app (rowid). Tests
run the copied SQL in a fresh DuckDB connection and compare every value
with the app's view, ties included.

Excel sheets are read with DuckDB's `excel` extension (`read_xlsx`): the
rows below the header (`header = false`, an open-ended `range`), blank rows
dropped as the import does, each column aliased to the app's name, and
integer columns cast back from DOUBLE. An on-demand test downloads the
extension and checks it against the app's import cell by cell. DuckDB can't
read `.xls`, so for those the SQL names the sheet as a table to load first.

Copying a selection as CSV/TSV/JSON/Markdown/SQL INSERT reads the rows
through the grid's page cache in chunks of 5,000 and stops at 100,000 rows
(the status bar says so); bigger extracts belong to Export (v0.3).
Shift+Ctrl+C opens the command palette already filtered to "Copy ".

Cancel (status bar or palette) abandons a view still being computed: the
tab goes back to the rows on screen and the filters they were computed for.
For a sort finishing in the background (D29) it drops the sort and keeps
filters and search, since a half-written sort can't page its middle rows.

## D32 — SQL panel: tables from step 1, one session connection, capped results

The plan names tables for open files in step 2, but a SQL panel with nothing
to query can't be used or tested, so step 1 already registers every tab with
full data as a view in the in-memory main schema, named from its file
("Sales 2024.csv.gz" → `sales_2024`, then `sales_2024_2`, …); step 2 adds
renaming and `current_view`. A view over the dataset costs nothing and
follows re-imports (`CREATE OR REPLACE`).

The panel runs on one session connection of its own, so `CREATE TEMP TABLE`,
`SET` and variables carry over between statements as in any SQL client; the
grid and views keep their own connections. A newer panel query interrupts
the running one before taking the session. Scripts are split into
statements in the frontend (`;` outside strings, quoted names, `$$` and
comments), run in order, and the last statement's rows are shown; DuckDB's
`LINE n` + caret gives the error position, mapped back into the editor
(selections included). Until results become pageable datasets (step 3) the
panel shows the first 10,000 rows and says so.

The dialect for highlighting and completion is CodeMirror's PostgreSQL,
the closest it ships to DuckDB; formatting uses sql-formatter's DuckDB
dialect.

## D33 — Give DuckDB's cached pages back after imports and big views

While a file imports (or a big sort is written), DuckDB uses memory up to
its limit (50 % of RAM by default) and then keeps the pages cached; the
process stayed at 1–1.5 GB after a large import on Windows. Once an import
or a view write finishes, the engine lowers the memory limit for a moment
and restores it, which makes DuckDB evict its unpinned pages (166 → 61 MiB
after a 100 MB CSV here). The grid reads them back from the cache files on
demand (operating-system file cache), at no visible cost. It only happens
when nothing runs: every query, statement and import holds a shared "busy"
guard, and the release only proceeds if it can take it exclusively without
waiting. The limit itself stays configurable (`memoryLimitMb` in
`settings.json`); memory use during an import is expected.

## D34 — Layout toggles and the cell menu

The left sidebar (Ctrl+B), the SQL panel (Ctrl+J) and the column-profile
panel (Ctrl+Alt+B) have show/hide buttons at the top right of the window,
like editors have; the choice is kept. The right panel asks for a column
when none was profiled yet. Right-clicking a cell selects it (unless it is
part of the selection) and opens a menu: copy (TSV like Ctrl+C), copy with
headers, copy the cell value or the column name, copy as CSV/TSV/JSON/
Markdown/SQL INSERT, keep or exclude rows with this value, sort, profile and
reload the file (filters kept). The webview's own menu (reload, print,
inspect) is turned off everywhere except in text fields, which keep
cut/copy/paste.

## D35 — SQL results are written once, on the session, into the scratch database

A query in the SQL panel can read temp tables and variables of the panel's
session (D32), which other connections can't see, so its rows can't be
paged by re-running it elsewhere. The panel's last statement, when it is a
query (SELECT, WITH, FROM, VALUES, TABLE, DESCRIBE, SHOW, SUMMARIZE, PIVOT),
is written once on the session connection as
`CREATE TABLE dl_scratch.main.r_<n> AS SELECT * FROM (<query>)` (DuckDB
keeps the query's order) and becomes a dataset like a written-out view: the
grid pages all of its rows, a tab can own it (filters, sort, profiles, copy,
"Copy view as SQL" over the query), and it is a SQL table itself
(`result_1`). Error positions are moved back one line to the user's text.
Writing costs a little more than showing the first rows of a huge
`SELECT *`, but every result behaves the same; other statements (EXPLAIN,
PRAGMA, CREATE …) still show their rows as they come, up to 10,000. The
panel drops its previous result when a new one replaces it, unless that
result was opened in a tab.

## D36 — Exports: DuckDB `COPY` for text and Parquet, rust_xlsxwriter for Excel

CSV, CSV.gz, TSV, Parquet (zstd), JSON (one array) and NDJSON are written
by DuckDB's own `COPY (<view>) TO …` on a raw connection: it streams in
parallel, reports progress through the same progress bar as imports and
stops on `duckdb_interrupt`. The view is the same SQL the grid pages (built
from the ViewSpec with values inlined, since COPY takes no parameters),
projected to the shown columns in display order under their display names
(made unique: "total", "total (2)"). Excel files are written with
rust_xlsxwriter in constant-memory mode from DuckDB's streamed Arrow
batches (`stream_arrow`, read with `Statement::step` so an interrupt is an
error, not a panic): numbers, booleans, dates and timestamps as typed
cells (date serials with a date format), integers past 15 digits, values
outside Excel's dates and NaN/infinity as text, text cut to Excel's 32,767
characters. Past 1,048,575 data rows the user chooses more sheets (each
with the header) or the first sheet only; the outcome says how many rows
were left out. Every export goes to `<file>.partial` and is renamed when
complete, so a cancel or an error never leaves half a file or replaces a
good one. "Selected rows" are view positions (`row_number() OVER ()` over
the view query, which keeps the order the grid pages; tested against the
grid on a 300,000-row multi-threaded view, sorted and unsorted). The
suggested name is `<file>-export.<ext>`, never the open file's own name.

## D37 — "Open view in SQL panel" queries the file's table, not the file

"Copy view as SQL" must run anywhere, so it reads the file itself
(`read_csv('…')`). Inside the app the same SQL is rendered over the tab's
SQL table instead (`FROM "sales"`, D32), so editing and running it
reads the imported data, not a 5 GB file again; it is formatted and put in
the editor as one undoable change (Ctrl+Z brings the old text back). It is
not run by itself: a big view written as a result costs time the user
didn't ask for yet. Tested to give exactly the view's rows through the
panel's own path (`sql_result`).

## D38 — Charts: aggregated in DuckDB, a Grid | Chart switch per tab

A chart is computed by one query over the view's rows (filters and search;
sort and shown columns don't change a chart) and only its small result
reaches the UI: bar, horizontal bar and line group by any column (dates by
day, week, month or year) with up to four measures (count, sum, average,
min, max, distinct count); categories keep the 50 largest groups by the
first measure and say how many there are ("Top 50 of 1,234 groups");
numbers and dates on the x axis keep their order (up to 10,000 points); a
histogram reuses the column-profile binning with a chosen bar count; a
scatter plot takes a repeatable reservoir sample of 5,000 points and says
so ("5,000 of 50,000,000 points (random sample)"). On 50M cached rows each
takes 0.09–1.7 s. The plan's layout has no place for charts, so each tab's
toolbar gets a Grid | Chart switch: the chart takes the grid's place under
the same filter bar, and each tab keeps its own chart. ECharts is imported
per chart type (bar, line, scatter, custom for histograms) with the canvas
renderer, plus the SVG renderer for export. Series colours are the
data-viz reference palette's first four slots as tokens (`--series-1..4`,
own steps for dark), checked with its validator against our surfaces:
all pass except light-mode contrast of slots 3–4, so every chart also has a
table view of its values. Bars are at most 24 px thick with 4 px rounded
ends, lines 2 px, one value axis only, legend from two series up, text in
the text colours.

## D39 — Cleaning recipes: one chain of CTEs over the file, a new dataset

A recipe is an ordered list of steps, each a `SELECT` over the step before
(`WITH base AS (…), step_1 AS (…), step_2 AS (… FROM step_1) …`), so the
whole recipe is one query DuckDB plans at once and the exported script is
the same text. Column steps keep the column's place (`SELECT a, f(b) AS b,
c`); rows keep file order (duplicates keep the first row, by a row number
taken over the step's input). Change type uses `TRY_CAST` (or
`try_strptime` with a format), so a value that doesn't convert becomes
empty, and the step says how many did. Remove rows reuses the view's
filter builder with the test turned around, so the rows where the test
can't tell (NULL) stay. The output is a new dataset read through its query
and written to a session table in the background, exactly like a view, so
the cached file never changes. The tab's base becomes the cleaned rows:
the grid, filters, profiles, charts, exports and the tab's SQL table all
read them, and filters on columns a step removed or renamed are dropped.
The grid switches only when the cleaned rows' view is open, so it never
shows one set of columns over another's pages. A failing step stops the
recipe there: the rows are those of the steps before it, the step shows
DuckDB's message and the later steps say they weren't applied. Undo and
redo keep up to 100 recipes per tab. SQL results (already a query) have no
recipe.

## D40 — Recipe files: JSON with the columns they were made for

A saved recipe is a small JSON file (`"format": "dataliq-recipe"`,
`"version": 1`) holding the steps exactly as the app sends them to the
backend, the name of the file it was made on and that file's columns with
their types. Loading it onto any open file replaces that tab's recipe (one
undo brings the old one back) and compares the columns: missing columns
and columns of another type are named in the Clean panel ("This file has no
column “joined”: steps using them may fail"), and the steps still apply, so
a step that can't run says why on its own line. Files from a newer
version, other JSON and damaged recipes are refused with a sentence each.
The exported `.sql` script is the same query the app runs (D39) over the
file's reader, with a two-line header and each step's description as a
`--` comment above it; disabled steps are left out. Files are written whole
(a `.partial` file renamed), and only as `.json` or `.sql`.

## D41 — Comparing files: one full outer join, a tab of differences

Two open tabs are compared by key columns the user picks (a column named
like `id`, `key`, `code` or `…_id` is suggested). Each side's rows get
their file order and the occurrence of their key, and the join is on the
keys plus that occurrence, so a repeated key never multiplies rows: the
first `id = 5` before is matched with the first after, the second with the
second, and a third only after is added; repeated keys are counted and
mentioned. Columns both files have are compared with `IS DISTINCT FROM`
(NULL = NULL), as text when their types differ (said in the bar); columns
only one side has are listed and not compared. Comparing a cleaned tab
compares its cleaned rows. The result opens as a new tab whose rows are
only the differences, in the first file's order then the added rows:
`status`, the keys, `changed` (the changed columns' names), then each
compared column with its new value and, for columns that changed
somewhere, a `… (before)` column right after it. One aggregate query gives
the counts (added, removed, changed, the same, changes per column); the
rows are a dataset written in the background like a view, so filters,
sort, search, charts, export and "Copy view as SQL" (one query over both
files' readers) work as on any file. The bar's counts filter the rows by
status; changed cells (and their old values) are filled with a soft amber,
added rows green, removed rows red, as tokens with dark steps.

## D42 — Data quality warnings: counted with the filters that show them

Six checks, run when the Quality panel opens (and again after each
cleaning step) on the rows the tab reads: a column empty in at least 20%
of rows; text with a space at the start or end; text that is at least half
numbers but not all; text that is at least half dates written in two or
more formats; numbers further than 3 interquartile ranges outside the
middle half; and exact duplicate rows. Each warning is counted with the
very tests its "Show rows" button puts on the view (the empty, regex and
range filters), so the button always shows that many rows; duplicates,
which no column filter can show, open a query in the SQL panel listing
each duplicated row with its number of copies. Where a cleaning step fixes
a warning (trim, change type to number, remove duplicates) the panel adds
it to the recipe. Spaces are the ones `trim` removes (spaces, not tabs),
so the fix clears its warning. On 50M rows a full check took 33 s with
exact quartiles and six regexes per text column; the outlier bounds now
come from a repeatable sample of 100,000 rows (all rows when fewer), and
only text columns that are at least 40% numbers or dates in that sample are
tested for them in full, so every count is still over all rows: 6.2 s.

Unique keys (the usual case) are found with one `count(DISTINCT hash(keys))`
per side; then rows join on the keys alone, without numbering each key's
occurrences, which sorts both sides. On 50M rows against 50M (5M
differences) the numbering ran out of the container's disk while
spilling; without it the comparison takes 14 s (D41).

## D43 — Folders and patterns: an explicit file list, one table, a file column

A folder (the data files directly in it) or a pattern (`logs/*.csv.gz`,
`data/**/*.parquet`, matched with the `glob` crate) is resolved to an
explicit, name-ordered list of files, which DuckDB reads together with
`union_by_name` (a column missing from a file is empty there) and a
`filename` column holding each row's path relative to the folder (or
`source_file` when a file already has a `filename` column). Every file's
format is detected from its contents; the most common format wins, and
files of other formats and empty files are left out and counted in the
header's tooltip. Excel workbooks are not combined. The first file is
sniffed and its CSV settings apply to all; a mix of compressed and plain
files reads with DuckDB's per-file `auto` compression, and every gzip file
is checked for damage. The import, the cache (keyed on a digest of every
file's path, size and modification time, so adding, removing or editing
any file is a new version), views, SQL and "Copy as SQL" work as for one
file; a Parquet folder is queried in place. Open it with Open folder
(Shift+Ctrl+O, the empty window, the macOS File menu), a pattern from the
palette, by dropping a folder, or with `dataliq <folder>`.

Matching columns by name makes DuckDB sniff every file, which costs
seconds for a large folder (200 small `.csv.gz` files: 4.5 s before the
first rows, and the app binds the reader more than once). So when every
CSV file starts with the same header line (read cheaply in Rust, through
gzip, after any skipped lines), the files are read with the first file's
dialect and types (`files_to_sniff = 1`, no `union_by_name`): 0.28 s for
the same folder. If a later file's values then don't fit those types
(text in a number column), the import reads the folder again with every
file sniffed, so the result is the same either way; only that rare import
takes longer.

## D44 — URLs: httpfs on demand, not cached, credentials in the keychain

`https://`, `http://` and `s3://` files open like local ones (Open URL… in
the palette, or `dataliq <url>`), read by DuckDB's httpfs extension. The
app stays offline by default (the engine turns off DuckDB's extension autoloading and
autoinstalling): httpfs is installed once into the app's cache folder
(`duckdb-extensions`) and loaded only when the first URL is opened, with a
plain message when there is no internet to fetch it. The plan asked for
httpfs to be bundled; the `duckdb` crate can build in json and parquet
(and icu, autocomplete) but has no httpfs feature, so the signed extension
is downloaded from DuckDB on first use instead. That one download is the
only network access the app makes on its own behalf. The format comes from
the URL's file name (no query), since there is no file to sniff; Excel URLs
are refused. Parquet is queried in place in byte ranges, a page at a time;
CSV and JSON import into the session as usual but are never cached, because
the server's copy can change without a size or date we can trust. S3
settings (key ID, secret, region, endpoint, URL style, HTTPS) are one
keychain entry (`keyring`: macOS Keychain, Windows Credential Manager,
Secret Service on Linux); the UI is shown everything but the secret, and
saving with an empty secret keeps the stored one. They become a temporary
DuckDB secret for the session, so nothing sensitive is written to disk.
HTTP errors are said in words (404: no file at this address; 401/403:
refused, with a pointer to the S3 settings).

## D45 — Database files: attached read-only, a table at a time

SQLite (`.sqlite`, `.sqlite3`, `.db`, `.db3`) and DuckDB (`.duckdb`, `.ddb`,
or a `.db` whose header says DuckDB) files are told apart by their first
bytes and attached `READ_ONLY` once per session, under a name made from the
file name (`Shop Data.duckdb` → `shop_data`, with `_2` … when two files
share a name), so the SQL panel can query any of their tables too. A
"Table" picker in the header lists tables (with row counts for DuckDB, which
knows them) and then views, `main` first and other schemas as
`schema.table`; the first table opens. DuckDB tables are queried in place
(columnar, fast); SQLite tables are imported and cached like a CSV file,
each table its own entry, because paging through SQLite from DuckDB is
slow. A file that changed on disk is detached and attached again. SQLite
needs DuckDB's sqlite extension, installed on first use like httpfs (D44);
DuckDB files need nothing. SQLite has no date type, so its dates arrive as
text (Clean changes the type). "Copy as SQL" gives `sqlite_scan(path,
table)` for SQLite, which runs in plain DuckDB with the extension; a DuckDB
table is given by its attached name (`"shop"."main"."orders"`), which
needs `ATTACH 'path' AS shop (READ_ONLY)` outside DataLiq. Databases can't
be combined in a folder or read from a URL. A file another program holds
open for writing, and one from another DuckDB version, are said in words.

## D46 — Workspaces: a `.dataliq` file of tabs, opened in place of the tabs

"Save workspace" (Ctrl/Cmd+S; "Save workspace as…" with Shift) writes the
open tabs, the SQL panel (text, open, height) and the side panels to a
`.dataliq` JSON file (`format: dataliq-workspace`, `version: 1`). For each
tab it keeps the file and only what was set on it: import settings (CSV
options, Excel sheet, database table), filters, sort and search, column
layout, SQL table name, chart and mode, recipe, and which side panel was
open. Comparison and SQL result tabs have no file behind them and are left
out (the notice says how many). The backend owns the file and its paths
and passes each tab's settings through unread, so new tab settings need no
backend change. Every file is stored by absolute path and, when inside the
workspace's folder, by its path from there: a moved or shared project
folder finds its files again. Opening a workspace (palette, file dialog,
drop, recent files, `dataliq work.dataliq`) replaces the open tabs, since a
workspace is a whole working state; each file opens as usual (from the
cache when unchanged) and its view and recipe apply when its data is ready,
the way a reload does. A missing file's tab says it is missing. Save writes
the same file again; data files are never touched.

## D47 — A menu bar on every OS, made of the palette's commands

D22 left Windows and Linux without a menu bar; people looking for Open,
Save workspace or Recent files expect one. The menus (File, Edit, View,
Data, Help) are a list of command ids (`src/lib/menus.ts`): each item runs
the same command as the palette and the keyboard, shows its title and
shortcut, and is disabled while the command isn't available (Export with
no file open), so the menus keep their shape. File has New workspace
(Ctrl+N: closes the tabs and forgets the workspace file; a viewer has no
"new file"), the open commands, Open recent (with Clear recent files),
Open / Save / Save as workspace, Export, Settings, Close tab and Exit.

On Windows and Linux the menus are drawn in the window, at the start of
the tab row (no extra row of chrome), with Radix's menubar: Alt alone or
F10 moves the focus to it, arrows and Enter work as in native menus. A
native menu there would register its shortcuts with the window and take
keys like Ctrl+F or Ctrl+E from the web view, whose handlers depend on
focus and timing (D-grid focus fixes). On macOS the menu bar is native
and built by the backend from the same list (`set_native_menu`), plus
macOS's own items: the app menu (About, Settings… ⌘,, Hide, Quit), text
editing in Edit, and Window. Native shortcuts there are only given to
app-wide actions (⌘N, ⌘O, ⇧⌘O, ⌘S, ⇧⌘S, ⌘W); the rest stay with the page
and show in the palette. A click sends the command id back as a `menu`
event. The menus are resolved in their own component, which alone
re-renders when commands change (commands register while rendering).

## D48 — Settings screen: saved to settings.json, applied at once where possible

Settings (Ctrl+, / File › Settings… / ⌘, on macOS) edits a draft and Save
applies everything; Cancel drops it. Appearance (theme, density, column
histograms) and export defaults (format, CSV delimiter, header) are UI
preferences kept by the webview, as before. Memory limit, worker threads,
the quiet-import size, the cache (on/off, size, location) and the
temporary folder are the backend's `settings.json`; the backend checks
them (memory ≥ 256 MB and ≤ the computer's, threads ≥ 1, cache ≥ 1 GB) and
says what's wrong in words, and applies memory and threads (DuckDB `SET`)
and the cache's on/off and size (a smaller size cleans up at once) without
a restart. A new cache or temporary folder applies after a restart, which
the notice says. Empty means automatic, with the automatic value shown
(half of the memory, every core, the default folders).

File associations are the installers' job: the bundle registers DataLiq
as a viewer for CSV/TSV, JSON/NDJSON, Parquet, Excel, SQLite and DuckDB
files and as the editor of `.dataliq` workspaces (`.gz` is left alone).
Making it the default app is the user's choice in the OS (Windows and
macOS don't let apps take it), so Settings says how. On macOS files opened
from the Finder arrive as an `Opened` event, which is handled like the
command line (held until the UI is ready).

## D49 — Most common values of near-unique columns: found by an estimate, counted exactly

Listing a column's most common values meant grouping by every value: on a
column where nearly every value differs (39.5M timestamps in 50M rows) that
is one group per row, 3–4 s on four cores, over the 3 s budget for column
stats. Above 1M distinct values (`APPROX_TOP_DISTINCT`, from the estimate
the statistics already compute), the candidates now come from DuckDB's
`approx_top_k` sketch and one more scan counts them exactly (about 0.8 s).
NULL, which the sketch skips, is added from the null count.

The sketch always finds values frequent enough to matter (a sentinel date in
5 % of the rows, say), which is what the list is for on such a column; it
can miss or swap values about as common as the last one listed (usually
values seen once or twice). So the counts shown are exact, and the panel
says the list was found by an estimate. Skipping the list on near-unique
columns was rejected: it would hide exactly those sentinels. Below 1M
distinct values exact counting stays: it is as fast or faster there.

## D50 — Onboarding: tips on the start screen, a sample made on demand

The first run shows three short tips on the start screen, under the drop
zone (opening big files; sorting, filtering and profiles; the palette and
SQL), one at a time with Back / Next. Closing them is remembered; Help ›
Show getting-started tips opens the same three in a dialog at any time, so
they don't depend on the start screen being visible. No tour that points at
the UI: it would need a file open and break whenever the layout changes.

"Try a sample dataset" (start screen and Help menu) opens 50,000 made-up
orders as a CSV: dates, text, decimals, booleans and a few empty customers,
so filters, charts, profiles and the quality check all have something to
show. The file is generated by DuckDB from the row number (`hash`, so the
same every time) into the app's data folder the first time it's asked for,
then reused: nothing large ships in the installers, and it opens through
the normal path (preview, quiet import) like any file the user drops.

## D51 — Updates: Tauri's updater, turned on by the release build only

DataLiq updates itself with Tauri's updater plugin: it reads a `latest.json`
manifest from the latest GitHub release, downloads the bundle for this OS
and checks its minisign signature against the public key built into the app
before installing it (Windows: the installer in passive mode; macOS: the
.app; Linux: the AppImage, .deb or .rpm it was installed from), then
restarts. `requireSignedVersion` is on: the signature must also name the
version the manifest announces, so an older, genuinely signed build can't
be served as an update (there are no older signed releases to re-sign).

The signing key belongs to whoever publishes releases, so nothing about it
is in the repository. The release workflow writes a config overlay
(`scripts/updater-config.mjs`) with the public key and manifest URL from
repository settings, and the bundler signs with the private key from a
secret. Every other build (local, CI, `check.sh`) has no updater at all:
the plugin is registered only when the config has its section (it fails to
start without a key), and Help › Check for updates says this build can't
update itself. docs/RELEASING.md says how to make and store the keys.

The app looks for an update at startup at most once a day (Settings ›
Updates, on by default; the request carries only the version), and never
installs on its own: the dialog shows the version, date and notes, and
installs on "Install and restart". Help › Check for updates asks at any
time. Our own commands wrap the plugin (rather than its JS API), so the UI
gets progress events and errors in words and the e2e mock can stand in for
it.

## D52 — Accessibility: WCAG 2.2 AA, checked by tests

The target is WCAG 2.2 AA, and each part is a test rather than a one-off
review:

- **Contrast** (`src/styles/contrast.test.ts`): every text colour token is
  at least 4.5:1 on every background it is drawn on, including the accent
  tint of selected rows, in both themes; the focus ring is at least 3:1.
  This darkened the light theme's subtle grey, null and status colours and
  lightened the dark theme's subtle grey (the old ones were 2.2–3.9:1).
- **Automated rules** (`e2e/a11y.spec.ts`, axe-core): no WCAG A/AA violation
  on the start screen, an open file, the palette, the filter editor, the
  shortcuts list, the SQL panel and Settings, in both themes.
- **Keyboard** (`e2e/keyboard.spec.ts`): a walkthrough with no mouse — the
  tips, opening files, sorting and filtering (the palette has a command per
  column), search, tabs, the SQL editor, the menu bar and Settings — with
  the focus checked at each step.

Fixes it led to: the tab bar follows the ARIA tabs pattern (one tab in the
Tab order, arrows/Home/End move, Delete closes; the close buttons are for
the mouse and no longer sit inside the tablist); targets are at least 24 px
(tab close, table rename, sidebar column rows); the SQL editor no longer
traps the keyboard (Escape then Tab leaves it, or Ctrl+M) and shows a focus
ring; the grid shows a ring while its canvas has the focus; the menu bar
and chart selects show the focus ring; the tips' Next button keeps the
focus when it becomes "Got it".

The grid itself is a canvas (Glide): it is navigated with the arrow keys and
exposes its visible cells as an accessible table to screen readers; data
beyond the visible cells is reached by scrolling, Go to row and SQL.

## D53 — The name is DataLiq, and the icon is a database with a forward chevron

The app is called **DataLiq** (data + liquid: data that flows), written with two
capitals. The name replaces the working title everywhere: the window, menus and
dialogs, installers and their file names, the bundle identifier
(`app.dataliq.desktop`, so its folders are new), the command (`dataliq file.csv`),
the workspace files (`.dataliq`, format `dataliq-workspace`), recipe files, the
crate (`dataliq` / `dataliq_lib`), internal SQL names (`dl_` prefix), local
storage keys and the release variables (`DATALIQ_UPDATER_PUBKEY`). No build has
been published, so nothing reads the old names.

The icon (`assets/icon.svg`, rendered into every size by `tauri icon`) follows
the current desktop style: bold, flat shapes on a dark graphite tile sized to
Apple's icon grid. A database stack of three discs in a cyan-to-violet
gradient says data; an amber chevron pointing forward beside it says fast.
It stays legible at 32 px and on light and dark backgrounds, and also appears
in Help › About. It was chosen from three concepts (a "D" with a lightning
bolt, a table struck by a bolt, this one), after two earlier drafts (a drop
made of data rows, an arrow made of bars) were set aside at review.

## D54 — The grid, SQL editor and charts load on first use

By 1.0 the UI was one 2.2 MB JavaScript bundle (Glide, CodeMirror, ECharts,
Arrow), and parsing it at startup pushed "UI ready" to 1.05–1.43 s against
the 1 s budget. `FileView` (grid), `SqlPanel` (CodeMirror) and `ChartPanel`
(ECharts) are now `React.lazy` chunks behind `Suspense` with no fallback (the
area stays empty for the few milliseconds the chunk takes from disk). The
start screen loads a 681 kB bundle and is ready in 0.89–0.93 s. No
prefetching: the chunks come from the app's own files, not the network.

Anything that reaches into a lazily mounted component must wait for it:
the SQL store's `focusEditor` (Ctrl+J) and `load` call the editor once it
has registered itself, not on the next tick.


## D55 — Selection statistics: added up in the UI when small, by DuckDB when big

The status bar shows count, sum, average, min and max of the grid's selection,
like a spreadsheet. Up to 2,000 rows (`LOCAL_MAX_ROWS`) are added up in the UI
from the paged rows (`readRows`, at most four pages), so dragging over cells
gives numbers at once with no request. Bigger selections (whole columns, Ctrl+A,
many rows) go to `selection_stats`: one aggregate query over the same view the
export uses (dataset, filters, search and sort) and, for row ranges, the same
`row_number() OVER ()` positions as "Export selection" (D36). A selection of
every row sends no ranges and drops the sort, so it is a plain scan. Requests
share a group per tab, so a newer selection cancels the older one, and they
wait 150 ms for a drag to settle.

Combining columns follows spreadsheets: Count is cells with a value (not NULL,
not ""), Sum and Average cover number columns only, and Min/Max are numeric
unless the selection is one date or text column, when they are its range.
Distinct is off by default (it is the slow statistic, an estimate over 10M
rows as in D30) and shown for one column only; the per-column summary in the
cell menu always counts it.

## D56 — Data tools are SQL over the tabs' tables, opened as result tabs

Group by / pivot, value counts, samples, append, join and the column summary
build one DuckDB query over the tab's SQL panel table (the view's filters,
search and sort applied through "view as SQL" when asked) and run it with
`sql_result`, so the result is a pageable dataset like any SQL result and
opens as a tab that can itself be filtered, charted, exported or used by
another tool. The SQL builders are pure functions in `src/lib/tools.ts`,
unit-tested and run against the bundled DuckDB in `tests/it/sql_results.rs`.
Tool queries use their own request group ("tools"), so they never cancel
the SQL panel's query.

## D57 — Split exports write a folder named after the chosen file

Exports split by a column use DuckDB's `PARTITION_BY` and keep the Hive
layout (`region=EU/data_0.parquet`, NULL as `__HIVE_DEFAULT_PARTITION__`)
so the folder reads back as one table. Splits by rows partition on
`row_number() // n` and by size use `FILE_SIZE_BYTES`; both are then renamed
to `name_0001.ext`, … in row order (DuckDB checks the size once per batch of
rows, so small exports stay one file). The folder is written as
`name.partial` and renamed when complete, and an existing folder is never
replaced. Excel keeps splitting into sheets.

## D58 — Live databases are attached read-only through temporary secrets

MySQL / MariaDB and PostgreSQL use DuckDB's mysql and postgres extensions,
installed on first use like httpfs. The login goes into a temporary secret
(values as escaped literals) and `ATTACH '' AS name (TYPE …, SECRET …,
READ_ONLY)` uses it, so credentials never appear in a connection string.
Saved connections keep everything but the password in
`db-connections.json`; the password is in the system keychain. The table
list leaves out the servers' catalogs (information_schema, mysql, sys,
pg_catalog). `tests/it/live_db.rs` runs against real servers when
`DATALIQ_TEST_POSTGRES` / `DATALIQ_TEST_MYSQL` are set (ignored otherwise);
both passed against PostgreSQL 16 and MariaDB.

## D59 — The SQL panel shows elapsed time, not a percentage

A percentage needs `duckdb_query_progress` on the connection that runs the
statement, and the SQL panel's session is a `duckdb` crate connection that
doesn't expose its handle (temp tables and settings live on it, so moving
it to the raw C API would be a large change). The panel counts the seconds
and shows an indeterminate bar instead; imports, exports and conversions,
which run on raw connections, keep their percentages. Explain runs
`EXPLAIN` / `EXPLAIN ANALYZE` on the session and shows the plan as text.

## D60 — The MCP server is the app's own binary, sandboxed and read-only

`dataliq mcp` serves the Model Context Protocol on stdio from the installed
program, so there is nothing else to install and clients are configured
with one path (Settings › AI assistants shows it). It is off by default and
re-reads the settings on every call. It runs its own DuckDB with
`allowed_directories` set to the shared folders, `enable_external_access =
false`, extension autoloading off and `lock_configuration = true`; paths
are resolved before the folder check, so `..` can't escape. Queries must be
one SELECT according to DuckDB's own parser (`json_serialize_sql`).
Exports are a separate tool, shown only when allowed, writing new files
inside the shared folders. Each call is appended to `mcp-log.jsonl`. The
protocol is small (initialize, ping, tools/list, tools/call) and handled
directly with serde_json rather than through an SDK.

## D61 — Conditional formatting is part of the column layout

Rules and colour scales are display choices like widths and names, so they
live in `ColumnLayout.formats`: saved in workspaces, dropped with their
column, and drawn by the grid from the raw values. Colours are theme tokens
(`--rule-*`, as "r g b") at 28% for rules and up to 45% for scales; the
contrast tests check cell text on every one in both themes, and a filled
NULL cell draws its marker in the text colour.

## D62 — `dataliq run` reports from the command line

The same binary takes `run [recipe] --in FILE --out FILE`, handled in
`main` before Tauri starts so no window or display is needed. The file is
read in place (`import::open_query`), the recipe applied as in the app and
the result written by the app's export. It never replaces an existing file
without `--overwrite` and exits 0 / 1 / 2. Release builds on Windows have
no console, so it attaches to the parent's.

## D63 — The JSON graph view: one record or the structure, laid out by DataLiq

JSON-like files (JSON, NDJSON) get a Graph view next to Grid and Chart.
It never loads the whole file into the UI: the record graph reads one row
of the view from the grid's pages, and the structure graph comes from
`json_shape`, the view's Arrow schema plus one aggregate query (presence
counts and array lengths for keys outside arrays, capped at 600
statistics).

Cards are HTML elements (titles, values and toggles are buttons, so the
keyboard reaches them and text can be selected) on a canvas moved with a
CSS transform; edges are SVG. The layout is computed in
`src/lib/jsonGraph.ts` rather than by a chart library: ECharts' tree gives
every node the same space, and multi-line cards overlapped. Cards are
sized from their text in the monospace data font (character width
measured once), subtrees get bands as wide as their cards, and parents
are centred on their children; a test checks that no two cards overlap.
The same layout writes the SVG and PNG exports.

Big records stay quick: arrays show 50 items at a time with a "more"
card, a record shows at most 1,500 cards (laid out in about 20 ms), and
branches deeper than two levels start collapsed.

## D64 — Nested JSON: filters on keys, unnesting as a step, counts on demand

Flattening JSON is the step before most analysis, so the graph turns a
selection into the app's existing tools rather than new ones:

- A filter can carry a `path` of keys inside a struct column; the view
  SQL reads it with `struct_extract` (its type isn't known, so text tests
  cast it and comparisons let DuckDB convert the value). Path filters are
  removed, not edited, since the filter editor works on columns.
- "Add as a column" is a Calculate step with a `struct_extract` chain;
  "Unnest into rows" is a new Unnest step. Unnesting keeps records whose
  array is empty or missing (`unnest(CASE WHEN len(x) > 0 THEN x ELSE
  [NULL] END)`), like a left join, so no record silently disappears.
- Counting keys among array items needs a pass per array of objects, so
  it is a toggle in the structure view (at most 50 arrays), not the
  default.

Nested values are converted by following the column's Arrow type
(`arrowJson`), so dates, decimals and bytes inside structs read like the
grid's; the graph is offered for any file with nested columns.

## D65 — Sniff once per file version; a reopen reads nothing from the file

Opening a file asks for three things side by side: its info (format, CSV
dialect, columns), its first rows, and the import. Each built its own
`Source` and sniffed the file, and DuckDB sniffed again inside each read;
for a `.csv.gz` that is the sample decompressed four or five times
(0.7 s of a 3.7 s open of 100 MB).

- What `sniff_csv`, `DESCRIBE` and inspecting find is kept for the session,
  keyed by the files' stamp (path, size, time of last change), the options
  and whatever else changes the reader (`sources/memo.rs`). Callers that
  arrive together wait for the first one instead of sniffing in parallel.
  Errors aren't kept. Nothing is kept for URLs.
- Passing the sniffed types to `read_csv` (`columns = {…}`,
  `auto_detect = false`) was measured too: 3–6 % of the import, and it
  would change the SQL users copy. Not done.
- A cache entry now stores what opening the file showed (its `SourceInfo`),
  so `open_file` looks in the cache first: one `stat`, the entry's JSON,
  `ATTACH`. The first rows come from the cached table. Entries made by
  older versions have no info and open as before.
- Size and time of last change can stay the same across an edit (a copy
  that keeps the original's time, tools that restore it). The entry keeps
  a digest of the file's size and first and last 64 KiB, compared on a
  background thread after a reopen; a difference drops the entry and
  tells the app (`source-changed`). Hashing the whole file would cost as
  much as importing it.
- The CSV delimiter can be worked out while opening (one bad row makes
  the sniffer see one column), so the entry's options differ from the ones
  asked; an alias file maps one to the other.
- The UI starts the import as soon as the info is back, alongside the
  first rows.

## D66 — The grid reads ahead where the user is going

Pages were loaded one on each side of the view. Now the source keeps a
queue: the visible pages first, then up to four ahead in the scroll
direction (more the faster the scroll), one behind; a jump (scrollbar
drag, Go to row) is not a direction. At most four requests are in flight;
a request still waiting when the view moves on is dropped before it is
sent, so a drag through 50M rows asks for the pages where it stops, not
every page it passed. Copy (`load`) bypasses the queue. Requests already
sent are not cancelled: a page answers in milliseconds, so the cost is
the wait, not the work.

Very wide files: the sidebar's column list renders only the rows in view
past 150 columns (fixed 24 px rows, `aria-setsize`/`aria-posinset` keep
the position for screen readers). Header histograms are one query per
column set, so they are asked for the columns the grid reports in view
(the first 30 before it reports); a newer request carries the columns
still pending, since it cancels the older one.

## D67 — Long tool queries are jobs; memory trouble is its own error

Every tool query (pivot, join, append, sample, summary, value counts, the
JSON structure) registers as a job with what it does and its request id;
the status bar shows the newest one with a timer and Stop, which cancels
the request (`cancel_query`). A tool dialog stops the queries started
since its Run. The engine already cancelled a tool's older query in the
same group; Stop makes it a choice.

Out-of-memory and a full temporary folder are error kinds of their own
(`out-of-memory`, `spill-full`) with the fix in the message. DuckDB adds
tips naming the temporary folder to every out-of-memory error, so only
the first line of its message decides which one it is. While a query
spills (`spilled_bytes` > 0), the memory reading in the status bar turns
into a warning that says it will still finish, only slower, and how to
make it faster.

The CI bench gained the tools' flows and `bench/budgets.json`: hard
ceilings (about three times the slowest runner) that fail on any OS,
next to the 30 % regression check against each OS's baseline. The Bench
workflow runs when the engine's code changes. First-open flows forget
the session memo before each run, so they still measure a first open.

## D68 — The session is a workspace saved as you go; crashes are told by a marker

The session is the workspace format (`session.dataliq` in the app's data
folder), written atomically a second after the tabs, SQL panel or side
panels change, so restoring it is the code path workspaces already test.
It is restored at every start (not only after a crash): closing the app
is not a reason to lose its tabs. Settings can turn that off. Files named
on the command line open after it.

A `running` file exists while the app runs and is removed on a normal
exit; finding it at start means the last run crashed or was killed. Then
the UI says the work was kept and offers the diagnostics. Panics (with a
backtrace) and errors the UI didn't handle (only real `Error`s, not
backend answers) go to `crash.log` next to the app log, cut to its newer
half past 512 KB. Diagnostics are text for the clipboard (versions,
system, settings, cache, the last crashes, the end of the log); nothing
is ever sent.

## D69 — Files changed on disk: the version shown travels with the tab

`SourceInfo` carries the version of the files it describes (size, time of
last change, a digest per file for folders), taken when they were read
or, after an instant reopen, the version imported. The UI asks for the
current versions every 4 s while visible and on focus (`source_stamps`,
one `stat` per file); the background fingerprint check of D65 reports
edits that kept both. A change offers Reload, which keeps the filters,
sort and columns (`reload`), or Keep as is, which stops the notice for
that version. Polling was chosen over file-system watchers: those differ
per OS, miss network drives, and a tab may name a pattern of files.

## D70 — Disk checks refuse only what clearly won't fit

Exports, conversions and sorts over 1M rows estimate what they will
write: the average width as text of the dataset's first 2,000 rows (not
the view's, which could mean sorting it), times the rows, times the
format's ratio to text. The ratios are on the low side (Parquet and
CSV.gz 8–15 % of the text, XLSX 50 %), so an estimate is at most what is
written (tested at 0.5–1×): a refusal of an export that would have fitted
costs the user more than a disk that fills (writes go to `.partial` files
and are removed). A sort is checked against the temporary folder, net of
half the memory limit. A full drive met while writing is reported for
the place written, not as DuckDB's full temporary folder.

## D71 — Cache health without a scan

An entry is checked when attached: its row count (from the database's
metadata, no scan) must match the entry's record. An unreadable or wrong
entry is detached, deleted and the file imported again, so a damaged
cache never shows as an error. At start the cache folder is swept of
unfinished imports, a database without its record or the other way
round, WAL files from a crash and aliases to nothing — only files named
after a cache key, since the folder can be one the user chose.

## D72 — Undo for the view is per tab, beside the recipe's

Each tab keeps up to 100 snapshots of its view (filters, sort, search,
columns) and column layout, taken before each change. A drag that only
changes widths is one step; quick filter changes are not merged (each is
something the user did). Undo restores both parts and applies the view
again. The recipe keeps its own history (its steps change the columns);
Ctrl+Z goes to it while the recipe panel is open. Ctrl+Z is left to text
fields when one has the focus.

## D73 — The icon: a D of table cells, drawn per platform and per size

The first icon (described with the rename, above) put a database stack and a
chevron on Apple's grid and let `tauri icon` scale that one picture into
everything. Two things were wrong with it on a desktop: four colours and
two shapes are a lot at 32 px, and the same padded picture was used on
Windows and Linux, where icons fill their box, so it looked small in a
taskbar.

The new one is one shape, as the icons of the tools it sits beside are
(VS Code's ribbon, Xcode's hammer): the letter D cut into a table's cells,
a header column of three and a bowl of three rows, in the brand's
cyan-to-indigo gradient, the top-left cell amber like a selected cell. The
amber cell is also what tells it from the many blue developer icons at a
glance. The glyph takes about 60 % of the tile.

`scripts/icons.mjs` (`pnpm icons`) draws it three ways and writes every
file, each size rasterised from the vectors at that size:

- `assets/icon.svg`, macOS: the 824 px tile in a 1024 px canvas with its
  shadow (Apple's grid), packed into `icon.icns` by the Tauri CLI.
- `assets/icon-full.svg`, Windows and Linux: the tile fills the canvas.
  The PNGs (32 to 512 px, the hicolor sizes and the window icon), the
  Windows tiles and the larger layers of `icon.ico`; also Help › About.
- `assets/icon-small.svg`, 16 to 24 px: wider gaps, no edge highlight, so
  the cells stay apart. The small layers of `icon.ico`.

`icon.ico` holds 16, 20, 24, 32, 40, 48, 64, 96, 128 and 256 px (what
Explorer, the taskbar and the title bar ask for at 100–200 % scaling), as
32-bit bitmaps with PNG at 256 px only, the one size the format
compresses. A test checks the committed SVGs are what the script draws.

## D74 — The three lists of commands are kept the same by a test

Tauri refuses a command that the app manifest (`build.rs`) and the main
window's capability (`capabilities/default.json`) don't name, even when it
is in the invoke handler. Sixteen commands added from 1.1 to 1.6 were in
the handler only, so the installed app refused them (the JSON structure,
big selections' statistics, Convert files, live databases, the memory
reading, the session, diagnostics, file-change checks) while every test
passed: the UI tests mock the backend, and the Rust tests call the engine
below the commands. Most failed quietly, as those features treat an error
as "not available".

`commands_are_permitted` (in `src/lib.rs`) reads the three lists from
their sources and fails when they differ, so a new command can't be
forgotten in one of them. The mistake was found by driving the real app
(WebKitGTK's WebDriver under Xvfb) to take screenshots; a smoke test of
the real app on CI is the remaining gap (30.3 in the improvement list).

The same run showed the grid empty in development builds: React's
StrictMode mounts, unmounts and mounts again, which disposed the grid's
row source for good. The source can be opened again.

## D75 — The website: static files, real screenshots, releases looked up in the browser

The product site lives in `website/` and is published to GitHub Pages by a
workflow that uploads the folder as it is. It is plain HTML, CSS and
JavaScript modules: a page of this size needs no framework, and with no
build step the folder can be opened and edited by anyone.

- **Screenshots are the real app.** They were taken by driving the app
  itself (not the UI over a mocked backend) through WebKitGTK's WebDriver
  under Xvfb at 2× scale, with a 1 GB CSV of 9.2 million rows and a
  2-million-record NDJSON file. Numbers quoted on the page (rows, timings)
  are the ones visible in those screenshots, and the benchmark figures are
  the README's. Driving the real app is also what found the commands
  missing from the permission lists (D74).
- **Desktop only in what it shows.** The app is presented in desktop
  window frames; there are no phone or tablet mock-ups. The page layout
  still adapts to every screen width, and on a phone the download button
  says the app is for desktop instead of offering an installer.
- **Nothing about a release is written in the page.** The latest release
  comes from the GitHub Releases API in the visitor's browser: its version,
  date, files and notes. Files are matched to systems by name (the names in
  `docs/RELEASING.md`), only links to GitHub are offered, and the notes
  (asked for as HTML rendered by GitHub, since a release body can be
  Markdown or pasted HTML) are rebuilt from an allow-list of tags. A
  release without a build for a system, no release at all, a rate limit and
  no network each have their own message. A test fails if a version or a
  download link is ever typed into the page.
- **Privacy matches the app's.** Fonts and images are served from the
  site; the one outside request is the GitHub API call.
- **It works without scripts and without motion**: content and a download
  link are in the HTML, animations start hidden only when scripts run, and
  `prefers-reduced-motion` turns them off.

## D76 — The web view's browser habits are switched off in one place

DataLiq's window is a web view, and WebView2 (Windows) keeps its browser
shortcuts in release builds: F5 and Ctrl+R reload the page (the window empties
until the session comes back), Ctrl+P prints the screen, Alt+←/→ and the
mouse's side buttons go back and forward, Ctrl+F and F3 open a find bar over
the app, F7 offers caret browsing, and images and links can be dragged out like
pictures from a website. The developer tools (F12) are already off in release
builds, and zoom keys are off by Tauri's default.

Tauri has no setting for WebView2's browser keys, so `useNativeGuards` handles
them in the page: one listener on the window, in the bubbling phase, stops the
browser's default for those keys after the app's own handlers have run. So
Ctrl+F still focuses the app's search and Ctrl+G still opens Go to row; only the
browser's reaction is gone. Plain typing, editing keys and AltGr (Ctrl+Alt on
Windows) are left alone, and on macOS Option+←/→ keeps moving by word. The
same hook keeps the existing rule for the context menu, and blocks dragging
except inside text boxes. A file dragged onto the window from the system is not
a page drag and still opens. The decision is a pure function (`isBrowserKey`)
with its own tests.

## D77 — Settings is a tab, actions are dialogs, small choices stay popovers

Up to 1.6 every window in the app was the same lightweight popover, pinned to
the top of the window: Settings, Export, Convert, the data tools, Help. They
closed on any click outside (losing what was typed), left the app behind
active, and Settings had grown into one long scrolling list.

- **Settings is a tab**, as in code editors, not a second native window: a
  second web view would cost another 50–100 MB of memory, its own permissions
  and keeping two windows' state in step, for little gain. The tab sits after
  the files' tabs (Ctrl+Tab reaches it, Ctrl+W closes it). The file behind
  stays mounted so its grid keeps its place, but its shortcuts and commands
  step back while Settings is in front, so Ctrl+Z or Ctrl+F can't act on a
  hidden file. Settings apply as they change, like VS Code's: lists and
  checkboxes at once; typed values on Enter or on leaving the box, since
  saving every keystroke would send half-typed values (a memory limit of
  "1") to the backend's checks. A refused value is explained under its
  setting and the typed text stays to be corrected. The search hides
  settings that don't match, and a section with none left hides itself
  (CSS `:has()`), so the list of sections follows.
- **Actions are dialogs** (`Modal`, on `@radix-ui/react-dialog`): centred,
  over a dimmed window, with a title bar and a close button. An outside
  click never closes one; Cancel, the close button and Esc do, and the
  keyboard stays inside. A conversion or an update install in progress
  can't be dismissed. Version 1.2.0 of the dialog package is used because it
  shares its internals (dismissable layers, focus scopes, portals) with the
  installed popover package; mixed versions would treat a popover opened
  inside a dialog as an outside click.
- **Small choices stay popovers**, next to what they belong to: a column's
  menu, the filter editor, Go to row, the cell menu, the command palette,
  the import settings of a file.

The Home page gained quick actions (open a file or a folder, connect to a
database, open a URL), its recent files became plain lines with the time
they were opened (the last five, then Show more), and the sidebar's Files and
Columns sections fold away.

## D78 — Columns are dragged with pointer events; panel widths last for the session

- **Dragging a column into the SQL editor uses pointer events, not the
  browser's drag and drop.** On Windows, Tauri's handling of files dropped
  on the window (which opens them) turns off HTML drag and drop inside the
  page; turning it off instead would lose file drops. A press on a column
  in the sidebar becomes a drag after 5 px; a label follows the pointer,
  and over the editor a marker (a CodeMirror decoration) shows the text
  position under the pointer (`posAtCoords`). Releasing there inserts the
  name; Escape cancels. The v1.6.2 rule that nothing is dragged out of the
  window stays as it is. Ctrl+click (Cmd+click) and Ctrl+Enter on the
  column's checkbox insert at the cursor, opening the SQL panel if needed,
  so the keyboard has the same reach.
- **Names go in as SQL**: bare when DuckDB reads them as written
  (lower-case letters, digits and `_`, not a reserved word), else quoted.
  A space is added only where the name would run into a neighbouring word.
- **Panel widths are kept for the session, not saved**, as asked: a new
  window starts at 240 px (sidebar) and 288 px (column profile). Each panel
  has a minimum (180 / 220 px), and the grid keeps at least 360 px; the
  limit is also applied in CSS (`min()` / `calc()`), so shrinking the
  window never pushes the grid out of sight. The edge is a `separator`
  with its value, reachable by Tab and moved by the arrow keys.

## D79 — DataLiq is the default program only for its own file types

Tauri's Windows installer (NSIS) makes the app the default program for every
type in `fileAssociations`, so installing DataLiq took CSV, Excel, JSON and
SQLite files (and their icons) away from Excel and the like. A viewer that
reads those formats shouldn't claim them; the formats nobody else opens
(.parquet, .duckdb, .dataliq) are a different matter.

- **Windows**: an installer hook (`src-tauri/windows/hooks.nsh`, Tauri's
  `installerHooks`) runs after Tauri's own registration. For the common
  types it puts back the default Tauri saved, or removes this user's default
  when the saved one is DataLiq's own class (written by an earlier DataLiq
  install) or empty, so the system-wide default (Office registers it for all
  users) applies again; it keeps the saved value in step for Tauri's
  uninstaller, and lists DataLiq under the type's `OpenWithProgids`. The
  uninstall hook removes that entry and the empty value Tauri's uninstaller
  writes back (an empty default would hide the system-wide one). Explorer is
  told to refresh its icons. A checkbox page in the installer was set aside:
  it means carrying a copy of Tauri's whole installer template (and of the
  MSI's) through every Tauri upgrade, and keeping the answer across silent
  updates.
- **macOS**: the common types have `LSHandlerRank` `Alternate` (listed under
  Open With, never chosen first); DataLiq's own keep the default rank.
- **Linux**: nothing to do: installing a package never changes the user's
  defaults, and file icons come from the file type, not the app.
- **The MSI** (for managed installs) still registers the types as Tauri's
  WiX template does; changing it needs a template of our own, left for when
  it's asked for.

The hook was checked by compiling it with NSIS and running it under Wine
against the registry states an install leaves (first install, reinstall, no
previous default, uninstall). `scripts/installer.test.mjs` keeps its list of
types the same as the config's.

## D80 — The website as a sheet

The second design of the website (D75 set out its rules, which still hold)
takes its idea from the product: the page is a spreadsheet. Each section
starts with its cell reference (`A3 Features`), and wide screens get a row
header of the sections once the hero has scrolled away; the hero sits on a
cell grid with column letters and row numbers, and a highlighted cell (with
Excel's fill handle) follows the pointer; "in seconds." is a selected range
and the icon sits in a copied cell with marching ants; the speed figures are
cells with references and a formula bar; the features beyond the three main
ones are a table. The ideas come from spreadsheets, not from other product
sites: the header is a floating rounded bar with a progress line, buttons and
labels are sentence case, and nothing is set in wide or spaced-out capitals.

- **Few screenshots, shown large.** Four real captures of version 1.8 (the
  grid with a profile, SQL with a column being dragged in, the JSON
  structure, a chart), each at the page's full width so the app reads at
  close to its real size, and each in light and dark to match the page's
  theme. The rest of the features are words in a table, not pictures.
- **Colour.** The app's brand indigo, the same `--accent` as
  `src/styles/tokens.css`: `#4f46e5` light and `#818cf8` dark, with the
  app's hover shades. The screenshots are full of it (selections, the
  profile histogram, the Run button), so the page and the product read as
  one brand. Every text and button pairing passes WCAG AA.
- **Type.** Geist for headings and text, tightly spaced at large sizes;
  JetBrains Mono (the app's data font) only for data: cell references, file
  names, sizes, code. Both are variable fonts (one file each, about 30 KB
  and 40 KB) served from the site.
- **Motion.** Scrolling is the site's own, under 200 lines with no
  library: the wheel eases toward where it points and in-page links glide,
  but the browser keeps doing the scrolling, so the scroll bar, keyboard,
  touch, find-in-page and areas that scroll on their own work as usual,
  and the visitor's own scrolling always wins over an easing in progress.
  The effects are spreadsheet gestures rather than the usual fade-and-rise:
  a selection box with its fill handle drags across each heading and the
  text fills in behind it; rows fill in one after another and their row
  number lights up; screenshots un-crop in step with the scroll (and back);
  the speed cells are selected one by one; the hero eases away; the
  header's name box shows the section's cell reference. "Reduce motion"
  turns all of it off, and nothing depends on it to be read.
- **Theme.** The page follows the system until the visitor picks light or
  dark with the button in the bar; the choice is kept in the browser and
  applied before the first paint.
- **Downloads.** The file for the visitor's computer first, in a panel
  with one large button; then one column per system (Windows, macOS,
  Linux), each with its recommended file and a button, then its other
  files with what they are for, their file names and sizes. The visitor's
  column is marked "This computer" and its button is the strong one (all
  are strong when the visitor isn't on a desktop). Everything is on screen
  at once, with no tabs to find. It all still comes from the GitHub
  Releases API, as in D75.

## D81 — DataLiq draws its own title bar on Windows

On Windows the system's title bar was a row of its own (the app's name and
the window buttons), with DataLiq's row of menus, tabs, search and panel
buttons below it: two rows of chrome before any data. DataLiq now draws the
title bar itself, as VS Code does: one row with the app's icon, the menus,
the search in the middle of the window, the panel buttons and the window's
minimise, maximise and close buttons. The file tabs move to a row of their
own above the file, beside the sidebar, as VS Code's editor tabs do: flat
tabs, the one in front taking the file's background and a line in the
accent colour, many tabs scrolling sideways instead of widening the window.

- **How.** `tauri.windows.conf.json` starts the window without the system's
  bar (`decorations: false`); it repeats the main window's settings, which a
  test keeps the same. The empty parts of the row are Tauri drag regions:
  pressing them moves the window and a double click maximises it, and the
  system still snaps the window to screen edges and resizes it from its
  edges. The window buttons are drawn like the system's (grey on hover, red
  for close) and call Tauri's window functions; they are not in the Tab
  order, as the system's aren't. The window's name follows the tab in front
  ("orders.csv — DataLiq"), so the taskbar and Alt+Tab say which file is
  open now that the name isn't written at the top.
- **A way back.** Settings › Appearance › Title bar: "The system's" turns
  the system's bar back on at once. (The tabs went back in DataLiq's row
  with it until D91.) Linux keeps the system's bar unless that setting asks
  otherwise, because desktops there differ more; macOS keeps its own (its
  menus are in the screen's menu bar already) until its version is tried
  on a Mac.
- **Not yet.** Windows 11's Snap Layouts appear only on the system's own
  maximise button; the drawn one doesn't show them yet (Win+arrow keys and
  dragging to an edge still snap).


## D82 — The window never scrolls; each panel scrolls on its own

The whole page could scroll, so anything a little too big gave the window
its own scroll bars, as on a web page. Two things did it. The status bar's
icon buttons were 28 px tall in a 24 px bar, so the page was 3 px taller
than the window; and a row that didn't fit (the file's toolbar) pushed past
the window's right edge. Code editors don't scroll their window: each panel
scrolls by itself when it has more than fits.

- `html`, `body` and the app's root don't scroll (`overflow: hidden`). What
  doesn't fit must scroll inside its own panel (the grid, the sidebar, the
  Home page, Settings, the profile) or make itself fit.
- **Button sizes.** `cn()` joined class names without knowing that two of
  them could set the same thing: an icon button's default `size-7` and the
  `size-5` a caller passed both applied, and the stylesheet's order chose,
  not the caller. It now goes through `tailwind-merge`, so what a caller
  passes replaces the default; this fixed the status bar and the other icon
  buttons given their own size.
- **Fitting small windows**, checked screen by screen at 720 × 480 (the
  smallest window) up to 1920 × 1000: the title bar's sides never get
  narrower than the menus and window buttons (the search gives way); in
  Settings, labels go above their controls and the section list folds away
  when the page is narrow (searching still finds everything).

## D83 — Toolbars give up their labels, then scroll, rather than spill out

A file's toolbar (Grid/Chart, Clean, Quality, Compare, Open in SQL, Export,
and the Excel, table or import settings) was one row that couldn't shrink:
on a small window, or beside the sidebar, it ran past the window's edge.
Toolbars now fit in two steps, with CSS container queries on the bar itself
(`.toolbar` in `index.css`), so they react to their own width, not the
window's:

- **Icons only.** Below 68 rem, the less used buttons (Compare, Open in
  SQL) show only their icons; below 54 rem, all of them do, and the Excel
  and table pickers drop their words. The name is visually hidden, not
  removed: it stays the button's accessible name, and the tooltip shows it.
  The SQL panel's toolbar does the same below 40 rem (Run keeps its word).
- **Then sideways.** If even the icons don't fit, the bar scrolls sideways
  inside itself, and the mouse wheel scrolls it (`scrollSideways`, also
  used by the tabs). The file's name keeps a little room and shortens with
  an ellipsis.
- A "More" menu for what doesn't fit was the other way: it would need a
  second form of every control (menu items for buttons, and the Excel
  pickers don't fit in a menu), for a case only the narrowest windows
  reach. Scrolling the bar keeps one form of each control.

## D84 — Scroll bars show while you use a panel, as in code editors

On Windows the web view draws the system's classic scroll bars: thick, with
arrow buttons, always there. They are now thin (10 px), rounded and without
arrows, and they show only on the panel you point at or that is scrolling;
the rest of the time their place stays empty but they can still be grabbed.

- CSS `::-webkit-scrollbar` styles, which WebView2 (Windows) and WebKitGTK
  (Linux) both follow. The thumb's colours are tokens (`--scrollbar`,
  `--scrollbar-strong`) for the light and dark themes.
- "While scrolling" is a class (`is-scrolling`) put on whatever scrolls,
  from one listener for scroll events, and taken off 0.9 s after it stops
  (`showScrollbarsWhileScrolling`): wheel, keyboard and dragging all count,
  wherever the pointer is.
- The grid draws on a canvas beside its scroller, so pointing anywhere on
  the grid shows its bars.
- macOS is left alone (`data-platform="mac"`): its own overlay scroll bars
  already behave like this and follow the system setting.
- They don't fade in and out as VS Code's do: those are drawn by VS Code
  itself, and the system's bars, even restyled, can only appear or not.

## D85 — Zoom is DataLiq's own, remembered, and stops before it cramps

Ctrl + and Ctrl − did nothing: Tauri turns the web view's zoom keys off,
and DataLiq had no zoom of its own. It has one now, as code editors do.

- **Keys and menus.** Ctrl+= (or Ctrl++), Ctrl+− and Ctrl+0 (Cmd on macOS),
  from the main keys or the number pad and whatever the keyboard layout
  puts on Shift (`zoomKey`); View › Zoom in, Zoom out, Reset zoom; the same
  three in the command palette and the shortcuts list; native accelerators
  in macOS's menu bar.
- **Levels.** 50 % to 200 % in the steps code editors use (67, 80, 90, 110,
  125, 150, 175 %). The level is a setting (Settings › Appearance › Zoom),
  kept between sessions and applied at start with Tauri's
  `webview.setZoom` (permission `core:webview:allow-set-webview-zoom`).
- **Where it shows.** A short notice says the new level; while it isn't
  100 %, the status bar shows it, and clicking that puts it back.
- **A floor.** Zooming in stops when the window, at the new level, would be
  narrower than 640 or shorter than 400 CSS pixels, where the sidebar, the
  grid and the toolbars get too cramped (the smallest window, 720 × 480,
  goes up to 110 %); the notice says so.
- The web view's own zoom (`zoomHotkeysEnabled`) was the other way: no
  menus, no setting, not remembered, and no floor.

## D86 — The search is the title bar's own box

The title bar's "Search… Ctrl+K" was a button that opened the command
palette: a second box with its own input, lower down in the middle of the
window. You looked at one place and typed in another. Now the title bar's
box is where you type, and the matching actions drop down right under it,
as in code editors and browsers' address bars (`CommandSearch`).

- One combobox (`role="combobox"`, "Search commands") with its listbox in a
  popover anchored to the box: at least 30 rem wide (wider than the box on a
  small window), centred under it and kept inside the window.
- Ctrl+K puts the cursor in it; Shift+Ctrl+C opens it with "Copy " typed; a
  click or typing opens it too. Arrows, Enter and Escape work as before, and
  after an action or Escape the focus goes back to where it was.
- The focus never leaves the box while the list shows: clicking an action
  or the list's scroll bar keeps it there; Tab or a click elsewhere closes
  the list.

## D87 — Edits are cleaning steps, and are only ever saved as a new file

Values can be changed now: typed into cells, pasted, filled down, set for a
whole column ("Set values"), and rows deleted or added. DataLiq still never
writes to a file it opened: edits are steps of the tab's recipe (D39), like
trimming or renaming, and the edited rows are saved with Export, as a new
file. So undo, the Clean panel, recipes, scripts, the session and
workspaces all carry edits as they are, and the opened file and its cached
copy stay as they were.

- **Steps.** `editCells` (values by cell), `setValues` (a value, empty, or
  a SQL formula, on every row or the rows a filter matches; rows the filter
  can't tell keep theirs), `deleteRows` and `addRows` (after the others).
  Typed values are text read with `CAST` into the column's own type, after
  a check that names the first one that doesn't fit ("12,5 €" is not a
  valid DOUBLE value for "amount"); nothing is converted silently. Columns
  holding nested values can't be typed into.
- **Which row.** An edit names its row by position among the step's rows
  (from 0, in their order), or, when the user picks a key column, by the
  key's value: such edits follow their rows into another version of the
  file, and the key is checked for shared and empty values. Rows keep their
  order: each step numbers its input rows and orders by that number again
  (a join can reorder them).
- **Merging.** Values typed one after another go into the recipe's last
  step while it is an edit with the same key, so its positions stay those
  of the rows on screen; a cell edited back to its first value is no edit.
  Positions in a step depend on the steps before it: the edits bar says so
  when there are cleaning steps before the edits, and suggests a key.
- **Exact.** The editor holds the cell's exact text (long integers and
  decimals with every digit, NULL as an empty box), and every value not
  edited, and the order of the rows, come out of the step unchanged
  (tested with 2^53 + 1, the largest BIGINT, leading zeros, a 22-digit
  decimal). Empty text and NULL stay apart: the editor's empty box is NULL,
  and "Set to empty text" writes "".
- **The fix itself** can be saved too: as SQL (UPDATE, DELETE and INSERT
  for edits by key; edits by row number as comments, a table has no row
  numbers) or as a CSV list of changes (change, row, key, column, old,
  new), for review or to apply in a pipeline.
- **Undo.** Ctrl+Z undoes the last kind of change made, an edit or a
  filter (`undoFirst`), so typing a value and pressing Ctrl+Z takes it back
  without the Clean panel open.

## D88 — Finding the row of a view cell; the grid's editing callbacks

The grid shows a view (filtered, sorted) of the tab's rows, read in pages;
pages don't carry row numbers, and adding a hidden column to views would
reach every reader of a view (exports, the SQL table, copy). So the row is
looked up when an edit is made: `row_refs` builds the same view over the
rows numbered (`rowid` for tables, which the view's sort already breaks
ties by; `row_number()` otherwise) and returns, for view rows
`[start, end)`, each row's position, key value and current values as text,
with `LIMIT`/`OFFSET` (a top-N for a sort). The old values in the list of
changes come from there. Edit marks need the visible rows' positions only
when the view isn't the rows' own order or edits use a key; they are looked
up for the rows on screen, 120 ms after scrolling stops. While a change
that moves rows (a deleted row, a cleaning step) is still being applied,
editing waits, since positions on screen would be the old ones; values
typed one after another don't move rows and never wait, and are shown at
once while they are applied.

Glide shapes how the grid takes edits:

- Its accessible cell mirror is rebuilt 200 ms after any of its callbacks
  changes, and the rebuild takes the focus when the grid has it. Callbacks
  that changed with each render (the parent re-renders several times a
  second, for the memory reading) meant the mirror never appeared, and a
  change of editing settings while an editor opened took its focus. The
  grid reads its editing settings through a ref; their changes only redraw
  the cells on screen.
- With an `onKeyDown` or a `validateCell`, Enter in Glide's editor closes
  it without saving (the value it passes on is empty). F2 is caught on the
  grid's container instead, and values are checked when the edit arrives:
  one that doesn't fit is refused with a notice saying why.

## D89 — Files other apps are using are not written over, nor read half-way

`filelock` holds the rules, for exports, recipes, scripts and saved fixes,
and for imports:

- A target that is one of the files open in DataLiq is refused, however its
  path is written (compared by real path, case-insensitively on Windows and
  macOS); the command line refuses writing over its input too.
- A target another app has open is refused, naming the app when its lock
  file says (Microsoft Office's `~$name`, LibreOffice's `.~lock.name#`).
  A target that exists is locked for DataLiq alone while the new file is
  written next to it (`.partial`), and let go just before the swap (Windows
  can't replace a file held open).
- A file being read (imported, or exported from when read in place) is
  locked for reading: other apps can read it, not change it, until DataLiq
  is done; one another app is writing is named instead of read half-way.
- On Windows these hold for every app (sharing modes, `LockFileEx`); on
  macOS and Linux file locks are advisory, so they hold for apps that check
  them, and the office lock files are checked everywhere. The std locks
  need Rust 1.89, now the minimum.

## D90 — Bad lines: listed as written, fixed as added rows

DataLiq named the first line that doesn't fit and offered "Ignore bad
rows", which then dropped them without a word. `bad_lines` reads the whole
file with DuckDB's reject tables (every column read, so a value of the
wrong type is found too) and lists each line: its number, the clearest
reason when it has several (the number of values first, then quoting, then
types), and the line as written. The list opens from the palette, from the
error when a file fails to open, and from the toolbar while bad rows are
ignored; lines can be copied, the list saved, and a line fixed and added as
a row (after the others: DuckDB keeps no line numbers for good rows, so the
row can't go back in its place).

## D91 — One window layout, whoever draws the title bar

D81 kept two layouts: with DataLiq's own title bar, the menus, the centred
search and the tabs on a row below; with the system's, everything in one
row, the tabs beside the menus and a small search at the right. The second
is the default on Linux and macOS, and the setting is kept per web origin,
so the same computer could show one layout in the installed app and the
other in a development build. It looked like a different app, and with a
few files open the tabs crowded the menus and the search.

- The top row (menus, search in the middle, panel buttons) and the tab row
  above the file are now the same everywhere, as in VS Code. The Title bar
  setting only decides the window's frame: with DataLiq's own, the top row
  also has the app's icon and the window buttons and moves the window.
- It costs one row (35 px) with the system's title bar. A second layout to
  save it isn't worth its own look, tests and bugs.
- A browser test measures both settings at four window sizes: nothing in
  the top row overlaps, the search is in the middle, the tabs are under it.
