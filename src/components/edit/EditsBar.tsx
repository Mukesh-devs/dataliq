import * as Popover from "@radix-ui/react-popover";
import {
  ChevronDown,
  CircleAlert,
  FileDown,
  LoaderCircle,
  PencilLine,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { useState } from "react";
import { describeCounts, type EditCounts } from "../../lib/edits";
import { formatCount, plural } from "../../lib/format";
import { modKey } from "../../lib/platform";
import type { KeyCheck } from "../../lib/view";
import { Button } from "../ui/Button";
import { MenuItem } from "../ui/Menu";

interface EditsBarProps {
  counts: EditCounts;
  /** The column edits find their rows by; none: by row number. */
  editKey?: string;
  keyColumns: string[];
  keyInfo: KeyCheck | null;
  onKeyChange: (key: string | undefined) => void;
  /** The edits are being applied. */
  busy: boolean;
  /** Why editing is paused, if it is. */
  blocked: string | null;
  /** There are cleaning steps before the edits (row numbers depend on them). */
  stepsBefore: boolean;
  onReview: () => void;
  onSave: () => void;
  onSaveFix: (format: "sql" | "csv") => void;
  onUndo: () => void;
  onDiscard: () => void;
}

/**
 * Above the grid while a tab has edits: how many, which column they find
 * their rows by, and saving them: always as a new file (the opened file is
 * never changed), or as the fix itself (SQL, or a CSV list of changes).
 */
export function EditsBar({
  counts,
  editKey,
  keyColumns,
  keyInfo,
  onKeyChange,
  busy,
  blocked,
  stepsBefore,
  onReview,
  onSave,
  onSaveFix,
  onUndo,
  onDiscard,
}: EditsBarProps) {
  const [fixOpen, setFixOpen] = useState(false);
  const shared = keyInfo ? keyInfo.rows - keyInfo.empty - keyInfo.distinct : 0;
  const keyNote = !editKey
    ? stepsBefore
      ? "Row numbers follow the cleaning steps before the edits: changing those steps can move edits to other rows. Choose a key column to make them follow their rows."
      : null
    : keyInfo && keyInfo.empty > 0
      ? `${plural(keyInfo.empty, "row")} have no ${editKey}: they can't be edited by it.`
      : keyInfo && shared > 0
        ? `Some ${editKey} values are shared by more than one row: an edit changes all of them.`
        : null;
  return (
    <div
      role="region"
      aria-label="Edits"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-accent-soft px-3 py-1.5 text-[12px] text-fg-muted"
    >
      <span className="flex items-center gap-1.5 text-fg">
        {busy ? (
          <LoaderCircle className="size-3.5 animate-spin" aria-label="Applying" />
        ) : (
          <PencilLine className="size-3.5 text-accent" aria-hidden />
        )}
        <span>
          <b className="font-semibold">Edited:</b> {describeCounts(counts)}
        </span>
      </span>
      <span className="text-fg-subtle">The opened file is never changed.</span>
      <label className="flex items-center gap-1.5">
        Rows by
        <select
          aria-label="Edits find their rows by"
          title="How edits find their rows: by row number, or by a key column's value (they then follow their rows into another version of the file)"
          className="h-6 rounded-[var(--radius)] border border-border bg-bg px-1 text-[12px] text-fg outline-none focus:border-accent"
          value={editKey ?? ""}
          onChange={(e) => onKeyChange(e.target.value || undefined)}
        >
          <option value="">Row number</option>
          {keyColumns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        {editKey && keyInfo && keyInfo.empty === 0 && shared === 0 && (
          <span className="text-fg-subtle">unique · {formatCount(keyInfo.distinct)} rows</span>
        )}
      </label>
      <div className="flex-1" />
      <Button size="sm" variant="ghost" onClick={onUndo} title={`Undo (${modKey}+Z)`}>
        <Undo2 className="size-3.5" aria-hidden /> Undo
      </Button>
      <Button size="sm" variant="ghost" onClick={onReview} title="The list of changes, old → new">
        Review
      </Button>
      <Popover.Root open={fixOpen} onOpenChange={setFixOpen}>
        <Popover.Trigger asChild>
          <Button size="sm" variant="ghost" title="Save the changes themselves, to apply elsewhere">
            Save the fix <ChevronDown className="size-3" aria-hidden />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            role="menu"
            align="end"
            sideOffset={4}
            className="z-50 min-w-64 rounded-[var(--radius-lg)] border border-border bg-bg p-1 text-[13px] shadow-[0_8px_24px_rgb(0_0_0/0.12)]"
          >
            <MenuItem
              icon={<FileDown />}
              onSelect={() => {
                setFixOpen(false);
                onSaveFix("sql");
              }}
            >
              As SQL (UPDATE, DELETE, INSERT)…
            </MenuItem>
            <MenuItem
              icon={<FileDown />}
              onSelect={() => {
                setFixOpen(false);
                onSaveFix("csv");
              }}
            >
              As a CSV list of changes…
            </MenuItem>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <Button
        size="sm"
        variant="primary"
        onClick={onSave}
        disabled={busy}
        title={`Write the edited rows to a new file (${modKey}+E)`}
      >
        Save as new file…
      </Button>
      <Button size="sm" variant="ghost" onClick={onDiscard} title="Remove every edit (undoable)">
        Discard
      </Button>
      {(blocked || keyNote) && (
        <p className="flex basis-full items-start gap-1.5">
          {blocked ? (
            <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden />
          ) : (
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
          )}
          {blocked ?? keyNote}
        </p>
      )}
    </div>
  );
}
