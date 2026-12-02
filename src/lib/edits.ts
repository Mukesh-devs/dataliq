import type { ColumnKind } from "./arrow";
import { describeStep, isEnabled, type CellEdit, type RecipeStep, type Step } from "./recipe";

/**
 * Editing values: typed-in cells, "Set values", deleted and added rows are
 * cleaning steps like the others (the file never changes; the edited rows
 * are saved as a new file). These helpers build and read those steps.
 */

export type EditStep = Extract<Step, { op: "editCells" | "setValues" | "deleteRows" | "addRows" }>;

const EDIT_OPS = new Set<Step["op"]>(["editCells", "setValues", "deleteRows", "addRows"]);

export const isEditStep = (s: Step): s is EditStep => EDIT_OPS.has(s.op);

/** Most values one change holds (mirrors MAX_TYPED_VALUES in Rust). */
export const MAX_EDIT_VALUES = 100_000;

/** Columns values can be typed into: not nested, binary or unknown ones. */
export const typable = (kind: ColumnKind) =>
  kind !== "json" && kind !== "binary" && kind !== "other";

/**
 * What decides where each row is: the steps that run, without typed-in
 * values (which never add, remove or move rows). Row positions found on
 * rows made by one recipe are good for another with the same shape.
 */
export function rowShape(steps: RecipeStep[] | undefined): string {
  return JSON.stringify((steps ?? []).filter((s) => isEnabled(s) && s.op !== "editCells"));
}

/** The cell an edit is for: its row (or key) and column. */
const cellId = (c: CellEdit) => `${c.key ?? ""}\u0000${c.row ?? ""}\u0000${c.column}`;

/**
 * Adds typed-in values to the recipe: into its last step when that is an
 * edit with the same key (so positions stay those of the rows on screen),
 * else as a new step. A cell edited again keeps its first old value; one
 * edited back to that value is no edit at all.
 */
export function addCellEdits(
  steps: RecipeStep[],
  key: string | undefined,
  cells: CellEdit[],
): RecipeStep[] {
  const last = steps.at(-1);
  const merging = last?.op === "editCells" && isEnabled(last) && (last.key ?? undefined) === key;
  const list = merging ? [...last.cells] : [];
  const at = new Map(list.map((c, i) => [cellId(c), i]));
  for (const cell of cells) {
    const id = cellId(cell);
    const i = at.get(id);
    if (i === undefined) {
      if (cell.value === (cell.old ?? null)) continue;
      at.set(id, list.length);
      list.push(cell);
      continue;
    }
    const before = list[i]!;
    list[i] = { ...cell, old: before.old };
  }
  const kept = list.filter((c) => c.value !== (c.old ?? null));
  const step: RecipeStep = key
    ? { op: "editCells", key, cells: kept }
    : { op: "editCells", cells: kept };
  const rest = merging ? steps.slice(0, -1) : steps;
  return kept.length ? [...rest, step] : rest;
}

export interface EditCounts {
  /** Typed-in values. */
  values: number;
  deleted: number;
  added: number;
  /** "Set values" steps. */
  sets: number;
}

/** What the recipe's edit steps change (steps turned off don't count). */
export function editCounts(steps: RecipeStep[] | undefined): EditCounts {
  const n: EditCounts = { values: 0, deleted: 0, added: 0, sets: 0 };
  for (const s of steps ?? []) {
    if (!isEnabled(s)) continue;
    if (s.op === "editCells") n.values += s.cells.length;
    else if (s.op === "deleteRows") n.deleted += (s.key ? s.keys : s.rows)?.length ?? 0;
    else if (s.op === "addRows") n.added += s.rows.length;
    else if (s.op === "setValues") n.sets += 1;
  }
  return n;
}

export const hasEdits = (steps: RecipeStep[] | undefined) =>
  (steps ?? []).some((s) => isEnabled(s) && isEditStep(s));

/** "12 values, 2 rows deleted" */
export function describeCounts(n: EditCounts): string {
  const parts: string[] = [];
  const count = (k: number, one: string, many: string) =>
    `${k.toLocaleString("en-US")} ${k === 1 ? one : many}`;
  if (n.values) parts.push(count(n.values, "value", "values"));
  if (n.sets) parts.push(count(n.sets, "column set", "columns set"));
  if (n.deleted) parts.push(count(n.deleted, "row deleted", "rows deleted"));
  if (n.added) parts.push(count(n.added, "row added", "rows added"));
  return parts.join(", ");
}

/** The recipe without its edit steps (its cleaning steps stay). */
export const withoutEdits = (steps: RecipeStep[]) => steps.filter((s) => !isEditStep(s));

/**
 * The edited cells to mark on screen: by row position (the last step's
 * edits, whose positions are those of the rows shown) and by key value
 * (any step that finds its rows by `key`).
 */
export function editedCells(
  steps: RecipeStep[] | undefined,
  key: string | undefined,
): { byRow: Map<number, Set<string>>; byKey: Map<string, Set<string>> } {
  const byRow = new Map<number, Set<string>>();
  const byKey = new Map<string, Set<string>>();
  const add = <K>(map: Map<K, Set<string>>, k: K, column: string) => {
    let set = map.get(k);
    if (!set) map.set(k, (set = new Set()));
    set.add(column);
  };
  const list = (steps ?? []).filter(isEnabled);
  list.forEach((s, i) => {
    if (s.op !== "editCells") return;
    for (const c of s.cells) {
      if (s.key) {
        if (s.key === key && c.key !== undefined) add(byKey, c.key, c.column);
      } else if (i === list.length - 1 && c.row !== undefined) add(byRow, c.row, c.column);
    }
  });
  return { byRow, byKey };
}

/**
 * Checks text typed into a cell of a `kind` column, for a quick answer
 * while typing (DuckDB checks again when the edit is applied). Null when
 * it fits; empty text is always fine (it empties the cell).
 */
export function checkValue(text: string, kind: ColumnKind): string | null {
  const t = text.trim();
  if (text === "") return null;
  switch (kind) {
    case "integer":
      return /^[+-]?\d+$/.test(t) ? null : "Type a whole number, e.g. 42";
    case "number":
      return /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t) ||
        /^[+-]?(inf|infinity|nan)$/i.test(t)
        ? null
        : "Type a number with a dot for decimals, e.g. 12.5";
    case "boolean":
      return /^(true|false|t|f|1|0)$/i.test(t) ? null : "Type true or false";
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(t) ? null : "Type a date as YYYY-MM-DD";
    case "timestamp":
      return /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([+-]\d{2}(:?\d{2})?|Z)?$/.test(
        t,
      )
        ? null
        : "Type a date and time as YYYY-MM-DD HH:MM:SS";
    case "time":
      return /^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t) ? null : "Type a time as HH:MM:SS";
    default:
      return null;
  }
}

const sqlText = (v: string | null | undefined) =>
  v == null ? "NULL" : `'${v.replace(/'/g, "''")}'`;
const ident = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * The edits as SQL to run on a copy of the table the file was loaded into
 * (`table`): UPDATE, DELETE and INSERT statements for edits that find
 * their rows by a key column. Edits by row number, and "Set values" steps,
 * are listed as comments (a table has no row numbers: choose a key, or use
 * the recipe's own script, which reads the file).
 */
export function editsSql(steps: RecipeStep[], table: string, title: string): string {
  const t = ident(table);
  const out: string[] = [];
  let statements = 0;
  for (const s of steps) {
    if (!isEnabled(s) || !isEditStep(s)) continue;
    if (s.op === "editCells") {
      if (!s.key) {
        out.push(`-- ${describeStep(s)}: by row number, so no UPDATE (choose a key column):`);
        for (const c of s.cells)
          out.push(
            `--   row ${(c.row ?? 0) + 1}, ${c.column}: ${sqlText(c.old)} -> ${sqlText(c.value)}`,
          );
        continue;
      }
      // One UPDATE per row, setting each of its edited columns.
      const rows = new Map<string, CellEdit[]>();
      for (const c of s.cells) rows.set(c.key!, [...(rows.get(c.key!) ?? []), c]);
      for (const [k, cells] of rows) {
        const set = cells.map((c) => `${ident(c.column)} = ${sqlText(c.value)}`).join(", ");
        const was = cells.map((c) => `${c.column} was ${sqlText(c.old)}`).join("; ");
        out.push(
          `UPDATE ${t} SET ${set} WHERE CAST(${ident(s.key)} AS VARCHAR) = ${sqlText(k)}; -- ${was}`,
        );
        statements++;
      }
    } else if (s.op === "deleteRows") {
      if (s.key && s.keys?.length) {
        out.push(
          `DELETE FROM ${t} WHERE CAST(${ident(s.key)} AS VARCHAR) IN (${s.keys.map(sqlText).join(", ")});`,
        );
        statements++;
      } else {
        out.push(
          `-- ${describeStep(s)}: rows ${(s.rows ?? []).map((r) => r + 1).join(", ")} (by row number)`,
        );
      }
    } else if (s.op === "addRows") {
      for (const row of s.rows) {
        const cols = Object.keys(row);
        if (cols.length === 0) continue;
        out.push(
          `INSERT INTO ${t} (${cols.map(ident).join(", ")}) VALUES (${cols.map((c) => sqlText(row[c])).join(", ")});`,
        );
        statements++;
      }
    } else {
      out.push(`-- ${describeStep(s)} (in the recipe's own script)`);
    }
  }
  return [
    `-- DataLiq edits for ${title}: ${statements} statement${statements === 1 ? "" : "s"}.`,
    `-- Run on a copy of the table the file was loaded into (${t}).`,
    ...out,
    "",
  ].join("\n");
}

/** A CSV field: quoted when needed; null is an empty field, "" is `""`. */
function csvField(v: string | null | undefined): string {
  if (v == null) return "";
  return v === "" || /[",\r\n]|^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/**
 * The edits as a CSV list of changes, one line per value: what changed
 * (edit, set, delete, add), the row (from 1) or key, the column, the old
 * and the new value. Empty values are empty fields; empty text is `""`.
 */
export function editsCsv(steps: RecipeStep[]): string {
  const lines = [["change", "row", "key", "column", "old", "new"].join(",")];
  const line = (...f: (string | null | undefined)[]) => lines.push(f.map(csvField).join(","));
  for (const s of steps) {
    if (!isEnabled(s) || !isEditStep(s)) continue;
    if (s.op === "editCells") {
      for (const c of s.cells)
        line(
          "edit",
          c.row !== undefined ? String(c.row + 1) : null,
          c.key ?? null,
          c.column,
          c.old ?? null,
          c.value,
        );
    } else if (s.op === "deleteRows") {
      for (const r of s.rows ?? []) line("delete", String(r + 1), null, null, null, null);
      for (const k of s.keys ?? []) line("delete", null, k, null, null, null);
    } else if (s.op === "addRows") {
      s.rows.forEach((row) => {
        for (const [c, v] of Object.entries(row)) line("add", null, null, c, null, v);
      });
    } else {
      line("set", null, null, s.column, null, describeStep(s));
    }
  }
  return `${lines.join("\n")}\n`;
}

/** One CSV line's values, quotes removed (`"a, b"` stays one value). */
export function splitLine(text: string, delimiter: string): string[] {
  const out: string[] = [];
  let value = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else value += ch;
    } else if (ch === '"') quoted = true;
    else if (text.startsWith(delimiter, i)) {
      out.push(value);
      value = "";
      i += delimiter.length - 1;
    } else value += ch;
  }
  out.push(value);
  return out;
}
