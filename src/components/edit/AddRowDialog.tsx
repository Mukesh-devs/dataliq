import { useId, useState } from "react";
import type { ColumnInfo } from "../../lib/arrow";
import { checkValue, typable } from "../../lib/edits";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

interface AddRowDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  columns: ColumnInfo[];
  /** Values to start from, by column (e.g. a bad line's values to fix). */
  initial?: Record<string, string>;
  /** The new row's values by column (columns left empty are empty). */
  onAdd: (row: Record<string, string | null>) => void;
}

const control =
  "h-7 w-full min-w-0 rounded-[var(--radius)] border border-border bg-bg px-1.5 text-[12px] text-fg outline-none focus:border-accent aria-[invalid=true]:border-danger";

/** A new row's values, one box per column; it goes after the other rows. */
export function AddRowDialog({ open, onOpenChange, columns, initial, onAdd }: AddRowDialogProps) {
  const [values, setValues] = useState<Record<string, string>>(initial ?? {});
  const id = useId();
  const fields = columns.filter((c) => typable(c.kind));
  const problems = fields
    .map((c) => [c.name, checkValue(values[c.name] ?? "", c.kind)] as const)
    .filter(([, p]) => p);
  const close = (o: boolean) => {
    if (!o) setValues({});
    onOpenChange(o);
  };
  return (
    <Modal open={open} onOpenChange={close} title="Add a row" width="w-[28rem]">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (problems.length) return;
          const row: Record<string, string | null> = {};
          for (const c of fields) {
            const v = values[c.name] ?? "";
            if (v !== "") row[c.name] = v;
          }
          onAdd(row);
          close(false);
        }}
      >
        <p className="text-fg-muted">
          The row goes after the others. Boxes left empty are empty values.
        </p>
        <div className="grid max-h-[50vh] grid-cols-[minmax(0,10rem)_1fr] items-center gap-x-3 gap-y-2 overflow-y-auto pr-1">
          {fields.map((c, i) => {
            const problem = checkValue(values[c.name] ?? "", c.kind);
            return (
              <div key={c.name} className="contents">
                <label htmlFor={`${id}-${i}`} className="truncate text-fg-muted" title={c.name}>
                  {c.name}
                </label>
                <input
                  id={`${id}-${i}`}
                  className={control}
                  aria-invalid={!!problem}
                  title={problem ?? undefined}
                  placeholder={c.kind === "date" ? "YYYY-MM-DD" : undefined}
                  value={values[c.name] ?? ""}
                  onChange={(e) => setValues({ ...values, [c.name]: e.target.value })}
                />
              </div>
            );
          })}
        </div>
        {problems[0] && (
          <p role="alert" className="text-danger">
            {problems[0][0]}: {problems[0][1]}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button type="submit" size="sm" variant="primary" disabled={problems.length > 0}>
            Add row
          </Button>
        </div>
      </form>
    </Modal>
  );
}
