import { fileBase } from "./exporting";
import type { ColumnMeta, DatasetInfo } from "./files";
import { call } from "./ipc";
import { describeFilter, type Filter, type ViewSpec } from "./view";

/** Target of a change-type step; mirrors `NewType` in src-tauri/src/recipe/mod.rs. */
export type NewType = "integer" | "number" | "text" | "date" | "timestamp" | "boolean";
export type Case = "upper" | "lower" | "title";

/** One cleaning step; mirrors `Step` in Rust. */
export type Step =
  | { op: "rename"; column: string; to: string }
  | { op: "changeType"; column: string; to: NewType; format?: string }
  | { op: "trim"; column: string }
  | { op: "changeCase"; column: string; case: Case }
  | {
      op: "replace";
      column: string;
      find: string;
      replace: string;
      regex?: boolean;
      caseSensitive?: boolean;
    }
  | { op: "split"; column: string; delimiter: string; into: string[]; keep?: boolean }
  | { op: "fillEmpty"; column: string; value: string }
  | { op: "removeDuplicates"; columns?: string[] }
  | { op: "removeRows"; filter: Filter }
  | { op: "calculate"; name: string; expression: string }
  | { op: "roundDate"; column: string; unit: DateUnit; into?: string }
  | { op: "shiftTime"; column: string; minutes: number }
  | { op: "unnest"; column: string; path?: string[]; into?: string }
  | { op: "editCells"; key?: string; cells: CellEdit[] }
  | {
      op: "setValues";
      column: string;
      /** The new value as text (read as the column's type); null is empty. */
      value?: string | null;
      /** Or a SQL formula over the columns. */
      expression?: string;
      /** Only the rows it matches (rows it can't tell keep their value). */
      filter?: Filter;
    }
  | { op: "deleteRows"; key?: string; rows?: number[]; keys?: string[] }
  | { op: "addRows"; rows: Record<string, string | null>[] };

/**
 * One typed-in value; mirrors `CellEdit` in Rust. Without a key, `row` is
 * the row's position among the step's rows (from 0); with one, `key` is
 * its key value as text. `value` and `old` are text, null for empty.
 */
export interface CellEdit {
  row?: number;
  key?: string;
  column: string;
  value: string | null;
  /** The value it replaced (for the list of changes). */
  old?: string | null;
}

/** What "Round dates" rounds down to (weeks start on Monday). */
export type DateUnit = "hour" | "day" | "week" | "month" | "quarter" | "year";

export const DATE_UNITS: DateUnit[] = ["hour", "day", "week", "month", "quarter", "year"];

/** "+5:30", "-1:00", "+0:45": a shift in minutes as hours and minutes. */
export function formatShift(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const m = Math.abs(Math.round(minutes));
  return `${sign}${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

/** "+5:30", "-2", "330" (minutes), "5.5" (hours) → minutes; null when unreadable. */
export function parseShift(text: string): number | null {
  const t = text.trim().replace(/^\+/, "");
  const hm = /^(-?)(\d{1,4}):([0-5]\d)$/.exec(t);
  if (hm) return (hm[1] ? -1 : 1) * (Number(hm[2]) * 60 + Number(hm[3]));
  const h = /^-?\d+(\.\d+)?\s*h$/i.exec(t);
  if (h) return Math.round(parseFloat(t) * 60);
  if (/^-?\d+$/.test(t)) return Number(t);
  return null;
}

export type StepOp = Step["op"];

/** A step and whether it runs. */
export type RecipeStep = Step & { enabled?: boolean };

export interface StepOutcome {
  /** What went wrong; the steps after it were not applied. */
  error: string | null;
  /** Change type: values that couldn't be converted (now empty). */
  failed: number | null;
  /** Not applied: turned off, or after a failing step. */
  skipped: boolean;
}

export interface RecipeOutcome {
  /** The cleaned rows (every step up to the first that failed). */
  dataset: DatasetInfo;
  columns: ColumnMeta[];
  steps: StepOutcome[];
  elapsedMs: number;
}

/** Applies the steps to a dataset: a new dataset (close it when replaced). */
export function applyRecipe(
  datasetId: string,
  steps: RecipeStep[],
  requestId?: string,
  group?: string,
): Promise<RecipeOutcome> {
  return call("apply_recipe", { datasetId, steps, requestId, group });
}

/**
 * The recipe as one DuckDB script over `reader` (the file's reader call);
 * `labels` (one per step) are written above their steps as comments.
 */
export function recipeScript(
  datasetId: string,
  steps: RecipeStep[],
  reader: string,
  labels?: string[],
): Promise<string> {
  return call("recipe_script", { datasetId, steps, reader, labels });
}

/** A recipe saved as JSON; mirrors `RecipeFile` in src-tauri/src/recipe/file.rs. */
export interface RecipeFile {
  format: string;
  version: number;
  /** Name of the file it was made on. */
  source?: string | null;
  /** The columns it was made for. */
  columns: ColumnMeta[];
  steps: RecipeStep[];
}

export function saveRecipe(
  path: string,
  recipe: Pick<RecipeFile, "source" | "columns" | "steps">,
  opened: string[] = [],
): Promise<void> {
  return call("save_recipe", {
    path,
    recipe: { format: "dataliq-recipe", version: 1, ...recipe },
    opened,
  });
}

export function loadRecipe(path: string): Promise<RecipeFile> {
  return call("load_recipe", { path });
}

export function saveRecipeScript(
  path: string,
  script: string,
  opened: string[] = [],
): Promise<void> {
  return call("save_recipe_script", { path, script, opened });
}

/** The script with a header saying what it is, each step under its description. */
export async function readableScript(
  datasetId: string,
  steps: RecipeStep[],
  reader: string,
  title: string,
): Promise<string> {
  const script = await recipeScript(datasetId, steps, reader, steps.map(describeStep));
  const n = steps.filter(isEnabled).length;
  return (
    `-- DataLiq recipe for ${title}: ${n} step${n === 1 ? "" : "s"}.\n` +
    "-- Runs as-is in DuckDB: it reads the file and gives the cleaned rows.\n" +
    script
  );
}

/** Suggested file name for a recipe of `title`, e.g. `people-recipe.json`. */
export const recipeFileName = (title: string, ext: "json" | "sql") =>
  `${fileBase(title, "data")}-recipe.${ext}`;

export async function pickRecipeSave(name: string, ext: "json" | "sql"): Promise<string | null> {
  const { save } = await import("@tauri-apps/plugin-dialog");
  return save({
    defaultPath: name,
    filters: [{ name: ext === "json" ? "DataLiq recipe" : "SQL script", extensions: [ext] }],
  });
}

export async function pickRecipeOpen(): Promise<string | null> {
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "DataLiq recipe", extensions: ["json"] }],
  });
  return Array.isArray(picked) ? (picked[0] ?? null) : picked;
}

/**
 * What a file lacks for a recipe made on other columns: columns it doesn't
 * have, and columns of another type.
 */
export function columnGaps(
  wanted: ColumnMeta[],
  have: ColumnMeta[],
): { missing: string[]; retyped: { name: string; wanted: string; have: string }[] } {
  const types = new Map(have.map((c) => [c.name, c.type]));
  const missing = wanted.filter((c) => !types.has(c.name)).map((c) => c.name);
  const retyped = wanted.flatMap((c) => {
    const t = types.get(c.name);
    return t !== undefined && t !== c.type ? [{ name: c.name, wanted: c.type, have: t }] : [];
  });
  return { missing, retyped };
}

/** One line about the gaps, or null when the columns match. */
export function describeGaps(gaps: ReturnType<typeof columnGaps>): string | null {
  const parts: string[] = [];
  if (gaps.missing.length)
    parts.push(
      `no column${gaps.missing.length === 1 ? "" : "s"} ${gaps.missing.map(q).join(", ")}`,
    );
  for (const r of gaps.retyped) parts.push(`${q(r.name)} is ${r.have}, not ${r.wanted}`);
  return parts.length ? `This file has ${parts.join("; ")}: steps using them may fail.` : null;
}

export const isEnabled = (s: RecipeStep) => s.enabled !== false;

/** The steps that change anything (an empty recipe leaves the file as it is). */
export const hasEffect = (steps: RecipeStep[] | undefined) => !!steps?.some(isEnabled);

export const STEP_NAMES: Record<StepOp, string> = {
  rename: "Rename column",
  changeType: "Change type",
  trim: "Trim spaces",
  changeCase: "Change case",
  replace: "Find and replace",
  split: "Split column",
  fillEmpty: "Fill empty cells",
  removeDuplicates: "Remove duplicate rows",
  removeRows: "Remove rows",
  calculate: "Calculated column",
  roundDate: "Round dates",
  shiftTime: "Shift times",
  unnest: "Unnest into rows",
  editCells: "Edited values",
  setValues: "Set values",
  deleteRows: "Deleted rows",
  addRows: "Added rows",
};

export const TYPE_NAMES: Record<NewType, string> = {
  integer: "whole number",
  number: "number",
  text: "text",
  date: "date",
  timestamp: "date and time",
  boolean: "true/false",
};

const CASE_NAMES: Record<Case, string> = {
  upper: "UPPER CASE",
  lower: "lower case",
  title: "Title Case",
};

const q = (s: string) => `“${s}”`;

/** One line saying what a step does, e.g. `Trim spaces in “name”`. */
export function describeStep(s: Step): string {
  switch (s.op) {
    case "rename":
      return `Rename ${q(s.column)} to ${q(s.to)}`;
    case "changeType":
      return `Change ${q(s.column)} to ${TYPE_NAMES[s.to]}${s.format ? ` (${s.format})` : ""}`;
    case "trim":
      return `Trim spaces in ${q(s.column)}`;
    case "changeCase":
      return `${q(s.column)} in ${CASE_NAMES[s.case]}`;
    case "replace":
      return `Replace ${s.regex ? "pattern " : ""}${q(s.find)} with ${q(s.replace)} in ${q(s.column)}`;
    case "split":
      return `Split ${q(s.column)} at ${q(s.delimiter)} into ${s.into.map(q).join(", ")}`;
    case "fillEmpty":
      return `Fill empty ${q(s.column)} with ${q(s.value)}`;
    case "removeDuplicates":
      return s.columns?.length
        ? `Remove duplicates by ${s.columns.map(q).join(", ")}`
        : "Remove duplicate rows";
    case "removeRows":
      return `Remove rows where ${describeFilter(s.filter)}`;
    case "calculate":
      return `New column ${q(s.name)} = ${s.expression}`;
    case "roundDate":
      return `Round ${q(s.column)} to the ${s.unit}${s.into ? ` as ${q(s.into)}` : ""}`;
    case "shiftTime":
      return `Shift ${q(s.column)} by ${formatShift(s.minutes)}`;
    case "unnest":
      return `One row per item of ${q([s.column, ...(s.path ?? [])].join("."))}${s.into ? ` as ${q(s.into)}` : ""}`;
    case "editCells": {
      const n = s.cells.length;
      const cols = [...new Set(s.cells.map((c) => c.column))];
      const where = cols.length === 1 ? ` in ${q(cols[0]!)}` : "";
      return `${n} edited value${n === 1 ? "" : "s"}${where}${s.key ? ` (rows by ${q(s.key)})` : ""}`;
    }
    case "setValues": {
      const to = s.expression?.trim()
        ? `= ${s.expression.trim()}`
        : s.value == null
          ? "to empty"
          : `to ${q(s.value)}`;
      return `Set ${q(s.column)} ${to}${s.filter ? ` where ${describeFilter(s.filter)}` : ""}`;
    }
    case "deleteRows": {
      const n = s.key ? (s.keys?.length ?? 0) : (s.rows?.length ?? 0);
      return `Delete ${n} row${n === 1 ? "" : "s"}${s.key ? ` by ${q(s.key)}` : ""}`;
    }
    case "addRows": {
      const n = s.rows.length;
      return `Add ${n} row${n === 1 ? "" : "s"}`;
    }
  }
}

/** Saves edits as a SQL script or a CSV list of changes (`.sql` / `.csv`). */
export function saveEdits(path: string, text: string, opened: string[]): Promise<void> {
  return call("save_edits", { path, text, opened });
}

/** The view without filters, sort keys and columns that the recipe removed. */
export function fitView(view: ViewSpec | undefined, columns: string[]): ViewSpec | undefined {
  if (!view) return view;
  const has = new Set(columns);
  const filters = view.filters?.filter((f) => has.has(f.column));
  const sort = view.sort?.filter((k) => has.has(k.column));
  const cols = view.columns?.filter((c) => has.has(c));
  if (
    filters?.length === view.filters?.length &&
    sort?.length === view.sort?.length &&
    cols?.length === view.columns?.length
  )
    return view;
  return { ...view, filters, sort, columns: cols };
}

/**
 * The steps up to the first that failed: what the cleaned rows are made
 * of (and so what a script of them must contain).
 */
export function appliedSteps(steps: RecipeStep[], outcomes: StepOutcome[]): RecipeStep[] {
  const failed = outcomes.findIndex((o) => o.error);
  return failed < 0 ? steps : steps.slice(0, failed);
}
