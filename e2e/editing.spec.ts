import { expect, test, type Page } from "@playwright/test";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { fileShown, gridCell, mockTauri } from "./tauri-mock";

type Cell = { row?: number; key?: string; column: string; value: string | null; old?: string };
type Step = Record<string, unknown> & { op: string; enabled?: boolean; cells?: Cell[] };

/** The steps the backend was last asked to apply. */
let applied: Step[] = [];

const nameAt = (row: number) => `name ${row + 1}`;

/** The edited value of a cell, if the applied steps edited it. */
function editedName(row: number): string | null | undefined {
  let out: string | null | undefined;
  for (const s of applied)
    if (s.op === "editCells" && s.enabled !== false)
      for (const c of s.cells ?? [])
        if (c.column === "name" && (c.row === row || c.key === String(row + 1))) out = c.value;
  return out;
}

function buildPage(start: number, count: number, datasetId: string): string {
  const edited = datasetId.startsWith("recipe-");
  const table = tableFromArrays({
    id: BigInt64Array.from({ length: count }, (_, i) => BigInt(start + i + 1)),
    name: Array.from({ length: count }, (_, i) => {
      const v = edited ? editedName(start + i) : undefined;
      return v === undefined ? nameAt(start + i) : v;
    }),
    amount: Float64Array.from({ length: count }, (_, i) => (start + i) * 0.5),
    joined: Array.from({ length: count }, () => new Date(Date.UTC(2024, 0, 31))),
  });
  return Buffer.from(tableToIPC(table, "stream")).toString("base64");
}

function recipes(steps: Step[]) {
  applied = steps;
  return {
    rowCount: 1000,
    columns: [
      { name: "id", type: "BIGINT" },
      { name: "name", type: "VARCHAR" },
      { name: "amount", type: "DOUBLE" },
      { name: "joined", type: "DATE" },
    ],
    steps: steps.map(() => ({ error: null, failed: null, skipped: false })),
  };
}

/** The view rows as file rows (the view is the file's own order here). */
function rowRefs(args: Record<string, unknown>) {
  const start = Number(args.start);
  const columns = args.columns as string[];
  return Array.from({ length: Number(args.end) - start }, (_, i) => {
    const row = start + i;
    return {
      row,
      key: args.key ? String(row + 1) : null,
      values: columns.map((c) =>
        c === "name" ? (editedName(row) ?? nameAt(row)) : c === "id" ? String(row + 1) : null,
      ),
    };
  });
}

type Invoke = { cmd: string; args: Record<string, unknown> };
const invokes = (page: Page, cmd: string) =>
  page.evaluate(
    (c) =>
      (window as unknown as { __invokes: Invoke[] }).__invokes
        .filter((i) => i.cmd === c)
        .map((i) => i.args),
    cmd,
  );

async function open(page: Page, more: Partial<Parameters<typeof mockTauri>[1]> = {}) {
  applied = [];
  await mockTauri(page, {
    ...more,
    dialogPaths: ["/data/comma.csv"],
    savePaths: ["/data/comma-edited.csv"],
    datasets: { "/data/comma.csv": 1000 },
    fetchRows: buildPage,
    views: () => 1000,
    recipes,
    rowRefs,
  });
  await page.goto("/");
  await page
    .getByRole("main")
    .getByRole("button", { name: /Open file/ })
    .click();
  await expect(page.getByRole("contentinfo").getByRole("status")).toContainText("1,000 rows");
  await fileShown(page);
  await expect(gridCell(page, "name 1")).toBeAttached();
}

/** Clicks a cell by its place: row (from 0) of the "name" column. */
async function clickName(page: Page, row: number) {
  const box = (await page.getByTestId("data-grid").boundingBox())!;
  // Row markers (~40 px), "id" (90 px), then "name"; header 46 px, rows 28 px.
  await page.mouse.click(box.x + 180, box.y + 46 + 28 * row + 14);
  await expect(page.locator(`#glide-cell-2-${row}`)).toHaveAttribute("aria-selected", "true");
}

const bar = (page: Page) => page.getByRole("region", { name: "Edits" });

/** Types `text` into a cell: select it, Enter opens the editor (value selected), Enter saves. */
async function typeInto(page: Page, row: number, text: string, x = 180) {
  const box = (await page.getByTestId("data-grid").boundingBox())!;
  await page.mouse.click(box.x + x, box.y + 46 + 28 * row + 14);
  // The cell is selected (Glide's mirror of it: column 2 is "name", 3 "amount").
  const col = x < 302 ? 2 : 3;
  await expect(page.locator(`#glide-cell-${col}-${row}`)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  const editor = page.locator("#portal textarea");
  await expect(editor).toBeFocused();
  await page.keyboard.type(text, { delay: 10 });
  await expect(editor).toHaveValue(text);
  // As a person would: the editor takes the last key before Enter.
  await page.waitForTimeout(50);
  await page.keyboard.press("Enter");
  await expect(editor).toBeHidden();
}

test("type a value into a cell: it is an edit step, the file isn't changed", async ({ page }) => {
  await open(page);
  await typeInto(page, 2, "Ann Smith");

  await expect(gridCell(page, "Ann Smith")).toBeAttached();
  await expect(bar(page)).toContainText("Edited: 1 value");
  await expect(bar(page)).toContainText("The opened file is never changed.");
  const last = (await invokes(page, "apply_recipe")).at(-1)!;
  expect(last.steps).toEqual([
    { op: "editCells", cells: [{ row: 2, column: "name", value: "Ann Smith", old: "name 3" }] },
  ]);
  // The row was found as a row of the file.
  expect((await invokes(page, "row_refs")).at(-1)).toMatchObject({
    start: 2,
    end: 3,
    columns: ["name"],
  });

  // Delete empties a cell; it joins the same step.
  await clickName(page, 4);
  await page.keyboard.press("Delete");
  await expect(bar(page)).toContainText("Edited: 2 values");
  expect((await invokes(page, "apply_recipe")).at(-1)!.steps).toEqual([
    {
      op: "editCells",
      cells: [
        { row: 2, column: "name", value: "Ann Smith", old: "name 3" },
        { row: 4, column: "name", value: null, old: "name 5" },
      ],
    },
  ]);

  // Undo takes the last edit back.
  await page.keyboard.press("Control+z");
  await expect(bar(page)).toContainText("Edited: 1 value");
  await page.keyboard.press("Control+z");
  await expect(bar(page)).toBeHidden();
  await expect(gridCell(page, "name 3")).toBeAttached();
});

test("edited rows are saved as a new file, never over the opened one", async ({ page }) => {
  await open(page);
  await typeInto(page, 0, "First");
  await expect(bar(page)).toContainText("Edited: 1 value");

  await bar(page).getByRole("button", { name: "Save as new file…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /^Export/ }).click();
  await expect.poll(async () => (await invokes(page, "export_view")).length).toBeGreaterThan(0);
  const request = (await invokes(page, "export_view")).at(-1)!.request as Record<string, unknown>;
  expect(request.sourcePath).toBe("/data/comma.csv");
  expect(request.opened).toContain("/data/comma.csv");
  expect(request.path).toBe("/data/comma-edited.csv");
});

test("edits by a key column, and the fix saved as SQL", async ({ page }) => {
  await open(page);
  await typeInto(page, 1, "Xavier");
  await expect(bar(page)).toBeVisible();
  await bar(page).getByRole("combobox", { name: "Edits find their rows by" }).selectOption("id");
  await expect(bar(page)).toContainText("unique");

  await typeInto(page, 3, "Bob");
  await expect(bar(page)).toContainText("Edited: 2 values");
  const steps = (await invokes(page, "apply_recipe")).at(-1)!.steps as Step[];
  expect(steps.at(-1)).toEqual({
    op: "editCells",
    key: "id",
    cells: [{ key: "4", column: "name", value: "Bob", old: "name 4" }],
  });

  await bar(page)
    .getByRole("button", { name: /Save the fix/ })
    .click();
  await page.getByRole("menuitem", { name: /As SQL/ }).click();
  await expect.poll(async () => (await invokes(page, "save_edits")).length).toBe(1);
  const saved = (await invokes(page, "save_edits"))[0]!;
  expect(String(saved.text)).toContain(
    `UPDATE "comma" SET "name" = 'Bob' WHERE CAST("id" AS VARCHAR) = '4'; -- name was 'name 4'`,
  );
  expect(saved.opened).toContain("/data/comma.csv");
});

test("a value that doesn't fit its column is refused while typing", async ({ page }) => {
  await open(page);
  // The "amount" column: after "id" (90) and "name".
  await typeInto(page, 0, "12,5", 330);
  await expect(page.getByText(/“12,5” isn't a value for amount: Type a number/)).toBeVisible();
  expect(await invokes(page, "apply_recipe")).toHaveLength(0);
});

test("bad lines are listed as written, and one is fixed and added as a row", async ({ page }) => {
  await open(page, {
    badLines: {
      total: 2,
      goodRows: 998,
      elapsedMs: 12,
      lines: [
        {
          line: 52,
          reason: "TOO MANY COLUMNS",
          column: null,
          text: "51,Ann,1.5,2024-01-31,extra",
          message: "",
        },
        { line: 90, reason: "MISSING COLUMNS", column: null, text: '89,"Smith, Bo"', message: "" },
      ],
    },
  });
  await page.getByRole("combobox", { name: "Search commands" }).click();
  await page.keyboard.type("bad lines");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Bad lines in comma.csv" });
  await expect(dialog).toContainText("2 lines don't fit the columns (998 rows read fine)");
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  await expect(dialog).toContainText("Line 52 · Too many values");
  await expect(dialog).toContainText("51,Ann,1.5,2024-01-31,extra");
  await expect(dialog).toContainText("Line 90 · Too few values");

  // Fix the second line: its values (quotes removed) start the new row.
  await dialog.getByRole("button", { name: "Fix and add…" }).nth(1).click();
  const add = page.getByRole("dialog", { name: "Add a row" });
  await expect(add.getByLabel("id")).toHaveValue("89");
  await expect(add.getByLabel("name")).toHaveValue("Smith, Bo");
  await add.getByLabel("amount").fill("12.5");
  await add.getByRole("button", { name: "Add row" }).click();
  await expect(bar(page)).toContainText("1 row added");
  expect((await invokes(page, "apply_recipe")).at(-1)!.steps).toEqual([
    { op: "addRows", rows: [{ id: "89", name: "Smith, Bo", amount: "12.5" }] },
  ]);
});
