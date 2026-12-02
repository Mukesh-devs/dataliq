import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  Copy,
  FileCode,
  FolderOpen,
  Save,
  LoaderCircle,
  Redo2,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { cloneElement, useId, useState, type ReactElement } from "react";
import type { ColumnInfo } from "../../lib/arrow";
import { formatCount } from "../../lib/format";
import { modKey } from "../../lib/platform";
import {
  DATE_UNITS,
  STEP_NAMES,
  TYPE_NAMES,
  describeStep,
  isEnabled,
  parseShift,
  type Case,
  type DateUnit,
  type NewType,
  type RecipeStep,
  type Step,
  type StepOp,
  type StepOutcome,
} from "../../lib/recipe";
import type { Filter } from "../../lib/view";
import { Button, IconButton } from "../ui/Button";

interface RecipePanelProps {
  steps: RecipeStep[];
  /** What happened to each step (absent while they are being applied). */
  outcomes?: StepOutcome[];
  running: boolean;
  /** The recipe couldn't be applied at all. */
  error?: string;
  /** The columns after the last step: what a new step works on. */
  columns: ColumnInfo[];
  /** Column a new step starts on (from the column menu). */
  column?: string;
  /** Step the form starts on (from a menu), e.g. "setValues". */
  op?: StepOp;
  /** Shows a row of the data (an edit's row); absent when it can't be shown. */
  onJump?: (row: number) => void;
  canUndo: boolean;
  canRedo: boolean;
  onChange: (steps: RecipeStep[]) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClose: () => void;
  /** Recipe actions; each button shows only with its handler. */
  onCopySql?: () => void;
  onExportSql?: () => void;
  onSave?: () => void;
  onLoad?: () => void;
  /** E.g. a loaded recipe needs columns this file lacks. */
  warning?: string;
}

const control =
  "h-7 w-full min-w-0 rounded-[var(--radius)] border border-border bg-bg px-1.5 text-[12px] text-fg outline-none focus:border-accent";

/** Steps the form adds (edits are made in the grid). */
const OPS = (Object.keys(STEP_NAMES) as StepOp[]).filter(
  (o) => o !== "editCells" && o !== "deleteRows" && o !== "addRows",
);
/** Steps that work on one column. */
const ROW_OPS = new Set<StepOp>(["removeDuplicates", "calculate"]);

/** Side panel listing the tab's cleaning steps, with a form to add one. */
export function RecipePanel({
  steps,
  outcomes,
  running,
  error,
  columns,
  column,
  op,
  onJump,
  canUndo,
  canRedo,
  onChange,
  onUndo,
  onRedo,
  onClose,
  onCopySql,
  onExportSql,
  onSave,
  onLoad,
  warning,
}: RecipePanelProps) {
  const move = (i: number, by: -1 | 1) => {
    const next = [...steps];
    const [s] = next.splice(i, 1);
    next.splice(i + by, 0, s!);
    onChange(next);
  };
  return (
    <aside
      aria-label="Cleaning steps"
      className="flex w-80 shrink-0 flex-col overflow-y-auto border-l border-border bg-surface text-[12px]"
    >
      <header className="flex items-center gap-1 border-b border-border px-3 py-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-[13px] font-semibold text-fg">Clean</h2>
          <p className="text-[11px] text-fg-subtle">The file itself is never changed.</p>
        </div>
        {running && (
          <LoaderCircle className="size-3.5 animate-spin text-fg-subtle" aria-label="Applying" />
        )}
        <IconButton
          label={`Undo (${modKey}+Z)`}
          onClick={onUndo}
          disabled={!canUndo}
          className="size-6 disabled:opacity-40"
        >
          <Undo2 className="size-3.5" aria-hidden />
        </IconButton>
        <IconButton
          label={`Redo (${modKey}+Shift+Z)`}
          onClick={onRedo}
          disabled={!canRedo}
          className="size-6 disabled:opacity-40"
        >
          <Redo2 className="size-3.5" aria-hidden />
        </IconButton>
        <IconButton label="Close cleaning steps" onClick={onClose} className="size-6">
          <X className="size-3.5" aria-hidden />
        </IconButton>
      </header>
      <div
        role="toolbar"
        aria-label="Recipe"
        className="flex flex-wrap items-center gap-0.5 border-b border-border px-2 py-1"
      >
        {onCopySql && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onCopySql}
            title="Copy the recipe as a DuckDB script"
          >
            <Copy className="size-3.5" aria-hidden /> Copy SQL
          </Button>
        )}
        {onExportSql && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onExportSql}
            title="Save the recipe as a .sql script"
          >
            <FileCode className="size-3.5" aria-hidden /> Export SQL…
          </Button>
        )}
        {onSave && (
          <Button size="sm" variant="ghost" onClick={onSave} title="Save the steps to use again">
            <Save className="size-3.5" aria-hidden /> Save…
          </Button>
        )}
        {onLoad && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onLoad}
            title="Load saved steps onto this file"
          >
            <FolderOpen className="size-3.5" aria-hidden /> Load…
          </Button>
        )}
      </div>
      {warning && (
        <p
          role="status"
          className="flex items-start gap-1.5 border-b border-border px-3 py-2 text-fg-muted"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          {warning}
        </p>
      )}
      {error && (
        <p role="alert" className="flex items-start gap-1.5 px-3 py-2 text-fg-muted">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden />
          {error}
        </p>
      )}
      {steps.length === 0 ? (
        <p className="px-3 py-3 text-fg-muted">
          No steps yet. Add one below, or pick “Clean column…” from a column’s menu.
        </p>
      ) : (
        <ol aria-label="Steps" className="flex flex-col border-b border-border">
          {steps.map((s, i) => {
            const o = outcomes?.[i];
            const on = isEnabled(s);
            return (
              <li
                key={i}
                className="group flex items-start gap-2 border-b border-border px-3 py-2 last:border-b-0"
              >
                <input
                  type="checkbox"
                  aria-label={`Apply step ${i + 1}`}
                  checked={on}
                  onChange={(e) =>
                    onChange(
                      steps.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)),
                    )
                  }
                  className="mt-0.5 accent-[var(--color-accent)]"
                />
                <div className="min-w-0 flex-1">
                  <p className={on ? "text-fg" : "text-fg-subtle line-through"}>
                    <span className="text-fg-subtle tabular">{i + 1}. </span>
                    {describeStep(s)}
                  </p>
                  {s.op === "editCells" && (
                    <EditList
                      step={s}
                      // Rows of the last step are the rows on screen.
                      onJump={i === steps.length - 1 && !s.key ? onJump : undefined}
                      onRemove={(cell) => {
                        const cells = s.cells.filter((c) => c !== cell);
                        onChange(
                          cells.length
                            ? steps.map((x, j) => (j === i ? { ...s, cells } : x))
                            : steps.filter((_, j) => j !== i),
                        );
                      }}
                    />
                  )}
                  {o?.error && (
                    <p role="alert" className="mt-0.5 flex items-start gap-1 text-danger">
                      <CircleAlert className="mt-0.5 size-3 shrink-0" aria-hidden />
                      <span className="text-fg-muted">{o.error}</span>
                    </p>
                  )}
                  {o && !o.error && (o.failed ?? 0) > 0 && (
                    <p className="mt-0.5 flex items-start gap-1 text-fg-muted">
                      <TriangleAlert className="mt-0.5 size-3 shrink-0 text-warning" aria-hidden />
                      {formatCount(o.failed!)} value{o.failed === 1 ? "" : "s"} couldn’t be
                      converted (now empty)
                    </p>
                  )}
                  {o?.skipped && on && (
                    <p className="mt-0.5 text-fg-subtle">Not applied: an earlier step fails</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center">
                  <IconButton
                    label={`Move step ${i + 1} up`}
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                    className="size-5 disabled:opacity-30"
                  >
                    <ArrowUp className="size-3" aria-hidden />
                  </IconButton>
                  <IconButton
                    label={`Move step ${i + 1} down`}
                    disabled={i === steps.length - 1}
                    onClick={() => move(i, 1)}
                    className="size-5 disabled:opacity-30"
                  >
                    <ArrowDown className="size-3" aria-hidden />
                  </IconButton>
                  <IconButton
                    label={`Remove step ${i + 1}`}
                    onClick={() => onChange(steps.filter((_, j) => j !== i))}
                    className="size-5"
                  >
                    <Trash2 className="size-3" aria-hidden />
                  </IconButton>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <StepForm
        // A new column (or step) from a menu starts a fresh form.
        key={`${column ?? ""}:${op ?? ""}`}
        columns={columns}
        column={column}
        op={op}
        onAdd={(s) => onChange([...steps, s])}
      />
      {steps.length > 0 && (
        <div className="px-3 pb-3">
          <Button size="sm" variant="ghost" onClick={() => onChange([])}>
            Remove all steps
          </Button>
        </div>
      )}
    </aside>
  );
}

/** Edits listed at once under their step (the rest are counted). */
const SHOWN_EDITS = 50;

/** A value in the list: quoted, long ones shortened (the title has it all). */
const shown = (v: string | null | undefined) =>
  v == null ? "empty" : `“${v.length > 40 ? `${v.slice(0, 39)}…` : v}”`;

/** The values a step changed: row, column, old → new; each can be undone. */
function EditList({
  step,
  onJump,
  onRemove,
}: {
  step: Extract<Step, { op: "editCells" }>;
  onJump?: (row: number) => void;
  onRemove: (cell: Extract<Step, { op: "editCells" }>["cells"][number]) => void;
}) {
  const [all, setAll] = useState(false);
  const cells = all ? step.cells : step.cells.slice(0, SHOWN_EDITS);
  // One column: the step says which, each line needn't.
  const oneColumn = new Set(step.cells.map((c) => c.column)).size === 1;
  return (
    <ul aria-label="Edited values" className="mt-1 flex flex-col gap-0.5">
      {cells.map((c, k) => {
        const where = step.key ? `${step.key} ${c.key}` : `Row ${formatCount((c.row ?? 0) + 1)}`;
        return (
          <li key={k} className="group/edit flex items-start gap-1 text-fg-muted">
            {onJump && c.row !== undefined ? (
              <button
                type="button"
                className="shrink-0 text-fg-subtle tabular hover:text-fg hover:underline"
                title="Show this row"
                onClick={() => onJump(c.row!)}
              >
                {where}
              </button>
            ) : (
              <span className="shrink-0 text-fg-subtle tabular">{where}</span>
            )}
            <span
              className="min-w-0 flex-1 break-words"
              title={`${c.column}: ${c.old ?? "empty"} → ${c.value ?? "empty"}`}
            >
              · {oneColumn ? "" : `${c.column}: `}
              <span className="line-through">{shown(c.old)}</span> → {shown(c.value)}
            </span>
            <IconButton
              label={`Undo the edit of ${c.column} in ${where}`}
              onClick={() => onRemove(c)}
              className="size-4 shrink-0 opacity-0 group-hover/edit:opacity-100 focus-visible:opacity-100"
            >
              <X className="size-3" aria-hidden />
            </IconButton>
          </li>
        );
      })}
      {step.cells.length > SHOWN_EDITS && (
        <li>
          <button
            type="button"
            className="text-fg-subtle hover:text-fg hover:underline"
            onClick={() => setAll(!all)}
          >
            {all ? "Show fewer" : `and ${formatCount(step.cells.length - SHOWN_EDITS)} more…`}
          </button>
        </li>
      )}
    </ul>
  );
}

/** A labelled control (named by its label only, not by its options' text). */
function Field({ label, children }: { label: string; children: ReactElement<{ id?: string }> }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-0.5">
      <label htmlFor={id} className="text-[11px] text-fg-subtle">
        {label}
      </label>
      {cloneElement(children, { id })}
    </div>
  );
}

type RowTest = "empty" | "isNull" | "equals" | "contains" | "lt" | "gt";
const ROW_TESTS: [RowTest, string][] = [
  ["empty", "is empty"],
  ["isNull", "is missing (null)"],
  ["equals", "equals"],
  ["contains", "contains"],
  ["lt", "is less than"],
  ["gt", "is greater than"],
];
const NUMERIC = new Set(["integer", "number"]);
const TEMPORAL = new Set(["date", "timestamp"]);
/** Common shifts between UTC and local times. */
const SHIFTS: [string, string][] = [
  ["+5:30", "UTC → India (+5:30)"],
  ["-5:30", "India → UTC (-5:30)"],
  ["+4:00", "UTC → Gulf (+4:00)"],
  ["+1:00", "One hour later"],
  ["-1:00", "One hour earlier"],
];

/** Builds one step from its fields. */
function StepForm({
  columns,
  column,
  op: initialOp,
  onAdd,
}: {
  columns: ColumnInfo[];
  column?: string;
  op?: StepOp;
  onAdd: (step: Step) => void;
}) {
  const [op, setOp] = useState<StepOp>(initialOp ?? "trim");
  const [target, setTarget] = useState<"value" | "empty" | "formula">("value");
  const [where, setWhere] = useState<RowTest | "all">("all");
  const [whereValue, setWhereValue] = useState("");
  const [col, setCol] = useState(column ?? columns[0]?.name ?? "");
  const [text, setText] = useState("");
  const [other, setOther] = useState("");
  const [to, setTo] = useState<NewType>("number");
  const [letterCase, setLetterCase] = useState<Case>("title");
  const [regex, setRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [keep, setKeep] = useState(false);
  const [test, setTest] = useState<RowTest>("empty");
  const [dedupeAll, setDedupeAll] = useState(true);
  const [unit, setUnit] = useState<DateUnit>("month");
  const info = columns.find((c) => c.name === col);
  const names = other
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);

  const build = (): Step | null => {
    if (!ROW_OPS.has(op) && !info) return null;
    switch (op) {
      case "rename":
        return text.trim() ? { op, column: col, to: text.trim() } : null;
      case "changeType":
        return { op, column: col, to, format: text.trim() || undefined };
      case "trim":
        return { op, column: col };
      case "changeCase":
        return { op, column: col, case: letterCase };
      case "replace":
        return text
          ? { op, column: col, find: text, replace: other, regex, caseSensitive: matchCase }
          : null;
      case "split":
        return text && names.length > 0
          ? { op, column: col, delimiter: text, into: names, keep }
          : null;
      case "fillEmpty":
        return text ? { op, column: col, value: text } : null;
      case "removeDuplicates":
        return dedupeAll ? { op } : info ? { op, columns: [col] } : null;
      case "removeRows": {
        const needs = test !== "empty" && test !== "isNull";
        if (needs && !text) return null;
        const numeric = NUMERIC.has(info!.kind);
        const value = numeric && text.trim() !== "" && !isNaN(Number(text)) ? Number(text) : text;
        const filter: Filter =
          test === "empty" || test === "isNull"
            ? { column: col, op: test }
            : test === "contains"
              ? { column: col, op: test, value: text }
              : { column: col, op: test, value };
        return { op, filter };
      }
      case "calculate":
        return text.trim() && other.trim()
          ? { op, name: text.trim(), expression: other.trim() }
          : null;
      case "roundDate":
        return TEMPORAL.has(info!.kind)
          ? { op, column: col, unit, into: text.trim() || undefined }
          : null;
      case "unnest":
        return info!.kind === "json" ? { op, column: col } : null;
      case "shiftTime": {
        const minutes = parseShift(text);
        return minutes !== null && minutes !== 0 && info!.kind === "timestamp"
          ? { op, column: col, minutes }
          : null;
      }
      case "setValues": {
        let filter: Filter | undefined;
        if (where !== "all") {
          const needs = where !== "empty" && where !== "isNull";
          if (needs && !whereValue) return null;
          const numeric = NUMERIC.has(info!.kind);
          const value =
            numeric && whereValue.trim() !== "" && !isNaN(Number(whereValue))
              ? Number(whereValue)
              : whereValue;
          filter =
            where === "empty" || where === "isNull"
              ? { column: col, op: where }
              : where === "contains"
                ? { column: col, op: where, value: whereValue }
                : { column: col, op: where, value };
        }
        if (target === "formula")
          return text.trim() ? { op, column: col, expression: text.trim(), filter } : null;
        if (target === "empty") return { op, column: col, value: null, filter };
        return { op, column: col, value: text, filter };
      }
      case "editCells":
      case "deleteRows":
      case "addRows":
        return null;
    }
  };
  const step = build();
  const pick = (next: StepOp) => {
    setOp(next);
    setText("");
    setOther(next === "split" && col ? `${col} 1, ${col} 2` : "");
  };

  return (
    <form
      aria-label="Add a step"
      className="flex flex-col gap-2 px-3 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!step) return;
        onAdd(step);
        setText("");
        if (op !== "split") setOther("");
      }}
    >
      <h3 className="text-[11px] font-semibold tracking-wide text-fg-subtle uppercase">
        Add a step
      </h3>
      <Field label="Step">
        <select className={control} value={op} onChange={(e) => pick(e.target.value as StepOp)}>
          {OPS.map((o) => (
            <option key={o} value={o}>
              {STEP_NAMES[o]}
            </option>
          ))}
        </select>
      </Field>
      {op === "removeDuplicates" && (
        <Field label="Rows are duplicates when">
          <select
            className={control}
            value={dedupeAll ? "" : col}
            onChange={(e) => {
              setDedupeAll(e.target.value === "");
              if (e.target.value) setCol(e.target.value);
            }}
          >
            <option value="">every column is equal</option>
            {columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} is equal
              </option>
            ))}
          </select>
        </Field>
      )}
      {!ROW_OPS.has(op) && (
        <Field label="Column">
          <select
            className={control}
            value={col}
            onChange={(e) => {
              setCol(e.target.value);
              if (op === "split") setOther(`${e.target.value} 1, ${e.target.value} 2`);
            }}
          >
            {columns.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {op === "rename" && (
        <Field label="New name">
          <input className={control} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
      )}
      {op === "changeType" && (
        <>
          <Field label="To">
            <select
              className={control}
              value={to}
              onChange={(e) => setTo(e.target.value as NewType)}
            >
              {(Object.keys(TYPE_NAMES) as NewType[]).map((t) => (
                <option key={t} value={t}>
                  {TYPE_NAMES[t]}
                </option>
              ))}
            </select>
          </Field>
          {(to === "date" || to === "timestamp") && info?.kind === "text" && (
            <Field label="Date format (optional)">
              <input
                className={control}
                placeholder="%d/%m/%Y"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
          )}
        </>
      )}
      {op === "changeCase" && (
        <Field label="Case">
          <select
            className={control}
            value={letterCase}
            onChange={(e) => setLetterCase(e.target.value as Case)}
          >
            <option value="title">Title Case</option>
            <option value="upper">UPPER CASE</option>
            <option value="lower">lower case</option>
          </select>
        </Field>
      )}
      {op === "replace" && (
        <>
          <Field label="Find">
            <input className={control} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          <Field label="Replace with">
            <input className={control} value={other} onChange={(e) => setOther(e.target.value)} />
          </Field>
          <div className="flex gap-3 text-fg-muted">
            <label className="flex items-center gap-1">
              <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />
              Pattern (regex)
            </label>
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={matchCase}
                onChange={(e) => setMatchCase(e.target.checked)}
              />
              Match case
            </label>
          </div>
        </>
      )}
      {op === "split" && (
        <>
          <Field label="At">
            <input
              className={control}
              placeholder="e.g. , or a space"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          <Field label="Into new columns (comma-separated)">
            <input className={control} value={other} onChange={(e) => setOther(e.target.value)} />
          </Field>
          <label className="flex items-center gap-1 text-fg-muted">
            <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
            Keep the original column
          </label>
        </>
      )}
      {op === "fillEmpty" && (
        <Field label="With">
          <input className={control} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
      )}
      {op === "removeRows" && (
        <>
          <Field label="Where the value">
            <select
              className={control}
              value={test}
              onChange={(e) => setTest(e.target.value as RowTest)}
            >
              {ROW_TESTS.map(([t, name]) => (
                <option key={t} value={t}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          {test !== "empty" && test !== "isNull" && (
            <Field label="Value">
              <input className={control} value={text} onChange={(e) => setText(e.target.value)} />
            </Field>
          )}
        </>
      )}
      {op === "calculate" && (
        <>
          <Field label="New column">
            <input className={control} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
          <Field label="Expression (DuckDB SQL)">
            <input
              className={`${control} font-mono`}
              placeholder="price * quantity"
              value={other}
              onChange={(e) => setOther(e.target.value)}
            />
          </Field>
        </>
      )}
      {op === "roundDate" && (
        <>
          {info && !TEMPORAL.has(info.kind) && (
            <p className="text-[11px] text-fg-subtle">Pick a date or time column.</p>
          )}
          <Field label="Round down to the start of the">
            <select
              className={control}
              value={unit}
              onChange={(e) => setUnit(e.target.value as DateUnit)}
            >
              {DATE_UNITS.filter((u) => u !== "hour" || info?.kind === "timestamp").map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
          </Field>
          <Field label="As a new column (empty: in place)">
            <input
              className={control}
              placeholder={`${col} ${unit}`}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
        </>
      )}
      {op === "unnest" && info && info.kind !== "json" && (
        <p className="text-[11px] text-fg-subtle">
          Pick an array column (or unnest a nested array from the Graph view).
        </p>
      )}
      {op === "setValues" && (
        <>
          <Field label="To">
            <select
              className={control}
              value={target}
              onChange={(e) => setTarget(e.target.value as "value" | "empty" | "formula")}
            >
              <option value="value">a value</option>
              <option value="empty">empty (null)</option>
              <option value="formula">a formula (DuckDB SQL)</option>
            </select>
          </Field>
          {target !== "empty" && (
            <Field label={target === "formula" ? "Formula" : "Value"}>
              <input
                className={`${control} ${target === "formula" ? "font-mono" : ""}`}
                placeholder={target === "formula" ? `round(${col} * 1.1, 2)` : undefined}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
          )}
          <Field label={`On rows where “${col}”`}>
            <select
              className={control}
              value={where}
              onChange={(e) => setWhere(e.target.value as RowTest | "all")}
            >
              <option value="all">(every row)</option>
              {ROW_TESTS.map(([t, name]) => (
                <option key={t} value={t}>
                  {name}
                </option>
              ))}
            </select>
          </Field>
          {where !== "all" && where !== "empty" && where !== "isNull" && (
            <Field label="Value to test">
              <input
                className={control}
                value={whereValue}
                onChange={(e) => setWhereValue(e.target.value)}
              />
            </Field>
          )}
        </>
      )}
      {op === "shiftTime" && (
        <>
          {info && info.kind !== "timestamp" && (
            <p className="text-[11px] text-fg-subtle">Pick a date-and-time column.</p>
          )}
          <Field label="By (hours:minutes, e.g. +5:30)">
            <input
              className={`${control} font-mono`}
              list="dataliq-shifts"
              placeholder="+5:30"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </Field>
          <datalist id="dataliq-shifts">
            {SHIFTS.map(([v, name]) => (
              <option key={v} value={v}>
                {name}
              </option>
            ))}
          </datalist>
        </>
      )}
      <div>
        <Button type="submit" size="sm" variant="primary" disabled={!step}>
          Add step
        </Button>
      </div>
    </form>
  );
}
