import { describe, expect, it } from "vitest";
import {
  addCellEdits,
  checkValue,
  describeCounts,
  editCounts,
  editedCells,
  editsCsv,
  editsSql,
  hasEdits,
  rowShape,
  splitLine,
  withoutEdits,
} from "./edits";
import type { RecipeStep } from "./recipe";

const trim: RecipeStep = { op: "trim", column: "name" };

describe("adding typed-in values", () => {
  it("starts a step, then adds to it while it is the last one", () => {
    let steps = addCellEdits([trim], undefined, [
      { row: 0, column: "city", value: "Paris", old: "paris" },
    ]);
    expect(steps).toHaveLength(2);
    steps = addCellEdits(steps, undefined, [{ row: 4, column: "city", value: "Oslo", old: null }]);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toEqual({
      op: "editCells",
      cells: [
        { row: 0, column: "city", value: "Paris", old: "paris" },
        { row: 4, column: "city", value: "Oslo", old: null },
      ],
    });
    // Another step after it: the next edit starts a new one.
    steps = addCellEdits([...steps, trim], undefined, [{ row: 1, column: "city", value: "x" }]);
    expect(steps.map((s) => s.op)).toEqual(["trim", "editCells", "trim", "editCells"]);
  });

  it("keeps the first old value, and drops an edit made back to it", () => {
    let steps = addCellEdits([], undefined, [{ row: 2, column: "n", value: "5", old: "1" }]);
    steps = addCellEdits(steps, undefined, [{ row: 2, column: "n", value: "7", old: "5" }]);
    expect(steps).toEqual([
      { op: "editCells", cells: [{ row: 2, column: "n", value: "7", old: "1" }] },
    ]);
    // Back to the file's value: no edit left, no step left.
    expect(addCellEdits(steps, undefined, [{ row: 2, column: "n", value: "1", old: "7" }])).toEqual(
      [],
    );
    // An unchanged value is no edit.
    expect(addCellEdits([], undefined, [{ row: 0, column: "n", value: null, old: null }])).toEqual(
      [],
    );
  });

  it("keeps edits by key apart from edits by row", () => {
    let steps = addCellEdits([], undefined, [{ row: 0, column: "a", value: "x", old: "y" }]);
    steps = addCellEdits(steps, "id", [{ key: "7", column: "a", value: "z", old: "y" }]);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toMatchObject({ op: "editCells", key: "id" });
  });
});

describe("reading the edits", () => {
  const steps: RecipeStep[] = [
    trim,
    {
      op: "editCells",
      key: "id",
      cells: [{ key: "7", column: "city", value: "Rome", old: "rome" }],
    },
    { op: "setValues", column: "amount", value: null },
    { op: "deleteRows", rows: [3, 4] },
    { op: "addRows", rows: [{ id: "100", city: null }] },
    {
      op: "editCells",
      cells: [
        { row: 0, column: "name", value: "O'Neil", old: "o'neil" },
        { row: 1, column: "name", value: "", old: null },
      ],
    },
  ];

  it("counts and describes them", () => {
    const n = editCounts(steps);
    expect(n).toEqual({ values: 3, deleted: 2, added: 1, sets: 1 });
    expect(describeCounts(n)).toBe("3 values, 1 column set, 2 rows deleted, 1 row added");
    expect(hasEdits(steps)).toBe(true);
    expect(hasEdits([trim])).toBe(false);
    expect(withoutEdits(steps)).toEqual([trim]);
    expect(editCounts([{ ...steps[1]!, enabled: false }]).values).toBe(0);
  });

  it("marks the last step's rows and the key's values", () => {
    const { byRow, byKey } = editedCells(steps, "id");
    expect([...byRow.keys()]).toEqual([0, 1]);
    expect(byRow.get(0)).toEqual(new Set(["name"]));
    expect(byKey.get("7")).toEqual(new Set(["city"]));
    // Another key: the key's edits aren't these rows.
    expect(editedCells(steps, "code").byKey.size).toBe(0);
  });

  it("knows typed-in values never move rows", () => {
    const edited = addCellEdits([trim], undefined, [{ row: 0, column: "a", value: "x" }]);
    expect(rowShape(edited)).toBe(rowShape([trim]));
    expect(rowShape([...edited, { op: "deleteRows", rows: [0] }])).not.toBe(rowShape([trim]));
  });

  it("writes them as SQL for a table", () => {
    const sql = editsSql(steps, "people", "people.csv");
    expect(sql).toContain(
      `UPDATE "people" SET "city" = 'Rome' WHERE CAST("id" AS VARCHAR) = '7'; -- city was 'rome'`,
    );
    expect(sql).toContain(`INSERT INTO "people" ("id", "city") VALUES ('100', NULL);`);
    expect(sql).toContain("-- Delete 2 rows: rows 4, 5 (by row number)");
    expect(sql).toContain("--   row 1, name: 'o''neil' -> 'O''Neil'");
    expect(sql.split("\n")[0]).toBe("-- DataLiq edits for people.csv: 2 statements.");
  });

  it("writes them as a CSV list of changes", () => {
    const csv = editsCsv(steps).split("\n");
    expect(csv[0]).toBe("change,row,key,column,old,new");
    expect(csv).toContain("edit,,7,city,rome,Rome");
    expect(csv).toContain("delete,4,,,,");
    expect(csv).toContain("add,,,id,,100");
    // Empty text and empty (null) differ.
    expect(csv).toContain('edit,2,,name,,""');
    expect(csv).toContain("set,,,amount,,Set “amount” to empty");
  });
});

describe("checking typed values", () => {
  it("answers by column kind", () => {
    expect(checkValue("42", "integer")).toBeNull();
    expect(checkValue("4.2", "integer")).toMatch(/whole number/);
    expect(checkValue("-1.5e3", "number")).toBeNull();
    expect(checkValue("12,5", "number")).toMatch(/dot for decimals/);
    expect(checkValue("TRUE", "boolean")).toBeNull();
    expect(checkValue("yes", "boolean")).toMatch(/true or false/);
    expect(checkValue("2024-02-29", "date")).toBeNull();
    expect(checkValue("29/02/2024", "date")).toMatch(/YYYY-MM-DD/);
    expect(checkValue("2024-02-29 10:30:00", "timestamp")).toBeNull();
    expect(checkValue("10:30", "time")).toBeNull();
    expect(checkValue("anything", "text")).toBeNull();
    // Empty text empties the cell, whatever the column.
    expect(checkValue("", "integer")).toBeNull();
  });
});

describe("a bad line's values", () => {
  it("splits at the delimiter, keeping quoted values whole", () => {
    expect(splitLine('51,"Smith, Ann","say ""hi""",4', ",")).toEqual([
      "51",
      "Smith, Ann",
      'say "hi"',
      "4",
    ]);
    expect(splitLine("a\tb\t", "\t")).toEqual(["a", "b", ""]);
    expect(splitLine("52,few", ",")).toEqual(["52", "few"]);
  });
});
