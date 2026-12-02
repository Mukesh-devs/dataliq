<div align="center">

<img src="assets/icon.svg" width="128" alt="DataLiq icon: the letter D made of a table's cells, one of them highlighted">

# DataLiq

**Open huge data files in seconds. Filter, query and export without loading them into RAM.**

Drag in a 5 GB **CSV**, **Parquet**, **JSON** or **Excel** file and see your data in about a
second. Browse, filter, chart, clean and export millions of rows on **Windows**, **macOS** and
**Linux**. No account. No telemetry. Fully offline.

[![Latest release](https://img.shields.io/github/v/release/Mukesh-devs/dataliq?label=release&color=2563eb)](https://github.com/Mukesh-devs/dataliq/releases/latest)
![Windows 10+](https://img.shields.io/badge/Windows-10%2B-0078D4?logo=windows&logoColor=white)
![macOS 12+](https://img.shields.io/badge/macOS-12%2B-000000?logo=apple&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-x64-FCC624?logo=linux&logoColor=black)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e)](LICENSE)

[**Website**](https://mukesh-devs.github.io/dataliq/) ·
[**⬇ Download**](https://github.com/Mukesh-devs/dataliq/releases/latest) ·
[**Features**](#features) ·
[**Installation**](#installation) ·
[**Changelog**](CHANGELOG.md)

</div>

<br>

![A 1 GB CSV file of 9.2 million rows open in the grid, with the profile of its total column and the sum of the selected cells](docs/screenshots/grid-light.png)

| Filter, sort and search | SQL over every open file |
| --- | --- |
| ![Two filters, a sort and a search narrowing 9.2 million rows to 23,323 in about a second](docs/screenshots/filters-light.png) | ![The SQL panel: a grouped query over 9.2 million rows and its seven result rows, in 79 ms](docs/screenshots/sql-light.png) |

| Charts of millions of rows | A graph view for JSON |
| --- | --- |
| ![A stacked bar chart of the sum of total by month and category, in the dark theme](docs/screenshots/chart-dark.png) | ![A JSON record drawn as connected cards, with a nested value selected](docs/screenshots/json-graph-light.png) |

<p align="center"><sub>Screenshots of the app with a 1 GB CSV of 9.2 million rows and a 2-million-record NDJSON log (generated test files). More on the <a href="https://mukesh-devs.github.io/dataliq/">website</a>.</sub></p>

## Features

###  Open anything

- CSV, TSV, JSON, NDJSON, Parquet and Excel files, also compressed (`.gz`, `.zst`).
- SQLite and DuckDB databases (read-only), and live **MySQL / PostgreSQL** servers
  (read-only, password in the system keychain).
- A whole folder or a pattern such as `logs/*.csv.gz` as one table.
- Files on the web or in S3 with **Open URL**.
- Delimiters, headers and column types are detected for you, and you can change them.
- Files you opened before reopen instantly from the cache, checked for changes in the
  background.

###  Explore

- A fast grid that scrolls smoothly through millions of rows and thousands of columns.
- Filter, sort and search any column.
- Hide, reorder, pin and rename columns; show or hide them all at once, or find them by name.
- Select cells to see their count, sum, average, min and max in the status bar.
- Column profiles: nulls, distinct values, min, max, mean and a histogram.
- **Format cells** with highlight rules and colour scales; save filters as presets.
- **Graph view** for JSON, NDJSON and nested Parquet: a record as connected cards, or the
  structure of every record with how often each key appears; filter by a nested value, add
  it as a column or unnest an array into rows in one click.

###  Analyze

- **SQL panel**: query and join every open file as a table; Explain shows the plan.
- **Data tools** without SQL (each with a timer and Stop): group by / pivot, value counts, samples, append and join
  tabs, a summary of every column — each result opens as a tab.
- **Charts**: bar (grouped or stacked), line, pie, histogram, scatter and box plot, export
  as PNG or SVG.
- **Compare** two files and see the added, removed and changed rows.
- **Data quality** warnings for empty columns, mixed types, outliers and duplicates.

###  Clean, edit and export

- **Edit values** in the grid: type into a cell, paste, fill down, set a whole column, delete
  or add rows. Exact: long IDs, leading zeros and decimals keep every digit. Edits are saved
  as a new file, never over the one you opened, and the fix itself can be saved as SQL or a
  CSV list of changes.
- **Clean** without touching the original file: rename, change types, trim, find and
  replace, fill empty cells, remove duplicates. Undo any step.
- **Bad lines**: every CSV line that doesn't fit its columns, as written, to copy, save or
  fix.
- Save your steps as a recipe and reuse it on the next file.
- **Export** to CSV, TSV, Parquet, JSON or Excel, as one file or a folder split by a
  column, a number of rows or a size.
- **Convert** a whole folder of files to another format.
- Copy a selection as CSV, Excel, JSON, Markdown or SQL.

###  Automate

- **Reports from the command line**: `dataliq run monthly.json --in calls.csv.gz --out
  report.xlsx` applies a saved recipe with no window.
- **AI assistants** (MCP): `dataliq mcp` lets Claude Desktop, Claude Code or any MCP client
  list, describe and query the folders you share — read-only, sandboxed and logged. Turn it
  on in Settings › AI assistants.

###  Everyday comforts

- **Workspaces** save your open files, filters and charts to reopen later.
- **Never lose work**: the open files, filters and layouts come back after a restart or a
  crash; files changed on disk are noticed and reload keeping your filters; undo and redo
  filters, sorts and column changes.
- Free-space checks before big exports, conversions and sorts, and a self-repairing cache.
- A command palette (Ctrl+K) with every action.
- Light and dark themes, keyboard access to everything, and a sample dataset to try.
- Updates from signed releases, installed only when you say so.

###  Private by design

Nothing leaves your computer. The only network requests are the URLs and databases you
open, DuckDB extensions downloaded the first time one is needed, and, if you keep it on, a
daily check for a new version.

## Installation

Download the file for your system from the
[latest release](https://github.com/Mukesh-devs/dataliq/releases/latest). Each release lists
SHA-256 checksums of its files.

| System | Download |
| --- | --- |
| Windows 10/11 (x64) | `DataLiq_<version>_x64-setup.exe` |
| macOS 12+, Apple silicon (M1–M4) | `DataLiq_<version>_aarch64.dmg` |
| macOS 12+, Intel | `DataLiq_<version>_x64.dmg` |
| Linux (x64), any distribution | `DataLiq_<version>_amd64.AppImage` |
| Debian / Ubuntu | `DataLiq_<version>_amd64.deb` |
| Fedora / openSUSE | `DataLiq-<version>-1.x86_64.rpm` |

### Windows

1. Download `DataLiq_<version>_x64-setup.exe`.
2. Run it. It installs for your user only, so no admin rights are needed.
3. If SmartScreen warns about an unrecognised app, click **More info › Run anyway**.

> For managed machines, use `DataLiq_<version>_x64_en-US.msi` instead. WebView2 comes with
> Windows 11 and is installed by the setup if it is missing.

### macOS

1. Check your Mac: **Apple menu › About This Mac**. Pick `aarch64` for Apple silicon (M1–M4)
   or `x64` for Intel.
2. Open the `.dmg` and drag **DataLiq** to **Applications**.
3. If the release isn't notarized, the first time right-click **DataLiq › Open**.

### Linux

**AppImage** (any distribution):

```sh
chmod +x DataLiq_<version>_amd64.AppImage
./DataLiq_<version>_amd64.AppImage
```

**Debian / Ubuntu**:

```sh
sudo apt install ./DataLiq_<version>_amd64.deb
```

**Fedora / openSUSE**:

```sh
sudo dnf install ./DataLiq-<version>-1.x86_64.rpm
```

> Linux needs WebKitGTK 4.1, which is preinstalled on most desktops.

### After installing

The installers register DataLiq for CSV, TSV, JSON, NDJSON, Parquet, Excel, SQLite and DuckDB
files and `.dataliq` workspaces (Settings says how to make it the default app). From a
terminal, `dataliq data.csv.gz other.parquet` opens files in a running DataLiq.

## Keyboard shortcuts

Use Cmd on macOS, Ctrl elsewhere.

| Action | Shortcut |
| --- | --- |
| Menu bar (Windows, Linux) | Alt or F10 |
| New workspace | Ctrl+N |
| Open file | Ctrl+O |
| Open folder as one table | Shift+Ctrl+O |
| Save workspace / Save as | Ctrl+S / Shift+Ctrl+S |
| Command palette | Ctrl+K |
| Find in data | Ctrl+F |
| Close tab | Ctrl+W (or Delete on a focused tab) |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab (arrows in the tab bar) |
| Go to row | Ctrl+G |
| Undo / redo a filter, sort, search or column change | Ctrl+Z / Shift+Ctrl+Z (or Ctrl+Y) |
| Copy selection (TSV) | Ctrl+C |
| Copy as CSV / JSON / Markdown / SQL | Shift+Ctrl+C |
| Sort by a column / add a sort key | Click / Shift+click a header |
| Export | Ctrl+E |
| Show / hide the SQL panel | Ctrl+J |
| Run SQL (or the selection) | Ctrl+Enter |
| Leave the SQL editor (Tab indents there) | Escape, then Tab |
| Show / hide the sidebar | Ctrl+B |
| Show / hide the column profile | Ctrl+Alt+B |
| Settings | Ctrl+, |

## Performance

Measured with the dev profile on GitHub-hosted runners (4 vCPU) and a 4-core Linux machine;
every number per OS is in [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

| | Linux | Windows | macOS |
| --- | --- | --- | --- |
| First rows of a 5 GB CSV | 0.28 s | 0.34 s | 0.30 s |
| First rows of a 5 GB `.csv.gz` | 1.2 s | 1.4 s | 0.9 s |
| Full import of a 5 GB CSV (46M rows) | 40 s | 48 s | 19 s |
| Reopen a cached file | 2 ms | 3 ms | 2 ms |
| Open a 50M-row Parquet file | 0.05 s | 0.07 s | 0.04 s |
| Filter 50M rows: first rows | 0.1–0.9 s | 0.1–1.1 s | 0.02–0.2 s |
| Sort 50M rows: first and last rows | 0.8–1.0 s | 0.9–1.2 s | 0.3 s |
| Column profile of 50M rows | 0.7–2.7 s | 0.6–2.6 s | 0.2–2.9 s |
| Chart of 50M rows | 0.1–1.9 s | 0.1–2.3 s | 0.04–1.5 s |

## Building from source

Prerequisites:

- Rust (stable) and Node.js 22 with pnpm 10
- Linux: `libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`
- macOS: Xcode command line tools
- Windows: Microsoft C++ Build Tools and WebView2 (preinstalled on Windows 11)

```sh
pnpm install
pnpm tauri dev          # run the app with hot reload
pnpm tauri build        # build installers into target/release/bundle
./scripts/check.sh      # run every check (fmt, clippy, tests, lint, build)
```

The design is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Contributing

Bug reports, ideas and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © DataLiq contributors
