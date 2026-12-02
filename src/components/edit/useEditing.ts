import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ColumnInfo } from "../../lib/arrow";
import { tableName } from "../../lib/copyAs";
import {
  MAX_EDIT_VALUES,
  checkValue,
  editCounts,
  editedCells,
  editsCsv,
  editsSql,
  hasEdits,
  rowShape,
  typable,
} from "../../lib/edits";
import { fileBase } from "../../lib/exporting";
import { formatCount, plural } from "../../lib/format";
import { modKey } from "../../lib/platform";
import { hasEffect, saveEdits, type CellEdit } from "../../lib/recipe";
import { isUrl } from "../../lib/remote";
import {
  isIdentity,
  keyCheck,
  rowRefs,
  type KeyCheck,
  type RowRef,
  type ViewSpec,
} from "../../lib/view";
import { baseOf, useTabs, type Tab } from "../../stores/tabs";
import type { GridEditing, SelectedRanges } from "../grid/DataGrid";
import type { RowSource } from "../grid/rowSource";

/** Visible rows looked up at once for the edit marks. */
const MARK_ROWS = 400;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The files open in DataLiq: never written over. */
export function openedFiles(): string[] {
  return useTabs
    .getState()
    .tabs.map((t) => t.path)
    .filter((p) => p && !isUrl(p));
}

/** Rows of `[start, end)` ranges, in order, as one list of ranges. */
function rangeRows(ranges: [number, number][], rowCount: number): [number, number][] {
  return ranges
    .map(([a, b]) => [Math.max(0, a), Math.min(b, rowCount)] as [number, number])
    .filter(([a, b]) => b > a);
}

interface Options {
  tab: Tab;
  source: RowSource | null;
  /** The tab's columns (cleaned rows, or the file). */
  columns: ColumnInfo[];
  /** The grid is what the tab shows (not a chart or graph). */
  gridShown: boolean;
  notice: (text: string) => void;
}

/**
 * Editing a tab's values in the grid. Each edit names its row by position
 * among the rows the tab reads (or by the key column's value), found for
 * the view row the user edited, and becomes a cleaning step: the file is
 * never changed, and the edited rows are saved as a new file.
 */
export function useEditing({ tab, source, columns, gridShown, notice }: Options) {
  const base = baseOf(tab);
  const baseId = base.dataset?.id;
  const recipe = tab.recipe;
  const editKey = tab.editKey;
  // The view the grid shows (its rows are those of this spec).
  const shownSpec: ViewSpec = useMemo(
    () => (tab.viewState?.dataset ? (tab.viewState.spec ?? {}) : {}),
    [tab.viewState],
  );
  const kinds = useMemo(() => new Map(columns.map((c) => [c.name, c.kind])), [columns]);

  // Editing is possible on the full data of a file (not a SQL result or a
  // comparison), when the rows on screen are those the next edit applies
  // to: no step failing, and no change that moves rows still being applied.
  const failing =
    tab.recipeState?.status === "error" || !!tab.recipeState?.outcome?.steps.some((s) => s.error);
  const shownSteps = hasEffect(recipe) ? tab.recipeState?.steps : recipe;
  const stable = rowShape(shownSteps) === rowShape(recipe);
  const canEditTab =
    tab.status === "ready" &&
    !!baseId &&
    !!source &&
    gridShown &&
    !tab.compare &&
    tab.info?.format !== "sql";
  const blocked = !canEditTab
    ? "This tab can't be edited."
    : failing
      ? "A cleaning step fails: fix or undo it before editing."
      : !stable
        ? "Wait a moment: the last change is still being applied."
        : null;

  const editCellsInStore = useTabs((s) => s.editCells);
  const addEdit = useTabs((s) => s.addEdit);

  // Values typed but not applied yet, shown meanwhile (for this source).
  const [pending, setPending] = useState<{
    source: RowSource | null;
    map: Map<string, string | null>;
  }>({ source: null, map: new Map() });
  const shownPending = pending.source === source ? pending.map : undefined;

  /** The rows `[start, end)` of the view as rows of the data. */
  const refsOf = useCallback(
    async (start: number, end: number, cols: string[]): Promise<RowRef[]> => {
      if (!baseId) throw new Error("The data isn't ready yet.");
      return rowRefs(baseId, shownSpec, start, end, cols, editKey);
    },
    [baseId, shownSpec, editKey],
  );

  /** Cell edits from view rows; rows without a key value are skipped (and said). */
  const toEdits = useCallback(
    (
      cells: { row: number; column: string; value: string | null }[],
      start: number,
      refs: RowRef[],
      cols: string[],
    ): CellEdit[] => {
      const out: CellEdit[] = [];
      let noKey = 0;
      for (const c of cells) {
        const ref = refs[c.row - start];
        if (!ref) continue;
        const old = ref.values[cols.indexOf(c.column)] ?? null;
        if (editKey) {
          if (ref.key == null) {
            noKey++;
            continue;
          }
          out.push({ key: ref.key, column: c.column, value: c.value, old });
        } else out.push({ row: ref.row, column: c.column, value: c.value, old });
      }
      if (noKey)
        notice(
          `${plural(noKey, "row")} with no ${editKey} weren't changed: choose “Row number” to edit them`,
        );
      return out;
    },
    [editKey, notice],
  );

  const commit = useCallback(
    async (cells: { row: number; column: string; value: string | null }[]) => {
      if (blocked) {
        notice(blocked);
        return;
      }
      if (cells.length > MAX_EDIT_VALUES) {
        notice(
          `Change at most ${formatCount(MAX_EDIT_VALUES)} values at once; use Set values for a whole column`,
        );
        return;
      }
      const start = Math.min(...cells.map((c) => c.row));
      const end = Math.max(...cells.map((c) => c.row)) + 1;
      if (end - start > MAX_EDIT_VALUES) {
        notice("Those rows are too far apart to change at once");
        return;
      }
      const cols = [...new Set(cells.map((c) => c.column))];
      const keys = cells.map((c) => `${c.row}\u0000${c.column}`);
      setPending((p) => {
        const map = new Map(p.source === source ? p.map : []);
        cells.forEach((c, i) => map.set(keys[i]!, c.value));
        return { source, map };
      });
      try {
        const refs = await refsOf(start, end, cols);
        const edits = toEdits(cells, start, refs, cols);
        await editCellsInStore(tab.id, edits);
      } catch (e) {
        setPending((p) => {
          const map = new Map(p.map);
          keys.forEach((k) => map.delete(k));
          return { ...p, map };
        });
        notice(`Couldn't change the value: ${errorText(e)}`);
      }
    },
    [blocked, notice, source, refsOf, toEdits, editCellsInStore, tab.id],
  );

  /** Every cell of a selection set to `value` (null: emptied). */
  const fill = useCallback(
    async (sel: SelectedRanges, value: string | null) => {
      if (blocked) {
        notice(blocked);
        return;
      }
      if (!source) return;
      const cols = sel.columns.filter((c) => typable(kinds.get(c) ?? "other") && c !== editKey);
      if (cols.length === 0) {
        notice("These columns can't be typed into");
        return;
      }
      const ranges = rangeRows(sel.rows, source.rowCount);
      const rows = ranges.reduce((n, [a, b]) => n + b - a, 0);
      if (rows * cols.length > MAX_EDIT_VALUES) {
        notice(
          `That is ${formatCount(rows * cols.length)} values: use Set values to change a whole column`,
        );
        return;
      }
      try {
        const edits: CellEdit[] = [];
        for (const [a, b] of ranges) {
          const refs = await refsOf(a, b, cols);
          const cells = [];
          for (let r = a; r < b; r++)
            for (const column of cols) cells.push({ row: r, column, value });
          edits.push(...toEdits(cells, a, refs, cols));
        }
        await editCellsInStore(tab.id, edits);
      } catch (e) {
        notice(`Couldn't change the values: ${errorText(e)}`);
      }
    },
    [blocked, notice, source, kinds, editKey, refsOf, toEdits, editCellsInStore, tab.id],
  );

  const deleteRows = useCallback(
    async (sel: SelectedRanges) => {
      if (blocked) {
        notice(blocked);
        return;
      }
      if (!source) return;
      const ranges = rangeRows(sel.rows, source.rowCount);
      const rows = ranges.reduce((n, [a, b]) => n + b - a, 0);
      if (rows > MAX_EDIT_VALUES) {
        notice(
          `Delete at most ${formatCount(MAX_EDIT_VALUES)} rows at once; use Remove rows for more`,
        );
        return;
      }
      try {
        const found: RowRef[] = [];
        for (const [a, b] of ranges) found.push(...(await refsOf(a, b, [])));
        if (editKey) {
          const keys = [...new Set(found.map((r) => r.key).filter((k): k is string => k != null))];
          const missing = found.length - found.filter((r) => r.key != null).length;
          if (missing) notice(`${plural(missing, "row")} with no ${editKey} stay`);
          if (keys.length) await addEdit(tab.id, { op: "deleteRows", key: editKey, keys });
        } else {
          const list = [...new Set(found.map((r) => r.row))].sort((x, y) => x - y);
          if (list.length) await addEdit(tab.id, { op: "deleteRows", rows: list });
        }
        notice(`Deleted ${plural(found.length, "row")} (undo with ${modKey}+Z)`);
      } catch (e) {
        notice(`Couldn't delete the rows: ${errorText(e)}`);
      }
    },
    [blocked, notice, source, refsOf, editKey, addEdit, tab.id],
  );

  // The edit marks: the visible rows' positions (and keys), when the view
  // isn't the data's own order or edits find rows by key.
  const marks = useMemo(() => editedCells(recipe, editKey), [recipe, editKey]);
  const anyMarks = marks.byRow.size > 0 || marks.byKey.size > 0;
  const direct = isIdentity(shownSpec) && marks.byKey.size === 0;
  const [visible, setVisible] = useState<{ first: number; count: number }>({ first: 0, count: 50 });
  const onVisibleRows = useCallback(
    (first: number, count: number) =>
      setVisible((v) => (v.first === first && v.count === count ? v : { first, count })),
    [],
  );
  const [visibleRefs, setVisibleRefs] = useState<{
    source: RowSource | null;
    start: number;
    refs: RowRef[];
  } | null>(null);
  const lookup = useRef(0);
  useEffect(() => {
    if (!anyMarks || direct || !baseId || !source || blocked) return;
    const n = ++lookup.current;
    const start = Math.max(0, visible.first - 20);
    const end = Math.min(
      source.rowCount,
      start + Math.max(visible.count + 40, 60),
      start + MARK_ROWS,
    );
    const timer = setTimeout(() => {
      refsOf(start, end, [])
        .then((refs) => n === lookup.current && setVisibleRefs({ source, start, refs }))
        .catch(() => {});
    }, 120);
    return () => clearTimeout(timer);
  }, [anyMarks, direct, baseId, source, blocked, visible, refsOf]);

  const edited = useMemo<GridEditing["edited"]>(() => {
    const typed = shownPending;
    if (!anyMarks && !typed?.size) return undefined;
    const refs = visibleRefs?.source === source ? visibleRefs : null;
    return (row, column) => {
      if (typed?.has(`${row}\u0000${column}`)) return true;
      if (direct) return marks.byRow.get(row)?.has(column) ?? false;
      const ref = refs?.refs[row - refs.start];
      if (!ref) return false;
      return (
        (marks.byRow.get(ref.row)?.has(column) ?? false) ||
        (ref.key != null && (marks.byKey.get(ref.key)?.has(column) ?? false))
      );
    };
  }, [anyMarks, shownPending, visibleRefs, source, direct, marks]);

  // The grid's editing callbacks stay the same object while what they show
  // stays the same (the grid redraws, and rebuilds its accessible mirror,
  // when it changes); the actions always run the latest commit and fill.
  const latest = useRef({ commit, fill });
  useEffect(() => {
    latest.current = { commit, fill };
  });
  const edit = useMemo<GridEditing | undefined>(() => {
    if (!canEditTab) return undefined;
    return {
      canEdit: (column) => !blocked && column !== editKey && typable(kinds.get(column) ?? "other"),
      onCellsEdited: (cells) => void latest.current.commit(cells),
      onClear: (sel) => void latest.current.fill(sel, null),
      check: (column, text) => checkValue(text, kinds.get(column) ?? "text"),
      onInvalid: notice,
      pending: shownPending,
      edited,
    };
  }, [canEditTab, blocked, editKey, kinds, notice, shownPending, edited]);

  // The key edits find rows by: how well it names them.
  const [keyInfo, setKeyInfo] = useState<{ key: string; base: string; check: KeyCheck } | null>(
    null,
  );
  useEffect(() => {
    if (!editKey || !baseId) return;
    let alive = true;
    keyCheck(baseId, editKey)
      .then((check) => alive && setKeyInfo({ key: editKey, base: baseId, check }))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [editKey, baseId]);

  /** Saves the edits as a SQL script or a CSV list of changes. */
  const saveFix = useCallback(
    async (format: "sql" | "csv") => {
      const steps = recipe ?? [];
      const { save } = await import("@tauri-apps/plugin-dialog");
      const path = await save({
        defaultPath: `${fileBase(tab.title, "data")}-edits.${format}`,
        filters: [
          format === "sql"
            ? { name: "SQL script", extensions: ["sql"] }
            : { name: "CSV list of changes", extensions: ["csv"] },
        ],
      });
      if (!path) return;
      const text =
        format === "sql"
          ? editsSql(steps, tab.sqlName ?? tableName(tab.title), tab.title)
          : editsCsv(steps);
      try {
        await saveEdits(path, text, openedFiles());
        notice(`Saved the edits as ${format === "sql" ? "SQL" : "a CSV list"}`);
      } catch (e) {
        notice(`Couldn't save the edits: ${errorText(e)}`);
      }
    },
    [recipe, tab.title, tab.sqlName, notice],
  );

  return {
    edit,
    blocked,
    /** Rows seen in the grid, for the marks. */
    onVisibleRows,
    fill,
    deleteRows,
    saveFix,
    counts: editCounts(recipe),
    hasEdits: hasEdits(recipe),
    keyInfo: keyInfo && keyInfo.key === editKey && keyInfo.base === baseId ? keyInfo.check : null,
    /** Columns that can be the key (not nested ones). */
    keyColumns: columns.filter((c) => typable(c.kind)).map((c) => c.name),
  };
}
