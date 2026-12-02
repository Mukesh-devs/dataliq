import type { Table } from "apache-arrow";
import { create } from "zustand";
import {
  baseName,
  cancelImport,
  closeDataset,
  fetchRows,
  importFile,
  openDirect,
  openFile,
  previewFile,
  type ColumnMeta,
  type ImportProgress,
  type OpenOptions,
  type DatasetInfo,
  type SourceInfo,
  type SourceStamp,
} from "../lib/files";
import { cancelQuery } from "../lib/ipc";
import { describeColumns } from "../lib/arrow";
import type { ChartSpec } from "../lib/chart";
import type { CompareInfo } from "../lib/compare";
import type { ColumnLayout } from "../lib/layout";
import {
  appliedSteps,
  applyRecipe as runRecipe,
  fitView,
  hasEffect,
  recipeScript,
  type CellEdit,
  type RecipeOutcome,
  type RecipeStep,
} from "../lib/recipe";
import { addCellEdits, withoutEdits, type EditStep } from "../lib/edits";
import { isIdentity, openView, type ViewReady, type ViewSpec } from "../lib/view";
import type { SavedTab } from "../lib/workspace";
import { useRecent } from "./recent";

export type TabStatus = "loading" | "ready" | "error";

export interface ImportState {
  jobId: string;
  status: "running" | "done" | "error" | "cancelled";
  /** 0–100, or null while it can't be estimated. */
  percent: number | null;
  elapsedMs: number;
  /** Error message (status "error"). */
  error?: string;
  /** Error kind from the backend, e.g. "low-disk". */
  errorKind?: string;
  /** Reused an existing cache entry. */
  fromCache?: boolean;
}

/** The tab's view (filters, …) opened as its own dataset. */
export interface ViewState {
  /** "waiting": the full data isn't ready yet (still importing). */
  status: "waiting" | "running" | "done" | "error";
  requestId: string;
  /** The view's rows; kept while a newer view is computed. */
  dataset?: DatasetInfo;
  /** The spec `dataset` was computed for (what is on screen). */
  spec?: ViewSpec;
  /** Rows in the whole file. */
  totalRows?: number;
  /** Time until the view's rows were on screen. */
  elapsedMs?: number;
  /** A sorted view's first and last rows are ready; the rest is still sorting. */
  sorting?: boolean;
  /** Time until the whole view was written (sorted views). */
  fullMs?: number;
  error?: string;
}

/** The tab's cleaning recipe applied to the file, as its own dataset. */
export interface RecipeState {
  /** "waiting": the full data isn't ready yet (still importing). */
  status: "waiting" | "running" | "done" | "error";
  requestId: string;
  /** The cleaned rows; kept while a newer recipe is applied. */
  outcome?: RecipeOutcome;
  /** The first cleaned rows (their columns and types). */
  preview?: Table;
  /** The steps `outcome` was computed for. */
  steps?: RecipeStep[];
  /** The cleaned rows as a query over the file's reader ("Copy as SQL"). */
  readerSql?: string;
  error?: string;
}

/** What undo and redo of the view bring back. */
export interface ViewSnapshot {
  view?: ViewSpec;
  layout?: ColumnLayout;
}

export interface ViewHistory {
  past: ViewSnapshot[];
  future: ViewSnapshot[];
}

/** Changes of one kind this close together are one undo step (a resize drag). */
const COALESCE_MS = 800;

/** Earlier and undone recipes. */
export interface RecipeHistory {
  past: RecipeStep[][];
  future: RecipeStep[][];
}

export interface Tab {
  id: string;
  /** Display name, usually the file name. */
  title: string;
  /** Absolute path of the opened file. */
  path: string;
  options: OpenOptions;
  status: TabStatus;
  info?: SourceInfo;
  /** First rows read straight from the file. */
  preview?: Table;
  error?: string;
  /** Time from open to first rows on screen, in ms. */
  previewMs?: number;
  /** Background import of the full file. */
  import?: ImportState;
  /** What the user asked to see (filters, …). */
  view?: ViewSpec;
  viewState?: ViewState;
  /** Column order, hidden and pinned columns, names and widths. */
  layout?: ColumnLayout;
  /** Table name chosen for the SQL panel (else one made from the file name). */
  sqlName?: string;
  /** The grid, or a chart of the view. */
  mode?: "grid" | "chart" | "graph";
  /** The tab's chart (kept while the grid is shown). */
  chart?: ChartSpec;
  /**
   * Cleaning steps applied to the file: the grid, filters, charts, exports
   * and the SQL table all see the cleaned rows. The file never changes.
   */
  recipe?: RecipeStep[];
  recipeHistory?: RecipeHistory;
  recipeState?: RecipeState;
  /** The recipe panel is open. */
  recipeOpen?: boolean;
  /**
   * The column edits find their rows by (its value), so they follow their
   * rows into another version of the file; none: by row number.
   */
  editKey?: string;
  /** What Ctrl+Z undoes first: the last kind of change made. */
  undoFirst?: "recipe" | "view";
  /** The data quality panel is open (one side panel at a time). */
  qualityOpen?: boolean;
  /** A comparison of two files: its counts (the tab's rows are the differences). */
  compare?: CompareInfo;
  /** Earlier and undone filters, sorts, searches and column layouts. */
  viewHistory?: ViewHistory;
  /** The file changed on disk (or is gone) since the tab read it. */
  onDisk?: { status: "changed" | "missing"; stamp: SourceStamp | null };
  /** A change on disk the user chose to keep working without. */
  ignoredStamp?: SourceStamp;
}

/** What a tab's views, charts and SQL table read: the cleaned rows or the file. */
export interface TabBase {
  /** Full data (undefined until imported, or while a recipe is first applied). */
  dataset?: DatasetInfo;
  /** First rows, for the columns and their types. */
  preview?: Table;
  columns: ColumnMeta[];
  /** The data as a table expression for standalone SQL. */
  readerSql?: string;
  /** Cleaned by a recipe. */
  cleaned: boolean;
}

export function baseOf(tab: Tab): TabBase {
  if (hasEffect(tab.recipe)) {
    const r = tab.recipeState;
    return {
      dataset: r?.outcome?.dataset,
      preview: r?.preview ?? tab.preview,
      columns: r?.outcome?.columns ?? tab.info?.columns ?? [],
      readerSql: r?.readerSql,
      cleaned: true,
    };
  }
  return {
    dataset: tab.info?.dataset ?? undefined,
    preview: tab.preview,
    columns: tab.info?.columns ?? [],
    readerSql: tab.info?.readerSql,
    cleaned: false,
  };
}

/** A view opened over other rows than the tab's current ones (see `applyView`). */
interface Switch {
  base: DatasetInfo | undefined;
  /** Applied together with the view's result. */
  changes: Partial<Tab>;
  /** Still wanted. */
  current: () => boolean;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Undo steps kept per tab. */
const MAX_HISTORY = 100;
/** Cleaned rows read up front (the columns, and the grid's first page). */
const RECIPE_PREVIEW_ROWS = 200;

interface TabsState {
  tabs: Tab[];
  activeId: string | null;
  setActive: (id: string) => void;
  /** Opens a file in a new tab (or focuses it if already open). */
  openPath: (path: string) => Promise<void>;
  /** Opens several files; the last one becomes active. */
  openPaths: (paths: string[]) => Promise<void>;
  /** Activates the next (+1) or previous (-1) tab, wrapping around. */
  cycle: (step: 1 | -1) => void;
  /** Re-opens a tab's file with new import settings. */
  reopen: (id: string, options: OpenOptions) => Promise<void>;
  /**
   * Reads the file again (e.g. it changed on disk), keeping the tab's
   * filters, sort and column layout. An unchanged file reopens from the cache.
   */
  reload: (id: string) => Promise<void>;
  cancelImport: (id: string) => Promise<void>;
  /** Reads the file directly instead of importing (e.g. low disk space). */
  readDirect: (id: string) => Promise<void>;
  close: (id: string) => void;
  /** Applies an `import-progress` event (subscribed once by the App). */
  applyProgress: (progress: ImportProgress) => void;
  /** Changes a tab's view (filters, …); the grid follows when it is computed. */
  setView: (id: string, view: ViewSpec) => Promise<void>;
  /**
   * Stops the tab's view work: a view still being computed is abandoned
   * (the tab goes back to the rows on screen and their filters); a sort
   * still finishing in the background is dropped (filters and search stay).
   */
  cancelView: (id: string) => void;
  /** Applies a `view-ready` event (subscribed once by the App). */
  applyViewReady: (ready: ViewReady) => void;
  setLayout: (id: string, layout: ColumnLayout) => void;
  /**
   * Opens a SQL result in a new tab (filters, sort, profiles, export as for
   * a file). The tab owns the dataset from then on. Returns the tab id.
   */
  openResult: (result: {
    dataset: DatasetInfo;
    preview: Table;
    sql: string;
    /** "Result N" by default. */
    title?: string;
  }) => string;
  /**
   * Opens a comparison's differing rows in a new tab (filters, export, …
   * as for a file). The tab owns the dataset from then on. Returns the tab id.
   */
  openCompare: (c: { compare: CompareInfo; preview: Table; sql?: string }) => string;
  /** Renames the tab's SQL table; undefined goes back to the file's name. */
  setSqlName: (id: string, name: string | undefined) => void;
  setMode: (id: string, mode: "grid" | "chart" | "graph") => void;
  setChart: (id: string, chart: ChartSpec) => void;
  /** Replaces the tab's recipe (undoable) and applies it. */
  setRecipe: (id: string, recipe: RecipeStep[]) => Promise<void>;
  undoRecipe: (id: string) => Promise<void>;
  redoRecipe: (id: string) => Promise<void>;
  /** Adds typed-in values (by the tab's key, or by row) as an edit step. */
  editCells: (id: string, cells: CellEdit[]) => Promise<void>;
  /** Adds an edit step (set values, delete or add rows). */
  addEdit: (id: string, step: EditStep) => Promise<void>;
  /** Removes every edit step (undoable); the cleaning steps stay. */
  discardEdits: (id: string) => Promise<void>;
  setEditKey: (id: string, key: string | undefined) => void;
  setRecipeOpen: (id: string, open: boolean) => void;
  setQualityOpen: (id: string, open: boolean) => void;
  /**
   * Replaces every tab with a workspace's: each file opens with what was
   * set on it (import settings, view, layout, recipe, chart), which apply
   * as soon as its data is there.
   */
  restore: (saved: SavedTab[], active: number | null) => Promise<void>;
  /**
   * Back to the filters, sort, search and columns before the last change
   * (or forward again). Says what changed back ("the sort"), or null.
   */
  undoView: (id: string) => Promise<string | null>;
  redoView: (id: string) => Promise<string | null>;
  /** The file at `path` changed on disk (or is gone, stamp null). */
  markOnDisk: (path: string, stamp: SourceStamp | null, missing?: boolean) => void;
  /** Keep working with the rows as read: no more notice for this version. */
  ignoreOnDisk: (id: string) => void;
}

let nextId = 1;
let nextJob = 1;
let nextView = 1;
let nextResult = 1;
let nextRecipe = 1;

export const useTabs = create<TabsState>()((set, get) => {
  // When each tab last changed only column widths (a resize drag).
  const lastResize = new Map<string, number>();
  /** Records the tab's view and layout before a change, for undo. */
  const remember = (id: string, next: ViewSnapshot) => {
    const tab = find(id);
    if (!tab) return;
    const now: ViewSnapshot = { view: tab.view, layout: tab.layout };
    if (sameSnapshot(now, next)) return;
    const h = tab.viewHistory ?? { past: [], future: [] };
    const resizing = widthsOnly(now, next);
    const last = lastResize.get(id);
    const at = performance.now();
    if (resizing) lastResize.set(id, at);
    else lastResize.delete(id);
    // Dragging a column wider sends many widths: one step.
    if (resizing && last !== undefined && at - last < COALESCE_MS && h.past.length > 0) {
      patch(id, { viewHistory: { past: h.past, future: [] } });
      return;
    }
    patch(id, {
      viewHistory: { past: [...h.past, now].slice(-MAX_HISTORY), future: [] },
      undoFirst: "view",
    });
  };
  /** Moves one step through the tab's view history. */
  const stepView = async (id: string, back: boolean): Promise<string | null> => {
    const tab = find(id);
    const h = tab?.viewHistory;
    const target = back ? h?.past.at(-1) : h?.future[0];
    if (!tab || !h || !target) return null;
    const now: ViewSnapshot = { view: tab.view, layout: tab.layout };
    lastResize.delete(id);
    patch(id, {
      view: target.view,
      layout: target.layout,
      viewHistory: back
        ? { past: h.past.slice(0, -1), future: [now, ...h.future] }
        : { past: [...h.past, now], future: h.future.slice(1) },
    });
    if (JSON.stringify(now.view ?? {}) !== JSON.stringify(target.view ?? {})) await applyView(id);
    return describeChange(now, target);
  };
  const patch = (id: string, changes: Partial<Tab>) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...changes } : t)) }));
  const find = (id: string) => get().tabs.find((t) => t.id === id);

  /** Imports the full file in the background; the preview stays usable. */
  const startImport = async (
    id: string,
    path: string,
    options: OpenOptions,
    /** The file's info, when the tab doesn't hold it yet (still loading). */
    opened?: SourceInfo,
  ) => {
    const jobId = `job-${nextJob++}`;
    patch(id, { import: { jobId, status: "running", percent: null, elapsedMs: 0 } });
    const isCurrent = () => find(id)?.import?.jobId === jobId;
    try {
      const outcome = await importFile(path, options, jobId);
      const tab = find(id);
      if (!tab || !isCurrent()) {
        void closeDataset(outcome.dataset.id).catch(() => {});
        return;
      }
      const info = opened ?? tab.info;
      patch(id, {
        info: info ? { ...info, dataset: outcome.dataset } : info,
        import: {
          jobId,
          status: "done",
          percent: 100,
          elapsedMs: outcome.elapsedMs,
          fromCache: outcome.fromCache,
        },
      });
      void refresh(id);
    } catch (err) {
      if (!isCurrent()) return;
      const kind = (err as { kind?: string }).kind;
      const current = find(id)?.import;
      patch(id, {
        import: {
          jobId,
          status: kind === "cancelled" ? "cancelled" : "error",
          percent: current?.percent ?? null,
          elapsedMs: current?.elapsedMs ?? 0,
          error: err instanceof Error ? err.message : String(err),
          errorKind: kind,
        },
      });
    }
  };

  /**
   * Opens the tab's view over its full dataset. The previous view stays on
   * screen until the new one is counted; a newer request for the tab wins.
   * With `next`, the view is opened over `next.base` instead and lands
   * together with `next.changes` (a new recipe's rows), so the grid never
   * shows a view of other columns. Says whether the result landed.
   */
  const applyView = async (id: string, next?: Switch): Promise<boolean> => {
    const tab = find(id);
    if (!tab) return false;
    const view = next && "view" in next.changes ? next.changes.view : tab.view;
    const spec = view ?? {};
    const base = next ? next.base : baseOf(tab).dataset;
    const shown = tab.viewState?.dataset;
    if (isIdentity(spec) || !base) {
      if (shown) void closeDataset(shown.id).catch(() => {});
      // Stop a long sort that is no longer wanted.
      if (tab.viewState?.status === "running")
        void cancelQuery(tab.viewState.requestId).catch(() => {});
      patch(id, {
        ...next?.changes,
        viewState: isIdentity(spec) ? undefined : { status: "waiting", requestId: "" },
      });
      return true;
    }
    const requestId = `view-${nextView++}`;
    patch(id, { viewState: { ...tab.viewState, status: "running", requestId, error: undefined } });
    const isCurrent = () =>
      find(id)?.viewState?.requestId === requestId && (next?.current() ?? true);
    try {
      const out = await openView(base.id, spec, requestId, `view:${id}`);
      if (!isCurrent()) {
        void closeDataset(out.dataset.id).catch(() => {});
        return false;
      }
      const old = find(id)?.viewState?.dataset;
      if (old) void closeDataset(old.id).catch(() => {});
      patch(id, {
        ...next?.changes,
        viewState: {
          status: "done",
          requestId,
          dataset: out.dataset,
          spec,
          totalRows: out.totalRows,
          elapsedMs: out.elapsedMs,
          // Only a sort makes the user wait for the background part.
          sorting: !!out.materializing && (spec.sort?.length ?? 0) > 0,
        },
      });
      return true;
    } catch (err) {
      const cancelled = (err as { kind?: string }).kind === "cancelled";
      if (cancelled && next?.current()) {
        // The view was stopped: the new rows show without it.
        const old = find(id)?.viewState?.dataset;
        if (old) void closeDataset(old.id).catch(() => {});
        patch(id, { ...next.changes, view: undefined, viewState: undefined });
        return true;
      }
      if (!isCurrent() || cancelled) return false;
      const failed = { status: "error" as const, requestId, error: errorText(err) };
      if (next) {
        // The old view's rows don't match the new columns.
        if (shown) void closeDataset(shown.id).catch(() => {});
        patch(id, { ...next.changes, viewState: failed });
      } else patch(id, { viewState: { ...find(id)?.viewState, ...failed } });
      return !!next;
    }
  };

  /**
   * Applies the tab's recipe to the full data, then its view over the
   * cleaned rows. The previous rows stay on screen until both are ready;
   * a newer recipe for the tab wins.
   */
  const applyRecipe = async (id: string) => {
    const tab = find(id);
    if (!tab) return;
    const steps = tab.recipe ?? [];
    const file = tab.info?.dataset ?? undefined;
    const old = tab.recipeState;
    if (old?.status === "running") void cancelQuery(old.requestId).catch(() => {});
    if (!hasEffect(steps)) {
      // Back to the file's own rows and columns.
      const recipe = tab.recipe;
      const landed = await applyView(id, {
        base: file,
        changes: {
          recipeState: undefined,
          view: fitView(
            tab.view,
            (tab.info?.columns ?? []).map((c) => c.name),
          ),
        },
        current: () => find(id)?.recipe === recipe,
      });
      if (landed && old?.outcome) void closeDataset(old.outcome.dataset.id).catch(() => {});
      return;
    }
    if (!file) {
      patch(id, { recipeState: { ...old, status: "waiting", requestId: "" } });
      return;
    }
    const requestId = `recipe-${nextRecipe++}`;
    patch(id, { recipeState: { ...old, status: "running", requestId, error: undefined } });
    const isCurrent = () => find(id)?.recipeState?.requestId === requestId;
    let outcome: RecipeOutcome | undefined;
    try {
      outcome = await runRecipe(file.id, steps, requestId, `recipe:${id}`);
      const preview = await fetchRows(outcome.dataset.id, 0, RECIPE_PREVIEW_ROWS);
      const reader = find(id)?.info?.readerSql;
      const readerSql = reader
        ? await recipeScript(file.id, appliedSteps(steps, outcome.steps), reader)
            .then((sql) => `(\n${sql.replace(/;\s*$/, "")}\n)`)
            .catch(() => undefined)
        : undefined;
      if (!isCurrent()) {
        void closeDataset(outcome.dataset.id).catch(() => {});
        return;
      }
      const done = outcome;
      const landed = await applyView(id, {
        base: done.dataset,
        changes: {
          recipeState: { status: "done", requestId, outcome: done, preview, steps, readerSql },
          // Filters on columns the recipe removed or renamed go.
          view: fitView(
            find(id)?.view,
            done.columns.map((c) => c.name),
          ),
        },
        current: isCurrent,
      });
      if (!landed) {
        // Replaced meanwhile (unless it is the rows now on screen).
        if (find(id)?.recipeState?.outcome?.dataset.id !== done.dataset.id)
          void closeDataset(done.dataset.id).catch(() => {});
        return;
      }
      if (old?.outcome) void closeDataset(old.outcome.dataset.id).catch(() => {});
    } catch (err) {
      if (outcome) void closeDataset(outcome.dataset.id).catch(() => {});
      if (!isCurrent() || (err as { kind?: string }).kind === "cancelled") return;
      patch(id, {
        recipeState: {
          ...find(id)?.recipeState,
          status: "error",
          requestId,
          error: errorText(err),
        },
      });
    }
  };

  /** Applies what the tab asks for once its full data is there. */
  const refresh = async (id: string) => {
    const tab = find(id);
    if (!tab) return;
    if (hasEffect(tab.recipe)) await applyRecipe(id);
    else if (tab.view) await applyView(id);
  };

  /** Replaces the recipe and its undo history, then applies it. */
  const changeRecipe = (id: string, recipe: RecipeStep[], history: RecipeHistory) => {
    patch(id, { recipe: recipe.length ? recipe : undefined, recipeHistory: history });
    return applyRecipe(id);
  };

  /** Loads info and preview in parallel; a newer load for the tab wins. */
  const load = async (id: string, path: string, options: OpenOptions) => {
    const started = performance.now();
    const requestId = `${id}:${started}`;
    patch(id, {
      status: "loading",
      options,
      error: undefined,
      import: undefined,
      onDisk: undefined,
      ignoredStamp: undefined,
    });
    const wanted = () => find(id)?.options === options; // not superseded or closed
    try {
      const previewing = previewFile(path, options, requestId);
      // Awaited below; this keeps a failure from going unhandled meanwhile.
      previewing.catch(() => {});
      const info = await openFile(path, options);
      if (!wanted()) return;
      // The import starts as soon as the file's info is back, alongside the
      // preview (it used to wait for both).
      if (!info.dataset) void startImport(id, path, options, info);
      const preview = await previewing;
      if (!wanted()) return;
      // An import that finished first has put its dataset on the tab's info.
      const landed = find(id)?.info;
      patch(id, {
        status: "ready",
        info: landed?.dataset ? landed : info,
        preview,
        previewMs: performance.now() - started,
        // Imported before: the data came with the info, from the cache.
        ...(info.dataset?.cached && {
          import: { jobId: "cache", status: "done", percent: 100, elapsedMs: 0, fromCache: true },
        }),
      });
      // Data available at once (Parquet in place, or from the cache): a
      // kept recipe and view apply now.
      if (info.dataset) void refresh(id);
    } catch (err) {
      // The preview failed after the import started: stop it (the tab shows the error).
      const job = find(id)?.import;
      if (wanted() && job?.status === "running") void cancelImport(job.jobId).catch(() => {});
      const current = find(id);
      if (!current || current.options !== options) return;
      const kind = (err as { kind?: string }).kind;
      if (kind === "cancelled") return;
      patch(id, { status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  };

  /** Cancels a running import and closes the tab's dataset. */
  const release = (tab: Tab) => {
    if (tab.import?.status === "running") void cancelImport(tab.import.jobId).catch(() => {});
    const ds = tab.info?.dataset;
    if (ds) void closeDataset(ds.id).catch(() => {});
    const view = tab.viewState?.dataset;
    if (view) void closeDataset(view.id).catch(() => {});
    const recipe = tab.recipeState;
    if (recipe?.status === "running") void cancelQuery(recipe.requestId).catch(() => {});
    if (recipe?.outcome) void closeDataset(recipe.outcome.dataset.id).catch(() => {});
  };
  /** A released tab's recipe waits for the full data again. */
  const waitingRecipe = (tab: Tab): RecipeState | undefined =>
    hasEffect(tab.recipe) ? { status: "waiting", requestId: "" } : undefined;

  return {
    tabs: [],
    activeId: null,
    setActive: (id) => set({ activeId: id }),
    openPath: async (path) => {
      const existing = get().tabs.find((t) => t.path === path);
      if (existing) {
        set({ activeId: existing.id });
        return;
      }
      useRecent.getState().add(path);
      const id = `tab-${nextId++}`;
      const options: OpenOptions = {};
      set((s) => ({
        tabs: [...s.tabs, { id, title: baseName(path), path, options, status: "loading" }],
        activeId: id,
      }));
      await load(id, path, options);
    },
    openPaths: async (paths) => {
      await Promise.all(paths.map((p) => get().openPath(p)));
      const last = paths.at(-1);
      const tab = last && get().tabs.find((t) => t.path === last);
      if (tab) set({ activeId: tab.id });
    },
    cycle: (step) => {
      const { tabs, activeId } = get();
      if (tabs.length === 0) return;
      const i = tabs.findIndex((t) => t.id === activeId);
      const next = tabs[(i + step + tabs.length) % tabs.length];
      if (next) set({ activeId: next.id });
    },
    reopen: async (id, options) => {
      const tab = find(id);
      if (!tab) return;
      release(tab);
      // New import settings can change the columns, so filters start over.
      patch(id, {
        info: tab.info ? { ...tab.info, dataset: null } : tab.info,
        view: undefined,
        viewState: undefined,
        layout: undefined,
        viewHistory: undefined,
        recipeState: waitingRecipe(tab),
      });
      await load(id, tab.path, options);
    },
    reload: async (id) => {
      const tab = find(id);
      if (!tab) return;
      release(tab);
      patch(id, {
        info: tab.info ? { ...tab.info, dataset: null } : tab.info,
        viewState: tab.view ? { status: "waiting", requestId: "" } : undefined,
        recipeState: waitingRecipe(tab),
      });
      // A new options object: `load` tells a newer load by identity.
      await load(id, tab.path, { ...tab.options });
    },
    cancelImport: async (id) => {
      const job = find(id)?.import;
      if (job?.status === "running") await cancelImport(job.jobId);
    },
    readDirect: async (id) => {
      const tab = find(id);
      if (!tab?.info) return;
      try {
        const dataset = await openDirect(tab.path, tab.options);
        const t = find(id);
        if (!t?.info) return;
        patch(id, {
          info: { ...t.info, dataset },
          import: { jobId: "direct", status: "done", percent: 100, elapsedMs: 0 },
        });
        void refresh(id);
      } catch (err) {
        patch(id, {
          import: {
            jobId: "direct",
            status: "error",
            percent: null,
            elapsedMs: 0,
            error: err instanceof Error ? err.message : String(err),
          },
        });
      }
    },
    applyProgress: (p) =>
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.import?.jobId === p.jobId && t.import.status === "running"
            ? { ...t, import: { ...t.import, percent: p.percent, elapsedMs: p.elapsedMs } }
            : t,
        ),
      })),
    applyViewReady: (ready) =>
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.viewState?.dataset?.id === ready.datasetId
            ? { ...t, viewState: { ...t.viewState, sorting: false, fullMs: ready.elapsedMs } }
            : t,
        ),
      })),
    setLayout: (id, layout) => {
      remember(id, { view: find(id)?.view, layout });
      patch(id, { layout });
    },
    setSqlName: (id, sqlName) => patch(id, { sqlName }),
    setMode: (id, mode) => patch(id, { mode }),
    setChart: (id, chart) => patch(id, { chart }),
    setRecipe: async (id, recipe) => {
      const tab = find(id);
      if (!tab) return;
      const h = tab.recipeHistory ?? { past: [], future: [] };
      patch(id, { undoFirst: "recipe" });
      await changeRecipe(id, recipe, {
        past: [...h.past, tab.recipe ?? []].slice(-MAX_HISTORY),
        future: [],
      });
    },
    editCells: async (id, cells) => {
      const tab = find(id);
      if (!tab || cells.length === 0) return;
      await get().setRecipe(id, addCellEdits(tab.recipe ?? [], tab.editKey, cells));
    },
    addEdit: async (id, step) => {
      const tab = find(id);
      if (!tab) return;
      await get().setRecipe(id, [...(tab.recipe ?? []), step]);
    },
    discardEdits: async (id) => {
      const tab = find(id);
      if (!tab) return;
      await get().setRecipe(id, withoutEdits(tab.recipe ?? []));
    },
    setEditKey: (id, editKey) => patch(id, { editKey }),
    undoRecipe: async (id) => {
      const tab = find(id);
      const h = tab?.recipeHistory;
      const prev = h?.past.at(-1);
      if (!tab || !h || !prev) return;
      await changeRecipe(id, prev, {
        past: h.past.slice(0, -1),
        future: [tab.recipe ?? [], ...h.future],
      });
    },
    redoRecipe: async (id) => {
      const tab = find(id);
      const h = tab?.recipeHistory;
      const next = h?.future[0];
      if (!tab || !h || !next) return;
      await changeRecipe(id, next, {
        past: [...h.past, tab.recipe ?? []],
        future: h.future.slice(1),
      });
    },
    setRecipeOpen: (id, recipeOpen) =>
      patch(id, recipeOpen ? { recipeOpen, qualityOpen: false } : { recipeOpen }),
    setQualityOpen: (id, qualityOpen) =>
      patch(id, qualityOpen ? { qualityOpen, recipeOpen: false } : { qualityOpen }),
    openResult: ({ dataset, preview, sql, title: name }) => {
      const id = `tab-${nextId++}`;
      const title = name ?? `Result ${nextResult++}`;
      const info: SourceInfo = {
        path: "",
        fileName: title,
        sizeBytes: 0,
        format: "sql",
        compression: "none",
        sniffed: null,
        excel: null,
        columns: describeColumns(preview).map((c) => ({ name: c.name, type: c.type })),
        // "Copy view as SQL" reads from the query itself.
        readerSql: `(\n${sql}\n)`,
        dataset,
      };
      set((s) => ({
        tabs: [...s.tabs, { id, title, path: "", options: {}, status: "ready", info, preview }],
        activeId: id,
      }));
      return id;
    },
    openCompare: ({ compare, preview, sql }) => {
      const id = `tab-${nextId++}`;
      const title = `${compare.left} ↔ ${compare.right}`;
      const info: SourceInfo = {
        path: "",
        fileName: title,
        sizeBytes: 0,
        format: "sql",
        compression: "none",
        sniffed: null,
        excel: null,
        columns: compare.columns,
        // "Copy view as SQL" reads both files (none when unknown).
        readerSql: sql ? `(\n${sql.replace(/;\s*$/, "")}\n)` : "",
        dataset: compare.dataset,
      };
      set((s) => ({
        tabs: [
          ...s.tabs,
          { id, title, path: "", options: {}, status: "ready", info, preview, compare },
        ],
        activeId: id,
      }));
      return id;
    },
    setView: async (id, view) => {
      const tab = find(id);
      if (!tab) return;
      const next = isIdentity(view) ? undefined : view;
      remember(id, { view: next, layout: tab.layout });
      patch(id, { view: next });
      await applyView(id);
    },
    cancelView: (id) => {
      const tab = find(id);
      const r = tab?.recipeState;
      if (tab && r?.status === "running") {
        // Back to the cleaning on screen (and the view over it).
        void cancelQuery(r.requestId).catch(() => {});
        const vs = tab.viewState;
        if (vs?.status === "running") {
          void cancelQuery(vs.requestId).catch(() => {});
          patch(id, {
            view: vs.dataset ? vs.spec : undefined,
            viewState: vs.dataset
              ? { ...vs, status: "done", requestId: `${vs.requestId}:cancelled` }
              : undefined,
          });
        }
        patch(id, {
          recipe: r.outcome ? r.steps : undefined,
          recipeState: r.outcome
            ? { ...r, status: "done", requestId: `${r.requestId}:cancelled` }
            : undefined,
        });
        return;
      }
      const vs = tab?.viewState;
      if (!tab || !vs) return;
      if (vs.status === "running") {
        void cancelQuery(vs.requestId).catch(() => {});
        patch(id, {
          view: vs.dataset ? vs.spec : undefined,
          // A new request id: the cancelled request's result is ignored.
          viewState: vs.dataset
            ? { ...vs, status: "done", requestId: `${vs.requestId}:cancelled` }
            : undefined,
        });
      } else if (vs.sorting) {
        void get().setView(id, { ...tab.view, sort: [] });
      }
    },
    restore: async (saved, active) => {
      for (const tab of get().tabs) release(tab);
      const tabs: Tab[] = saved.map((t) => ({
        id: `tab-${nextId++}`,
        title: baseName(t.path),
        path: t.path,
        options: t.options ?? {},
        status: "loading",
        view: t.view,
        viewState: t.view ? { status: "waiting", requestId: "" } : undefined,
        layout: t.layout,
        recipe: t.recipe?.length ? t.recipe : undefined,
        recipeState: hasEffect(t.recipe) ? { status: "waiting", requestId: "" } : undefined,
        chart: t.chart,
        mode: t.mode,
        sqlName: t.sqlName,
        recipeOpen: t.recipeOpen,
        qualityOpen: t.qualityOpen,
        editKey: t.editKey,
      }));
      set({ tabs, activeId: tabs[active ?? 0]?.id ?? tabs.at(-1)?.id ?? null });
      await Promise.all(tabs.map((t) => load(t.id, t.path, t.options)));
    },
    undoView: (id) => stepView(id, true),
    redoView: (id) => stepView(id, false),
    markOnDisk: (path, stamp, missing = false) =>
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.path === path && t.status === "ready"
            ? { ...t, onDisk: { status: missing ? "missing" : "changed", stamp } }
            : t,
        ),
      })),
    ignoreOnDisk: (id) => {
      const tab = find(id);
      if (!tab?.onDisk) return;
      patch(id, { onDisk: undefined, ignoredStamp: tab.onDisk.stamp ?? undefined });
    },
    close: (id) => {
      const tab = find(id);
      if (tab) release(tab);
      set((s) => {
        const index = s.tabs.findIndex((t) => t.id === id);
        const tabs = s.tabs.filter((t) => t.id !== id);
        const activeId =
          s.activeId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : s.activeId;
        return { tabs, activeId };
      });
    },
  };
});

/** Only column widths differ (a resize). */
function widthsOnly(a: ViewSnapshot, b: ViewSnapshot): boolean {
  if (JSON.stringify(a.view ?? {}) !== JSON.stringify(b.view ?? {})) return false;
  if (!a.layout || !b.layout) return false;
  return (
    JSON.stringify({ ...a.layout, widths: {} }) === JSON.stringify({ ...b.layout, widths: {} })
  );
}

function sameSnapshot(a: ViewSnapshot, b: ViewSnapshot): boolean {
  return (
    JSON.stringify(a.view ?? {}) === JSON.stringify(b.view ?? {}) &&
    JSON.stringify(a.layout ?? null) === JSON.stringify(b.layout ?? null)
  );
}

/** What differs between two snapshots, in words ("the sort"). */
export function describeChange(a: ViewSnapshot, b: ViewSnapshot): string {
  const va = a.view ?? {};
  const vb = b.view ?? {};
  const same = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  const parts: string[] = [];
  if (!same(va.filters?.length ? va.filters : null, vb.filters?.length ? vb.filters : null))
    parts.push("the filters");
  if (!same(va.sort?.length ? va.sort : null, vb.sort?.length ? vb.sort : null))
    parts.push("the sort");
  if (!same(va.search || null, vb.search || null)) parts.push("the search");
  if (!same(a.layout, b.layout) || !same(va.columns, vb.columns)) parts.push("the columns");
  if (parts.length === 0) return "the view";
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
