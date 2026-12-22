import { expect, type Page } from "@playwright/test";
import { tableFromIPC } from "apache-arrow";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Real backend responses recorded by src-tauri/tests/ui_recordings.rs. */
const recordings = JSON.parse(
  readFileSync(resolve(process.cwd(), "e2e/recordings/backend.json"), "utf8"),
) as {
  version: string;
  files: Record<string, { info: unknown; preview: string }>;
};

export interface MockOptions {
  /** Paths returned by successive "Open file" dialogs ("a|b" = several files). */
  dialogPaths?: string[];
  /** Give these recorded files a pageable dataset with this many rows. */
  datasets?: Record<string, number>;
  /** Builds Arrow IPC (base64) for `fetch_rows`; runs in Node. */
  fetchRows?: (start: number, count: number, datasetId: string) => string | Promise<string>;
  /** Row count of a view (`open_view`); runs in Node. Throw to fail it. */
  views?: (spec: unknown) => number | Promise<number>;
  /** Value list for `column_values`; runs in Node. */
  values?: (column: string, search: string | null) => { value: string | null; count: number }[];
  /**
   * Result of `run_query` as Arrow IPC (base64), or an error to throw
   * ({ kind, message }); runs in Node. Default: the recorded version query.
   */
  sql?: (sql: string) => string | { kind: string; message: string };
  /** Result of `column_profile`; runs in Node. */
  profile?: (column: string, spec: unknown) => unknown;
  /** Result of `column_histograms` (none by default); runs in Node. */
  histograms?: (columns: string[], spec: unknown) => unknown[];
  /** Result of `selection_stats` (big selections); runs in Node. */
  selectionStats?: (args: Record<string, unknown>) => unknown;
  /**
   * Simulated background imports by path: progress events to emit (one per
   * `stepMs`) and the final row count. Paths not listed never finish.
   */
  imports?: Record<string, { progress: number[]; rows: number; stepMs?: number }>;
  /** Files the app "was started with" (`dataliq <files>`). */
  startupFiles?: string[];
  /** Paths returned by successive "Save" dialogs (null = cancelled). */
  savePaths?: (string | null)[];
  /** How long `export_view` runs, emitting 50% halfway (default 0). */
  exportMs?: number;
  /** Result of `chart_data`; runs in Node. Default: three bars. */
  charts?: (chart: Record<string, unknown>, spec: unknown) => unknown;
  /**
   * Result of `apply_recipe` without its dataset (columns, rowCount, steps);
   * runs in Node. The dataset is `recipe-N`, paged through `fetchRows`.
   */
  recipes?: (steps: { op: string; enabled?: boolean }[]) => unknown;
  /**
   * `row_refs`: view rows `[start, end)` as rows of the data. Default: the
   * same positions, no key, no values.
   */
  rowRefs?: (args: Record<string, unknown>) => unknown;
  /** `bad_lines`: the file's lines that don't fit. Default: none. */
  badLines?: unknown;
  /**
   * Result of `compare_files` without its dataset (counts, columns, …); the
   * dataset is `diff-N`, paged through `fetchRows`.
   */
  comparison?: Record<string, unknown> & { rowCount: number };
  /** Result of `data_quality`. */
  quality?: unknown;
  /**
   * Folders, patterns and URLs that open like a recorded file (`like`),
   * with changes to its info (e.g. `files`, `fileName`) and, optionally,
   * its own first rows (Arrow IPC, base64).
   */
  folders?: Record<string, { like: string; info: Record<string, unknown>; preview?: string }>;
  /**
   * What the last session left (`session_start`). Saved sessions are kept
   * in the page's sessionStorage, so a reload sees them like a restart.
   */
  session?: { workspace?: unknown; unclean?: boolean };
}

/**
 * Installs a fake `window.__TAURI_INTERNALS__` before the app loads, so the
 * frontend runs in a plain browser against recorded backend responses.
 * Every invoke is logged in `window.__invokes` for assertions.
 */
export async function mockTauri(page: Page, options: MockOptions = {}) {
  if (options.fetchRows) {
    const build = options.fetchRows;
    await page.exposeFunction("__fetchRows", (start: number, count: number, id: string) =>
      build(start, count, id),
    );
  }
  if (options.views) {
    const count = options.views;
    await page.exposeFunction("__viewRows", (spec: unknown) => count(spec));
  }
  if (options.values) {
    const values = options.values;
    await page.exposeFunction("__values", (column: string, search: string | null) =>
      values(column, search),
    );
  }
  if (options.sql) {
    const sql = options.sql;
    // Rows are counted here, where Arrow is available.
    await page.exposeFunction("__sql", (text: string) => {
      const out = sql(text);
      return typeof out === "string"
        ? { ipc: out, rows: tableFromIPC(Buffer.from(out, "base64")).numRows }
        : out;
    });
  }
  if (options.profile) {
    const profile = options.profile;
    await page.exposeFunction("__profile", (column: string, spec: unknown) =>
      profile(column, spec),
    );
  }
  if (options.histograms) {
    const histograms = options.histograms;
    await page.exposeFunction("__histograms", (columns: string[], spec: unknown) =>
      histograms(columns, spec),
    );
  }
  if (options.selectionStats) {
    const selectionStats = options.selectionStats;
    await page.exposeFunction("__selectionStats", (args: Record<string, unknown>) =>
      selectionStats(args),
    );
  }
  if (options.charts) {
    const charts = options.charts;
    await page.exposeFunction("__charts", (chart: Record<string, unknown>, spec: unknown) =>
      charts(chart, spec),
    );
  }
  if (options.recipes) {
    const recipes = options.recipes;
    await page.exposeFunction("__recipes", (steps: { op: string }[]) => recipes(steps));
  }
  if (options.badLines) {
    const lines = options.badLines;
    await page.exposeFunction("__badLines", () => lines);
  }
  if (options.rowRefs) {
    const rowRefs = options.rowRefs;
    await page.exposeFunction("__rowRefs", (args: Record<string, unknown>) => rowRefs(args));
  }
  await page.addInitScript(
    ({
      recordings,
      dialogPaths,
      datasets,
      imports,
      startupFiles,
      savePaths,
      exportMs,
      comparison,
      quality,
      folders,
      session,
    }) => {
      const toBuffer = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
      const log: { cmd: string; args: unknown }[] = [];
      const w = window as unknown as Record<string, unknown>;
      w.__invokes = log;
      w.__sessionGiven = session;
      let nextCallback = 1;
      let nextView = 1;
      let nextResult = 1;
      let nextRecipe = 1;
      let nextDiff = 1;
      // The SQL panel's history and saved queries (kept for the page's life).
      const history: { sql: string; ranAt: number }[] = [];
      const saved: { name: string; sql: string; savedAt: number }[] = [];
      // SQL results by dataset id (Arrow IPC, base64).
      const sqlResults: Record<string, string> = {};
      // Running exports by job id: cancel_export ends them.
      const exportJobs: Record<string, () => void> = {};
      type SqlAnswer = (
        s: string,
      ) => Promise<{ ipc: string; rows: number } | { kind: string; message: string }>;
      const listeners: Record<string, number[]> = {};
      const emit = (event: string, payload: unknown) => {
        for (const id of listeners[event] ?? []) {
          (w[`_${id}`] as (e: unknown) => void)?.({ event, id, payload });
        }
      };
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      // Lets tests deliver backend events, e.g. drag and drop or forwarded files.
      w.__emit = emit;
      w.__listening = (event: string) => (listeners[event]?.length ?? 0) > 0;
      w.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: "main" },
          currentWebview: { windowLabel: "main", label: "main" },
        },
        transformCallback: (cb: unknown) => {
          const id = nextCallback++;
          w[`_${id}`] = cb;
          return id;
        },
        invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
          log.push({ cmd, args });
          const folder = folders[String(args.path)];
          const recorded = recordings.files[folder ? folder.like : String(args.path)];
          const file =
            recorded && folder
              ? {
                  ...recorded,
                  preview: folder.preview ?? recorded.preview,
                  info: { ...(recorded.info as object), ...folder.info },
                }
              : recorded;
          // The window itself (title, frame, minimise …): recorded, nothing to do.
          if (cmd.startsWith("plugin:webview|")) return null;
          if (cmd.startsWith("plugin:window|")) {
            if (cmd === "plugin:window|is_maximized") return false;
            if (cmd === "plugin:window|is_decorated") return w.__decorated ?? true;
            if (cmd === "plugin:window|set_decorations") w.__decorated = args.value;
            return null;
          }
          switch (cmd) {
            case "run_query": {
              const sql = w.__sql as SqlAnswer | undefined;
              if (!sql) return toBuffer(recordings.version);
              const out = await sql(String(args.sql));
              if (!("ipc" in out)) throw out;
              return toBuffer(out.ipc);
            }
            case "sql_result": {
              const out = await (w.__sql as SqlAnswer)(String(args.sql));
              if (!("ipc" in out)) throw out;
              const id = `sql-${nextResult++}`;
              sqlResults[id] = out.ipc;
              return { id, rowCount: out.rows, cached: true };
            }
            case "register_table":
            case "unregister_table":
              return null;
            case "add_sql_history": {
              const entry = args.entry as { sql: string };
              const i = history.findIndex((h) => h.sql === entry.sql);
              if (i >= 0) history.splice(i, 1);
              history.unshift({ ...entry, ranAt: Date.now() });
              return history[0];
            }
            case "sql_history": {
              const q = String(args.search ?? "").toLowerCase();
              return history.filter((h) => h.sql.toLowerCase().includes(q));
            }
            case "clear_sql_history":
              history.length = 0;
              return null;
            case "saved_queries":
              return [...saved].sort((a, b) => a.name.localeCompare(b.name));
            case "save_query": {
              const name = String(args.name).trim();
              const i = saved.findIndex((q) => q.name.toLowerCase() === name.toLowerCase());
              if (i >= 0) saved.splice(i, 1);
              const q = { name, sql: String(args.sql), savedAt: Date.now() };
              saved.push(q);
              return q;
            }
            case "delete_saved_query": {
              const i = saved.findIndex((q) => q.name === args.name);
              if (i >= 0) saved.splice(i, 1);
              return i >= 0;
            }
            case "chart_data": {
              const charts = w.__charts as
                ((c: unknown, s: unknown) => Promise<unknown>) | undefined;
              if (charts) return charts(args.chart, args.spec);
              return {
                kind: (args.chart as { kind: string }).kind,
                xKind: "category",
                x: ["a", "b", "c"],
                series: [{ name: "Count", values: [3, 2, 1] }],
                bins: [],
                total: 3,
                truncated: false,
                elapsedMs: 5,
              };
            }
            case "apply_recipe": {
              const recipes = w.__recipes as
                | ((s: unknown) => Promise<{ rowCount: number } & Record<string, unknown>>)
                | undefined;
              if (!recipes) throw { kind: "internal", message: "unmocked command apply_recipe" };
              const { rowCount, ...rest } = await recipes(args.steps);
              const id = `recipe-${nextRecipe++}`;
              return { dataset: { id, rowCount, cached: true }, elapsedMs: 21, ...rest };
            }
            // A saved recipe can be loaded again (in another tab) for the page's life.
            case "save_recipe":
              w.__savedRecipe = args.recipe;
              return null;
            case "load_recipe":
              if (!w.__savedRecipe) throw { kind: "io", message: "No such file" };
              return w.__savedRecipe;
            case "save_recipe_script":
            case "save_edits":
              return null;
            case "row_refs": {
              const rowRefs = w.__rowRefs as ((a: unknown) => Promise<unknown>) | undefined;
              if (rowRefs) return rowRefs(args);
              const start = Number(args.start);
              return Array.from({ length: Number(args.end) - start }, (_, i) => ({
                row: start + i,
                key: null,
                values: (args.columns as string[]).map(() => null),
              }));
            }
            case "key_check":
              return { rows: 1000, distinct: 1000, empty: 0 };
            case "bad_lines": {
              const lines = w.__badLines as (() => Promise<unknown>) | undefined;
              return lines ? lines() : { total: 0, goodRows: 1000, lines: [], elapsedMs: 3 };
            }
            case "recipe_script":
              return `WITH base AS (SELECT * FROM ${String(args.reader)}),\nstep_1 AS (SELECT * FROM base)\nSELECT * FROM step_1;`;
            case "compare_files": {
              if (!comparison)
                throw { kind: "internal", message: "unmocked command compare_files" };
              const { rowCount, ...rest } = comparison;
              const id = `diff-${nextDiff++}`;
              return { dataset: { id, rowCount, cached: true }, elapsedMs: 12, ...rest };
            }
            case "data_quality":
              if (!quality) throw { kind: "internal", message: "unmocked command data_quality" };
              return quality;
            case "compare_sql":
              return `SELECT 'changed' AS status FROM ${String(args.leftReader)}, ${String(args.rightReader)};`;
            case "chart_sql":
              return `SELECT city, count(*) AS "Count" FROM ${String(args.reader)} GROUP BY 1`;
            case "save_chart_image":
              return null;
            case "plugin:dialog|save":
              return savePaths.length > 0 ? savePaths.shift() : null;
            case "export_view": {
              const request = args.request as { path: string; totalRows?: number };
              const jobId = String(args.jobId);
              const cancelled = await new Promise<boolean>((done) => {
                exportJobs[jobId] = () => done(true);
                setTimeout(() => {
                  emit("export-progress", { jobId, percent: 50, elapsedMs: exportMs / 2 });
                }, exportMs / 2);
                setTimeout(() => done(false), exportMs);
              });
              delete exportJobs[jobId];
              if (cancelled) throw { kind: "cancelled", message: "Cancelled" };
              return {
                path: request.path,
                rows: request.totalRows ?? 0,
                sheets: 0,
                rowsLeftOut: 0,
                elapsedMs: exportMs,
              };
            }
            case "cancel_export": {
              const end = exportJobs[String(args.jobId)];
              end?.();
              return !!end;
            }
            case "plugin:dialog|open": {
              // The app asks for multiple files; a test may queue a list.
              const next = dialogPaths.shift();
              return next === undefined ? null : next.split("|");
            }
            case "open_file": {
              if (!file) throw { kind: "query", message: `File not found: ${String(args.path)}` };
              const rows = datasets[String(args.path)];
              return rows === undefined
                ? file.info
                : { ...(file.info as object), dataset: { id: "ds-1", rowCount: rows } };
            }
            case "plugin:event|listen": {
              const event = String(args.event);
              (listeners[event] ??= []).push(Number(args.handler));
              return Number(args.handler);
            }
            case "plugin:event|unlisten":
              return null;
            // A test changes a file "on disk" by setting window.__diskStamps[path].
            case "source_stamps":
              return (args.paths as string[]).map((p) => {
                const changed = (w.__diskStamps as Record<string, unknown> | undefined)?.[p];
                if (changed !== undefined) return changed;
                return (folders[p]?.info as { stamp?: unknown } | undefined)?.stamp ?? null;
              });
            case "session_start": {
              const saved = sessionStorage.getItem("__mockSession");
              const first = !sessionStorage.getItem("__mockSessionStarted");
              sessionStorage.setItem("__mockSessionStarted", "1");
              const given = w.__sessionGiven as { workspace?: unknown; unclean?: boolean };
              return {
                workspace: saved ? JSON.parse(saved) : first ? (given.workspace ?? null) : null,
                unclean: first ? !!given.unclean : false,
              };
            }
            case "session_save":
              sessionStorage.setItem("__mockSession", JSON.stringify(args.workspace));
              return null;
            case "session_clear":
              sessionStorage.removeItem("__mockSession");
              return null;
            case "report_ui_error":
              ((w.__uiErrors ??= []) as unknown[]).push(args.message);
              return null;
            case "diagnostics":
              return "DataLiq 1.6.0\nDuckDB: v1.5.0";
            case "take_startup_files":
              return startupFiles.splice(0);
            case "get_settings":
              return (
                w.__settings ?? {
                  memoryLimitMb: null,
                  tempDir: null,
                  threads: null,
                  cacheEnabled: true,
                  cacheMaxGb: 20,
                  cacheDir: null,
                  smallFileMb: 0,
                }
              );
            case "settings_info":
              return {
                totalMemoryMb: 16384,
                defaultMemoryLimitMb: 8192,
                cores: 8,
                defaultCacheDir: "/home/me/.cache/dataliq/datasets",
                defaultTempDir: "/tmp/dataliq-spill",
                settingsFile: "/home/me/.config/dataliq/settings.json",
              };
            case "save_settings": {
              const next = args.settings as {
                memoryLimitMb: number | null;
                cacheDir: string | null;
              };
              if (next.memoryLimitMb !== null && next.memoryLimitMb < 256)
                throw { kind: "query", message: "The memory limit must be at least 256 MB." };
              w.__settings = next;
              return { settings: next, restartNeeded: next.cacheDir !== null };
            }
            case "update_status":
              return (
                (w.__update as { status?: unknown } | undefined)?.status ?? {
                  configured: false,
                  currentVersion: "0.6.0",
                }
              );
            case "check_update": {
              const update = w.__update as { info?: unknown; error?: string } | undefined;
              if (update?.error) throw { kind: "query", message: update.error };
              return update?.info ?? null;
            }
            case "install_update":
              // The real app downloads, installs and restarts: it never answers.
              emit("update-progress", { downloaded: 6_000_000, total: 12_000_000 });
              return new Promise(() => {});
            case "sample_dataset":
              return "/data/comma.csv";
            case "set_native_menu":
              return null;
            case "cache_info":
              return {
                dir: "/cache",
                enabled: true,
                maxBytes: 20 * 1024 ** 3,
                usedBytes: 0,
                entries: 0,
              };
            case "cancel_import":
            case "close_dataset":
            case "cancel_query":
              return true;
            case "view_sql":
              return `-- the view as SQL\nSELECT * FROM ${String(args.reader)};`;
            case "import_file": {
              const plan = imports[String(args.path)];
              if (!plan) return new Promise(() => {}); // never finishes
              for (const percent of plan.progress) {
                await sleep(plan.stepMs ?? 150);
                emit("import-progress", { jobId: args.jobId, percent, elapsedMs: 1000 });
              }
              await sleep(plan.stepMs ?? 150);
              return {
                dataset: { id: "imported-1", rowCount: plan.rows, cached: true },
                fromCache: false,
                elapsedMs: 4200,
              };
            }
            case "fetch_rows": {
              const stored = sqlResults[String(args.datasetId)];
              if (stored) return toBuffer(stored);
              const fetchRows = w.__fetchRows as (
                s: number,
                c: number,
                id: string,
              ) => Promise<string>;
              return toBuffer(
                await fetchRows(Number(args.start), Number(args.count), String(args.datasetId)),
              );
            }
            case "open_view": {
              const viewRows = w.__viewRows as (spec: unknown) => Promise<number>;
              const rowCount = await viewRows(args.spec);
              const id = `view-${nextView++}`;
              // Sorted views finish in the background (the test emits view-ready).
              const sorted = ((args.spec as { sort?: unknown[] }).sort?.length ?? 0) > 0;
              return {
                dataset: { id, rowCount, cached: true },
                totalRows: 1000,
                elapsedMs: 15,
                materializing: sorted,
              };
            }
            case "column_values": {
              const values = w.__values as (c: string, s: string | null) => Promise<unknown[]>;
              const list = await values(String(args.column), (args.search as string) ?? null);
              return { values: list, truncated: false };
            }
            case "column_profile": {
              const profile = w.__profile as (c: string, s: unknown) => Promise<unknown>;
              if (!profile) throw { kind: "internal", message: "unmocked command column_profile" };
              return profile(String(args.column), args.spec);
            }
            case "column_histograms": {
              const histograms = w.__histograms as
                ((c: string[], s: unknown) => Promise<unknown[]>) | undefined;
              return histograms ? histograms(args.columns as string[], args.spec) : [];
            }
            case "json_shape":
              return {
                rows: 3,
                elapsedMs: 2,
                fields: [
                  {
                    name: "id",
                    kind: "value",
                    type: "integer",
                    present: 3,
                    avgLen: null,
                    maxLen: null,
                    sql: '"id"',
                    children: [],
                  },
                  {
                    name: "user",
                    kind: "object",
                    type: "object",
                    present: 2,
                    avgLen: null,
                    maxLen: null,
                    sql: '"user"',
                    children: [
                      {
                        name: "name",
                        kind: "value",
                        type: "text",
                        present: 2,
                        avgLen: null,
                        maxLen: null,
                        sql: null,
                        children: [],
                      },
                    ],
                  },
                  {
                    name: "scores",
                    kind: "array",
                    type: "integer[]",
                    present: 3,
                    avgLen: 1.33,
                    maxLen: 3,
                    sql: '"scores"',
                    children: [],
                  },
                ],
              };
            case "engine_memory":
              return { usedBytes: 180 * 2 ** 20, limitBytes: 8 * 2 ** 30, spilledBytes: 0 };
            case "selection_stats": {
              const stats = w.__selectionStats as
                ((a: Record<string, unknown>) => Promise<unknown>) | undefined;
              if (!stats) throw { kind: "internal", message: "unmocked command selection_stats" };
              return stats(args);
            }
            case "preview_file":
              if (!file) throw { kind: "query", message: `File not found: ${String(args.path)}` };
              return toBuffer(file.preview);
            // Workspace files, kept in memory by path.
            case "save_workspace": {
              const files = (w.__workspaces ??= {}) as Record<string, unknown>;
              files[String(args.path)] = JSON.parse(JSON.stringify(args.workspace));
              return null;
            }
            case "load_workspace": {
              const files = (w.__workspaces ?? {}) as Record<string, unknown>;
              const ws = files[String(args.path)];
              if (!ws) throw { kind: "io", message: `File not found: ${String(args.path)}` };
              return ws;
            }
            // The keychain: settings kept in memory, the secret never returned.
            case "get_s3_settings": {
              const stored = w.__s3 as Record<string, unknown> | undefined;
              if (!stored) return null;
              const summary = { ...stored };
              delete summary.secret;
              return summary;
            }
            case "save_s3_settings": {
              const next = args.settings as { secret: string };
              const prev = w.__s3 as { secret: string } | undefined;
              w.__s3 = { ...next, secret: next.secret || prev?.secret || "" };
              return null;
            }
            case "clear_s3_settings":
              delete w.__s3;
              return null;
            default:
              throw { kind: "internal", message: `unmocked command ${cmd}` };
          }
        },
      };
    },
    {
      recordings,
      dialogPaths: options.dialogPaths ?? [],
      datasets: options.datasets ?? {},
      imports: options.imports ?? {},
      startupFiles: options.startupFiles ?? [],
      savePaths: options.savePaths ?? [],
      exportMs: options.exportMs ?? 0,
      comparison: options.comparison,
      quality: options.quality,
      folders: options.folders ?? {},
      session: options.session ?? {},
    },
  );
}

/**
 * A cell in the grid's accessible mirror (Glide renders visible cells as a
 * hidden table inside the canvas, so query it with `toBeAttached`).
 */
export function gridCell(page: Page, text: string) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page
    .getByTestId("data-grid")
    .locator('td[role="gridcell"]')
    .filter({ hasText: new RegExp(`^${escaped}$`) });
}

export function gridHeader(page: Page, text: string) {
  return page
    .getByTestId("data-grid")
    .locator('th[role="columnheader"]')
    .filter({ hasText: new RegExp(`^${text}$`) });
}

/** The Home page's "Open file" button (the tab row's + has the same name, and comes first). */
export function openFileButton(page: Page) {
  return page
    .getByRole("main")
    .getByRole("button", { name: /Open file/ })
    .last();
}

/**
 * Waits until the open file's view is on screen. The status bar shows the
 * file first; the view loads on first use (decision D54), and its commands
 * (palette, menus) exist from then on.
 */
export async function fileShown(page: Page) {
  await expect(page.getByTestId("data-grid")).toBeVisible();
}

/** Waits until the page listens for a backend event (its listeners register after the first render). */
export async function listening(page: Page, event: string) {
  await expect
    .poll(() =>
      page.evaluate(
        (e) => (window as unknown as { __listening: (e: string) => boolean }).__listening(e),
        event,
      ),
    )
    .toBe(true);
}

/** Delivers a backend event (as Tauri would) to the page's listeners. */
export function emitEvent(page: Page, event: string, payload: unknown) {
  return page.evaluate(
    ([e, p]) => (window as unknown as { __emit: (e: string, p: unknown) => void }).__emit(e, p),
    [event, payload] as const,
  );
}
