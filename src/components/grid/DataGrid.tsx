import "@glideapps/glide-data-grid/dist/index.css";
import {
  CompactSelection,
  DataEditor,
  GridCellKind,
  GridColumnIcon,
  type DrawCellCallback,
  type DrawHeaderCallback,
  type DataEditorRef,
  type EditListItem,
  type GridCell,
  type GridColumn,
  type GridSelection,
  type Item,
  type Rectangle,
} from "@glideapps/glide-data-grid";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ColumnKind } from "../../lib/arrow";
import {
  fitWidth,
  label,
  move,
  pinnedCount,
  reconcile,
  setWidth,
  visible as visibleColumns,
  type ColumnLayout,
} from "../../lib/layout";
import { sortMark, type Bin, type SortKey } from "../../lib/view";
import { toRanges } from "../../lib/exporting";
import { useAppliedTheme } from "../../stores/appliedTheme";
import { initialWidth, toGridCell, type CellStyle } from "./cells";
import {
  chartColor,
  gridTheme,
  matchColor,
  nullColor,
  fillColor,
  rowHeight,
  ruleColors,
  tintColors,
  type CellTint,
} from "./gridTheme";
import { CHART_HEIGHT, paintHistogram } from "./headerChart";
import { paintMatches } from "./highlight";
import { NOT_LOADED, type RowSource } from "./rowSource";
import { cellFill } from "../../lib/cellFormat";
import { scrollToRow } from "./scrollToRow";

const ICONS: Partial<Record<ColumnKind, GridColumnIcon>> = {
  integer: GridColumnIcon.HeaderNumber,
  number: GridColumnIcon.HeaderNumber,
  text: GridColumnIcon.HeaderString,
  boolean: GridColumnIcon.HeaderBoolean,
  date: GridColumnIcon.HeaderDate,
  timestamp: GridColumnIcon.HeaderDate,
  time: GridColumnIcon.HeaderTime,
  json: GridColumnIcon.HeaderCode,
  binary: GridColumnIcon.HeaderCode,
};

/** Editing values in the grid; rows are the view's (0-based). */
export interface GridEditing {
  /** Whether values can be typed into a column. */
  canEdit: (column: string) => boolean;
  /** Values typed, pasted or filled in (null: empty). */
  onCellsEdited: (cells: { row: number; column: string; value: string | null }[]) => void;
  /** Delete (or Backspace) on the selection: its cells emptied. */
  onClear: (selection: SelectedRanges) => void;
  /** A quick check of typed text: a sentence when it doesn't fit. */
  check?: (column: string, text: string) => string | null;
  /** Told (with the reason) when typed text is refused by `check`. */
  onInvalid?: (message: string) => void;
  /** Values typed but not applied yet (`row\u0000column` → text), shown meanwhile. */
  pending?: ReadonlyMap<string, string | null>;
  /** Cells changed by edits, marked in a corner. */
  edited?: (row: number, column: string) => boolean;
}

export interface DataGridHandle {
  /** Scrolls so `row` (0-based) is visible and selects its first cell. */
  scrollToRow(row: number): void;
  /** Sets a column's width to fit its header and the rows on screen. */
  autoFit(column: string): void;
  /**
   * The selected cells: shown columns in display order and row indices in
   * order, at most `maxRows + 1` of them (so callers can tell there are more).
   * Selected rows take every shown column; selected columns every row.
   * Null when nothing is selected.
   */
  selected(maxRows: number): SelectedCells | null;
  /**
   * The same selection as row ranges (`[start, end)`), for any number of
   * rows; for export.
   */
  selection(): SelectedRanges | null;
  /** Opens the editor on a cell (as Enter would). */
  editCell(row: number, column: string): void;
}

export interface SelectedRanges {
  columns: string[];
  rows: [number, number][];
}

export interface SelectedCells {
  columns: string[];
  rows: number[];
}

/** Up to `max` indices of a selection, in order. */
function take(sel: Iterable<number>, max: number): number[] {
  const out: number[] = [];
  for (const i of sel) {
    if (out.length >= max) break;
    out.push(i);
  }
  return out;
}

interface DataGridProps {
  source: RowSource;
  /** Called with the first visible row and the number of visible rows. */
  onVisibleRowsChange?: (first: number, count: number) => void;
  /** Called with the names of the columns in view (pinned ones too) when they change. */
  onVisibleColumnsChange?: (columns: string[]) => void;
  /** Column order, hidden/pinned columns, names and widths (all columns by default). */
  layout?: ColumnLayout;
  /** Resizing, auto-fit or dragging a header to a new place changes the layout. */
  onLayoutChange?: (layout: ColumnLayout) => void;
  /** Header menu (or right-click) on a column; `bounds` is in client coordinates. */
  onHeaderMenu?: (column: string, bounds: Rectangle) => void;
  /** Columns with an active filter, marked in the header. */
  filteredColumns?: ReadonlySet<string>;
  /** Current sort, shown as arrows in the headers. */
  sort?: SortKey[];
  /** Header clicked (outside its menu button); `add` = Shift held. */
  onHeaderClick?: (column: string, add: boolean) => void;
  /** Search text to highlight in text cells. */
  highlight?: string;
  /**
   * Right-click on a cell (`row` 0-based), at `point` in client coordinates.
   * The cell is selected first unless it is already part of the selection.
   */
  onCellMenu?: (column: string, row: number, point: { x: number; y: number }) => void;
  /**
   * Small histograms drawn under the header titles, by column name. Given
   * (even empty, while loading) makes the headers taller to fit them.
   */
  histograms?: ReadonlyMap<string, Bin[]>;
  /** A fill for some cells (a comparison's changed cells, added and removed rows). */
  cellTint?: (row: number, column: string) => CellTint | undefined;
  /** The selection (as in `selection()`) each time it changes; null when empty. */
  onSelectionChange?: (selection: SelectedRanges | null) => void;
  /** Editing values (absent: the grid is read-only). */
  edit?: GridEditing;
}

/** Width of Glide's header menu button (`menuButtonSize` in its source). */
const MENU_BUTTON_WIDTH = 30;

const HEADER_HEIGHT = 32;
/** Header height with room for a histogram under the title. */
const CHART_HEADER_HEIGHT = HEADER_HEIGHT + CHART_HEIGHT + 4;

const emptySelection: GridSelection = {
  columns: CompactSelection.empty(),
  rows: CompactSelection.empty(),
};

/**
 * Canvas data grid over a RowSource. It only asks for the visible rows; pages
 * arrive asynchronously and only the affected cells are redrawn.
 */
export const DataGrid = forwardRef<DataGridHandle, DataGridProps>(function DataGrid(
  {
    source,
    layout: layoutIn,
    onLayoutChange,
    onVisibleRowsChange,
    onVisibleColumnsChange,
    onHeaderMenu,
    filteredColumns,
    sort,
    onHeaderClick,
    highlight,
    histograms,
    onCellMenu,
    cellTint,
    onSelectionChange,
    edit,
  },
  ref,
) {
  const editor = useRef<DataEditorRef>(null);
  // The latest editing settings, read by Glide's callbacks. Glide rebuilds
  // its accessible cell mirror (and moves the focus to it) whenever those
  // callbacks change, which would take the focus from an open editor; so
  // they stay the same and a change of settings only redraws the cells.
  const editRef = useRef(edit);
  const editing = !!edit;
  const container = useRef<HTMLDivElement>(null);
  const visible = useRef<Rectangle>({ x: 0, y: 0, width: 0, height: 0 });
  const redrawWhenVisible = useRef(false);
  // Changes once the theme / density attributes are applied (CSS tokens).
  const themeVersion = useAppliedTheme((s) => s.version);
  const [fontsReady, setFontsReady] = useState(false);
  const [selection, setSelection] = useState<GridSelection>(emptySelection);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void document.fonts?.ready.then(() => alive && setFontsReady(true));
    return () => {
      alive = false;
    };
  }, []);

  // Recomputed when theme, density or fonts change; tokens come from CSS.
  const { theme, cellStyle, height } = useMemo(() => {
    void themeVersion;
    void fontsReady;
    const style: CellStyle = { nullColor: nullColor(), nullFont: "italic 12px" };
    return { theme: gridTheme(), cellStyle: style, height: rowHeight() };
  }, [themeVersion, fontsReady]);

  // The layout for this source's columns, and the source index of each
  // shown column (display order).
  const layout = useMemo(
    () =>
      reconcile(
        layoutIn,
        source.columns.map((c) => c.name),
      ),
    [layoutIn, source],
  );
  const shown = useMemo(() => {
    const index = new Map(source.columns.map((c, i) => [c.name, i]));
    return visibleColumns(layout)
      .map((name) => index.get(name))
      .filter((i): i is number => i !== undefined);
  }, [layout, source]);
  const nameAt = useCallback(
    (col: number) => source.columns[shown[col] ?? -1]?.name,
    [source, shown],
  );

  const columns: GridColumn[] = useMemo(
    () =>
      shown.map((i) => {
        const c = source.columns[i]!;
        const title = label(layout, c.name);
        return {
          id: c.name,
          title: sort?.length ? `${title} ${sortMark(sort, c.name)}`.trim() : title,
          icon: ICONS[c.kind] ?? GridColumnIcon.HeaderString,
          width: layout.widths[c.name] ?? initialWidth(title, c.kind),
          hasMenu: onHeaderMenu !== undefined,
          ...(filteredColumns?.has(c.name) && {
            themeOverride: { textHeader: theme.accentColor, bgIconHeader: theme.accentColor },
          }),
        };
      }),
    [source, shown, layout, onHeaderMenu, filteredColumns, theme, sort],
  );

  const tints = useMemo(() => {
    void themeVersion;
    return tintColors();
  }, [themeVersion]);
  const rules = useMemo(() => {
    void themeVersion;
    return ruleColors();
  }, [themeVersion]);
  const formats = layout.formats;
  const getCellContent = useCallback(
    ([col, row]: Item): GridCell => {
      const src = shown[col] ?? -1;
      const column = source.columns[src] ?? { kind: "other" as const, name: "" };
      const edit = editRef.current;
      const typed = edit?.pending?.get(`${row}\u0000${column.name}`);
      const value = typed !== undefined ? typed : source.getValue(row, src);
      const editable = !!edit && value !== NOT_LOADED && edit.canEdit(column.name);
      const shownCell = toGridCell(
        value,
        typed !== undefined && typed !== null ? "text" : column,
        cellStyle,
      );
      const cell = editable ? editableCell(shownCell, column.kind) : shownCell;
      const tint = cellTint?.(row, column.name);
      // A comparison's fills first, then conditional formatting.
      const fill = tint
        ? tints[tint]
        : value === NOT_LOADED
          ? undefined
          : (() => {
              const f = cellFill(formats?.[column.name], value, column);
              return f && fillColor(rules[f.color], f.strength);
            })();
      if (!fill) return cell;
      // On a fill, the faint "null" marker would be hard to read: plain text colour.
      const textDark = value === null && !tint ? { textDark: theme.textDark } : {};
      return { ...cell, themeOverride: { ...cell.themeOverride, bgCell: fill, ...textDark } };
    },
    [source, shown, cellStyle, cellTint, tints, formats, rules, theme],
  );

  // A new source (e.g. preview -> imported data) must load what is on screen
  // now: the grid does not report its visible region again if it is unchanged.
  useEffect(() => {
    const v = visible.current;
    source.ensure(v.y, v.y + Math.max(v.height, 50) + 1);
    setLoadError(null);
    return source.onError?.((message) => setLoadError(message));
  }, [source]);

  // Redraw only the visible cells of pages that just arrived.
  useEffect(() => {
    return source.subscribe((start, end) => {
      const v = visible.current;
      // Glide hasn't said what is on screen yet (e.g. just mounted after a
      // tab switch, with a fast page): redraw once it does.
      if (v.width === 0 || v.height === 0) {
        redrawWhenVisible.current = true;
        return;
      }
      const from = Math.max(start, v.y);
      const to = Math.min(end, v.y + v.height + 1);
      if (from >= to) return;
      const cells: { cell: Item }[] = [];
      for (let r = from; r < to; r++) {
        for (let c = v.x; c < Math.min(v.x + v.width + 1, shown.length); c++) {
          cells.push({ cell: [c, r] });
        }
      }
      editor.current?.updateCells(cells);
    });
  }, [source, shown]);

  const visibleColumnsKey = useRef("");
  const onVisibleRegionChanged = useCallback(
    (range: Rectangle) => {
      visible.current = range;
      source.ensure(range.y, range.y + range.height + 1);
      if (redrawWhenVisible.current && range.width > 0 && range.height > 0) {
        redrawWhenVisible.current = false;
        const cells: { cell: Item }[] = [];
        for (let r = range.y; r < Math.min(range.y + range.height + 1, source.rowCount); r++) {
          for (let c = range.x; c < Math.min(range.x + range.width + 1, shown.length); c++) {
            cells.push({ cell: [c, r] });
          }
        }
        editor.current?.updateCells(cells);
      }
      onVisibleRowsChange?.(range.y, range.height);
      if (onVisibleColumnsChange) {
        const names: string[] = [];
        const pinned = pinnedCount(layout);
        for (let c = 0; c < Math.min(pinned, shown.length); c++) names.push(nameAt(c)!);
        const end = Math.min(range.x + range.width + 1, shown.length);
        for (let c = Math.max(pinned, range.x); c < end; c++) names.push(nameAt(c)!);
        const key = names.join("\u0000");
        if (key !== visibleColumnsKey.current) {
          visibleColumnsKey.current = key;
          onVisibleColumnsChange(names);
        }
      }
    },
    [source, onVisibleRowsChange, onVisibleColumnsChange, shown.length, layout, nameAt],
  );

  // Search matches: painted behind the text of left-aligned text cells.
  const matchFill = useMemo(() => {
    void themeVersion;
    return matchColor();
  }, [themeVersion]);
  const marking = editing;
  const drawCell = useMemo<DrawCellCallback | undefined>(() => {
    if (!highlight && !marking) return undefined;
    return (args, drawContent) => {
      const { cell, ctx, rect, theme: t } = args;
      // Search covers text columns only, and never the null / "" markers.
      if (
        highlight &&
        cell.kind === GridCellKind.Text &&
        cell.copyData !== "" &&
        source.columns[shown[args.col] ?? -1]?.kind === "text"
      ) {
        paintMatches(ctx, cell.displayData, highlight, rect, {
          font: `${t.baseFontStyle} ${t.fontFamily}`,
          padding: t.cellHorizontalPadding,
          color: matchFill,
        });
      }
      drawContent();
      // An edited value: a small corner in the brand colour, as a
      // spreadsheet marks a note.
      const name = source.columns[shown[args.col] ?? -1]?.name;
      const edited = editRef.current?.edited;
      if (edited && name !== undefined && edited(args.row, name)) {
        const size = 7;
        ctx.save();
        ctx.fillStyle = t.accentColor;
        ctx.beginPath();
        ctx.moveTo(rect.x + rect.width - size, rect.y);
        ctx.lineTo(rect.x + rect.width, rect.y);
        ctx.lineTo(rect.x + rect.width, rect.y + size);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    };
  }, [highlight, matchFill, source, shown, marking]);

  // Header histograms: the title moves up and the bars fill the bottom.
  const headerHeight = histograms ? CHART_HEADER_HEIGHT : HEADER_HEIGHT;
  const barColor = useMemo(() => {
    void themeVersion;
    return chartColor();
  }, [themeVersion]);
  const drawHeader = useMemo<DrawHeaderCallback | undefined>(() => {
    if (!histograms) return undefined;
    return ({ ctx, column, rect, menuBounds }, drawContent) => {
      ctx.save();
      ctx.translate(0, -(CHART_HEIGHT + 4) / 2);
      drawContent();
      ctx.restore();
      const bins = histograms.get(column.id ?? column.title);
      if (!bins) return;
      const left = rect.x + 8;
      // Stop short of the menu button.
      const right = (column.hasMenu ? menuBounds.x : rect.x + rect.width) - 4;
      paintHistogram(
        ctx,
        bins,
        {
          x: left,
          y: rect.y + rect.height - CHART_HEIGHT - 4,
          width: right - left,
          height: CHART_HEIGHT,
        },
        barColor,
      );
    };
  }, [histograms, barColor]);

  // Glide doesn't redraw headers for a new drawHeader; damage them (row -1).
  useEffect(() => {
    if (histograms === undefined) return;
    editor.current?.updateCells(shown.map((_, c) => ({ cell: [c, -1] as Item })));
  }, [histograms, shown]);

  const getCellsForSelection = useCallback(
    (rect: Rectangle) => async () => {
      await source.load(rect.y, rect.y + rect.height);
      const rows: GridCell[][] = [];
      for (let r = rect.y; r < rect.y + rect.height; r++) {
        const row: GridCell[] = [];
        for (let c = rect.x; c < rect.x + rect.width; c++) row.push(getCellContent([c, r]));
        rows.push(row);
      }
      return rows;
    },
    [source, getCellContent],
  );

  /** A selection as column names and row ranges (selected rows take every shown column). */
  const rangesOf = useCallback(
    (sel: GridSelection): SelectedRanges | null => {
      const names = (cols: number[]) =>
        cols.map((c) => nameAt(c)).filter((n): n is string => n !== undefined);
      if (sel.rows.length > 0) {
        return { columns: names(shown.map((_, c) => c)), rows: toRanges(sel.rows) };
      }
      if (sel.columns.length > 0) {
        return { columns: names(sel.columns.toArray()), rows: [[0, source.rowCount]] };
      }
      const range = sel.current?.range;
      if (!range) return null;
      const cols = Array.from({ length: range.width }, (_, i) => range.x + i);
      return { columns: names(cols), rows: [[range.y, range.y + range.height]] };
    },
    [shown, nameAt, source],
  );

  // Editing handlers, stable while `edit` is: Glide rebuilds its accessible
  // cell mirror (200 ms after the last change) whenever its callbacks change.
  const onCellsEdited = useCallback(
    (items: readonly EditListItem[]) => {
      const edit = editRef.current;
      if (!edit) return false;
      const cells: { row: number; column: string; value: string | null }[] = [];
      for (const { location, value } of items) {
        const column = nameAt(location[0]);
        if (column === undefined || !edit.canEdit(column)) continue;
        const text =
          value.kind === GridCellKind.Boolean
            ? value.data == null
              ? null
              : String(value.data)
            : value.kind === GridCellKind.Text
              ? value.data
              : null;
        // A value that doesn't fit its column is refused, saying why.
        // (Checked here, not with Glide's validateCell: with one, Enter in
        // its editor no longer saves.)
        const problem = text ? edit.check?.(column, text) : null;
        if (problem) {
          edit.onInvalid?.(`“${text}” isn't a value for ${column}: ${problem}`);
          continue;
        }
        // An empty box empties the cell.
        cells.push({ row: location[1], column, value: text === "" ? null : text });
      }
      if (cells.length) edit.onCellsEdited(cells);
      return true;
    },
    [nameAt],
  );
  const onDelete = useCallback(
    (sel: GridSelection) => {
      const ranges = rangesOf(sel);
      if (editRef.current && ranges) editRef.current.onClear(ranges);
      // The edit is made (or refused) by the tab, not here.
      return false;
    },
    [rangesOf],
  );
  const keybindings = useMemo(
    () => ({ search: false, selectAll: true, copy: true, downFill: editing, rightFill: editing }),
    [editing],
  );
  // New settings (a value typed, a mark, a key): redraw what is on screen.
  useLayoutEffect(() => {
    editRef.current = edit;
    const v = visible.current;
    if (v.width === 0 || v.height === 0) return;
    const cells: { cell: Item }[] = [];
    for (let r = v.y; r < Math.min(v.y + v.height + 1, source.rowCount); r++)
      for (let c = v.x; c < Math.min(v.x + v.width + 1, shown.length); c++)
        cells.push({ cell: [c, r] });
    editor.current?.updateCells(cells);
  }, [edit, source, shown]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToRow(row: number) {
        const target = Math.max(0, Math.min(source.rowCount - 1, Math.floor(row)));
        const scroller = container.current?.querySelector<HTMLElement>(".dvn-scroller");
        if (scroller) scrollToRow(scroller, target, height, headerHeight, source.rowCount);
        // Select only once the jump has rendered: Glide scrolls to a newly
        // selected cell with a relative scroll that is wrong for huge tables,
        // but does nothing when the cell is already in view.
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            setSelection({
              ...emptySelection,
              current: {
                cell: [0, target],
                range: { x: 0, y: target, width: 1, height: 1 },
                rangeStack: [],
              },
            }),
          ),
        );
      },
      selected(maxRows: number): SelectedCells | null {
        const names = (cols: number[]) =>
          cols.map((c) => nameAt(c)).filter((n): n is string => n !== undefined);
        const all = shown.map((_, c) => c);
        if (selection.rows.length > 0) {
          return { columns: names(all), rows: take(selection.rows, maxRows + 1) };
        }
        if (selection.columns.length > 0) {
          const rows = Array.from({ length: Math.min(source.rowCount, maxRows + 1) }, (_, i) => i);
          return { columns: names(selection.columns.toArray()), rows };
        }
        const range = selection.current?.range;
        if (!range) return null;
        const cols = Array.from({ length: range.width }, (_, i) => range.x + i);
        const rows = Array.from(
          { length: Math.min(range.height, maxRows + 1) },
          (_, i) => range.y + i,
        );
        return { columns: names(cols), rows };
      },
      selection(): SelectedRanges | null {
        return rangesOf(selection);
      },
      editCell(row: number, column: string) {
        const col = shown.findIndex((i) => source.columns[i]?.name === column);
        if (col < 0) return;
        setSelection({
          ...emptySelection,
          current: {
            cell: [col, row],
            range: { x: col, y: row, width: 1, height: 1 },
            rangeStack: [],
          },
        });
        // Glide opens its editor on Enter once the cell is selected and focused.
        requestAnimationFrame(() => {
          editor.current?.focus();
          requestAnimationFrame(() => pressEnter());
        });
      },
      autoFit(column: string) {
        const src = source.columns.findIndex((c) => c.name === column);
        const col = source.columns[src];
        if (!col || !onLayoutChange) return;
        // Measure the header and the rows on screen (those are loaded).
        const ctx = document.createElement("canvas").getContext("2d");
        if (!ctx) return;
        const font = theme.fontFamily ?? "monospace";
        const measureWith = (f: string) => (s: string) => {
          ctx.font = f;
          return ctx.measureText(s).width;
        };
        const v = visible.current;
        const values: string[] = [];
        for (let r = v.y; r < Math.min(source.rowCount, v.y + Math.max(v.height, 50)); r++) {
          const cell = toGridCell(source.getValue(r, src), col, cellStyle);
          if (cell.kind === GridCellKind.Text || cell.kind === GridCellKind.Number)
            values.push(cell.displayData);
        }
        const title = `${label(layout, column)} ${sortMark(sort ?? [], column)}`.trim();
        const width = fitWidth(
          title,
          values,
          {
            header: measureWith(`${theme.headerFontStyle ?? "600 12px"} ${font}`),
            cell: measureWith(`${theme.baseFontStyle ?? "12px"} ${font}`),
          },
          // Type icon + gap, and the menu button.
          { padding: theme.cellHorizontalPadding ?? 8, headerExtra: 26 + MENU_BUTTON_WIDTH },
        );
        onLayoutChange(setWidth(layout, column, width));
      },
    }),
    [
      source,
      height,
      headerHeight,
      layout,
      onLayoutChange,
      theme,
      cellStyle,
      sort,
      selection,
      shown,
      nameAt,
      rangesOf,
    ],
  );

  useEffect(() => {
    onSelectionChange?.(rangesOf(selection));
  }, [selection, rangesOf, onSelectionChange]);

  const digits = String(source.rowCount).length;

  return (
    <div
      ref={container}
      className="relative min-h-0 flex-1"
      data-testid="data-grid"
      // F2 edits the selected cell, as in spreadsheets. (Not through Glide's
      // onKeyDown: with one, Enter in its editor no longer saves.)
      onKeyDownCapture={(e) => {
        if (!editing || e.key !== "F2") return;
        if ((e.target as Element | null)?.closest?.("#portal")) return;
        e.preventDefault();
        requestAnimationFrame(() => pressEnter());
      }}
    >
      {loadError && (
        <div
          role="alert"
          className="absolute right-3 bottom-3 z-10 max-w-md rounded-[var(--radius)] border border-border bg-bg px-3 py-2 text-[12px] text-fg-muted shadow-[0_4px_12px_rgb(0_0_0/0.08)]"
        >
          Some rows could not be loaded: {loadError}
        </div>
      )}
      <DataEditor
        ref={editor}
        width="100%"
        height="100%"
        columns={columns}
        rows={source.rowCount}
        getCellContent={getCellContent}
        onVisibleRegionChanged={onVisibleRegionChanged}
        getCellsForSelection={getCellsForSelection}
        gridSelection={selection}
        onGridSelectionChange={setSelection}
        onHeaderMenuClick={(col, bounds) => {
          const name = nameAt(col);
          if (name !== undefined) onHeaderMenu?.(name, bounds);
        }}
        onHeaderClicked={(col, e) => {
          if (!onHeaderClick) return;
          // The menu button has its own handler.
          if (onHeaderMenu && e.localEventX > e.bounds.width - MENU_BUTTON_WIDTH) return;
          e.preventDefault(); // sort instead of selecting the column
          // Glide selected the column on mouse down; a sort click shouldn't.
          setSelection(emptySelection);
          const name = nameAt(col);
          if (name !== undefined) onHeaderClick(name, e.shiftKey);
        }}
        onCellContextMenu={([col, row], e) => {
          if (!onCellMenu) return;
          e.preventDefault();
          const name = nameAt(col);
          if (name === undefined) return;
          const range = selection.current?.range;
          const inRange =
            range &&
            col >= range.x &&
            col < range.x + range.width &&
            row >= range.y &&
            row < range.y + range.height;
          if (!inRange && !selection.rows.hasIndex(row) && !selection.columns.hasIndex(col)) {
            setSelection({
              ...emptySelection,
              current: {
                cell: [col, row],
                range: { x: col, y: row, width: 1, height: 1 },
                rangeStack: [],
              },
            });
          }
          onCellMenu(name, row, { x: e.bounds.x + e.localEventX, y: e.bounds.y + e.localEventY });
        }}
        onHeaderContextMenu={(col, e) => {
          if (!onHeaderMenu) return;
          e.preventDefault();
          const name = nameAt(col);
          // Client coordinates, like the menu click.
          if (name !== undefined) onHeaderMenu(name, e.bounds);
        }}
        onColumnResize={(column, newSize) =>
          onLayoutChange?.(setWidth(layout, column.id ?? column.title, newSize))
        }
        onColumnMoved={
          onLayoutChange ? (from, to) => onLayoutChange(move(layout, from, to)) : undefined
        }
        drawCell={drawCell}
        drawHeader={drawHeader}
        rowMarkers="number"
        rowMarkerWidth={Math.max(40, digits * 8 + 20)}
        rowHeight={height}
        headerHeight={headerHeight}
        smoothScrollX
        smoothScrollY
        theme={theme}
        freezeColumns={pinnedCount(layout)}
        keybindings={keybindings}
        fillHandle={editing}
        onPaste={editing}
        onCellsEdited={editing ? onCellsEdited : undefined}
        onDelete={editing ? onDelete : undefined}
      />
    </div>
  );
});

/** Sends Enter to the focused grid, which opens its editor on the selected cell. */
function pressEnter() {
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }),
  );
}

/**
 * A cell values can be typed into: its exact text in the editor (numbers
 * as text, so long integers and decimals keep every digit), empty for
 * NULL; true/false as a checkbox.
 */
function editableCell(cell: GridCell, kind: ColumnKind): GridCell {
  switch (cell.kind) {
    case GridCellKind.Number:
      return {
        kind: GridCellKind.Text,
        data: cell.displayData ?? "",
        displayData: cell.displayData ?? "",
        copyData: cell.copyData,
        allowOverlay: true,
        readonly: false,
        contentAlign: "right",
      };
    case GridCellKind.Text:
      return {
        ...cell,
        allowOverlay: true,
        readonly: false,
        contentAlign:
          cell.contentAlign ?? (kind === "integer" || kind === "number" ? "right" : undefined),
      };
    case GridCellKind.Boolean:
      return { ...cell, readonly: false };
    default:
      return cell;
  }
}
