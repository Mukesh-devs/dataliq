import { Copy, ListPlus, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { splitLine } from "../../lib/edits";
import { badLines, type BadLines, type OpenOptions } from "../../lib/files";
import { formatCount, formatDuration, plural } from "../../lib/format";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

interface BadLinesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  path: string;
  options: OpenOptions;
  title: string;
  /** The file's delimiter, to split a line into values. */
  delimiter: string;
  /** Copies text, saying what was copied. */
  onCopy: (text: string, what: string) => void;
  /** Saves the list of bad lines (absent: no saving). */
  onSave?: (csv: string) => void;
  /** Adds a fixed line as a row (absent while the tab can't be edited). */
  onAddRow?: (values: string[]) => void;
}

/** DuckDB's kinds of error, in words. */
const REASONS: Record<string, string> = {
  "TOO MANY COLUMNS": "Too many values",
  "MISSING COLUMNS": "Too few values",
  "UNQUOTED VALUE": "A quote that isn't closed",
  "INVALID ENCODING": "Characters that aren't valid text",
  "LINE SIZE OVER MAXIMUM": "A line too long to read",
  CAST: "A value of the wrong type",
};

const csvField = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/**
 * The lines of a CSV file that don't fit its columns: where, why, and the
 * line as written, to copy, save, or fix and add as a row (after the
 * others; the file itself is never changed).
 */
export function BadLinesDialog({
  open,
  onOpenChange,
  path,
  options,
  title,
  delimiter,
  onCopy,
  onSave,
  onAddRow,
}: BadLinesDialogProps) {
  const [result, setResult] = useState<{ key: string; lines?: BadLines; error?: string } | null>(
    null,
  );
  const key = `${path}\u0000${JSON.stringify(options)}`;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    badLines(path, options)
      .then((lines) => alive && setResult({ key, lines }))
      .catch(
        (e: unknown) =>
          alive && setResult({ key, error: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      alive = false;
    };
  }, [open, path, options, key]);
  const shown = result?.key === key ? result : null;
  const lines = shown?.lines;
  const asCsv = () =>
    `line,reason,text\n${(lines?.lines ?? [])
      .map((l) => [String(l.line), REASONS[l.reason] ?? l.reason, l.text].map(csvField).join(","))
      .join("\n")}\n`;

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={`Bad lines in ${title}`}
      width="w-[44rem]"
    >
      {!shown ? (
        <p className="flex items-center gap-2 text-fg-muted">
          <LoaderCircle className="size-4 animate-spin" aria-hidden /> Reading every line…
        </p>
      ) : shown.error ? (
        <p role="alert" className="text-danger">
          {shown.error}
        </p>
      ) : lines && lines.total === 0 ? (
        <p className="text-fg-muted">
          Every line fits: {plural(lines.goodRows, "row")} read in {formatDuration(lines.elapsedMs)}
          .
        </p>
      ) : (
        lines && (
          <div className="flex flex-col gap-3">
            <p className="text-fg-muted">
              {plural(lines.total, "line")} {lines.total === 1 ? "doesn't" : "don't"} fit the
              columns ({plural(lines.goodRows, "row")} read fine).
              {lines.lines.length < lines.total &&
                ` The first ${formatCount(lines.lines.length)} are listed.`}{" "}
              With “Ignore bad rows” in Import settings, the rest of the file opens without them.
            </p>
            <ul
              aria-label="Bad lines"
              className="flex max-h-[50vh] flex-col divide-y divide-border overflow-y-auto rounded-[var(--radius)] border border-border"
            >
              {lines.lines.map((l) => (
                <li key={l.line} className="flex items-start gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-[12px] text-fg-muted">
                      <span className="font-medium text-fg tabular">
                        Line {formatCount(l.line)}
                      </span>{" "}
                      · {REASONS[l.reason] ?? l.reason}
                      {l.column && l.reason === "CAST" ? ` in ${l.column}` : ""}
                    </p>
                    <code
                      className="mt-0.5 block truncate font-mono text-[12px] text-fg"
                      title={l.text}
                    >
                      {l.text}
                    </code>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onCopy(l.text, `line ${formatCount(l.line)}`)}
                    aria-label={`Copy line ${l.line}`}
                  >
                    <Copy className="size-3.5" aria-hidden />
                  </Button>
                  {onAddRow && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onAddRow(splitLine(l.text, delimiter))}
                      title="Fix the values and add them as a row (after the others)"
                    >
                      <ListPlus className="size-3.5" aria-hidden /> Fix and add…
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  onCopy(
                    lines.lines.map((l) => l.text).join("\n"),
                    plural(lines.lines.length, "line"),
                  )
                }
              >
                Copy the lines
              </Button>
              {onSave && (
                <Button size="sm" variant="ghost" onClick={() => onSave(asCsv())}>
                  Save the list…
                </Button>
              )}
              <Button size="sm" variant="primary" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </div>
          </div>
        )
      )}
    </Modal>
  );
}
