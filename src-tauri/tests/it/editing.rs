//! Editing values: typed-in cells, "Set values", deleted and added rows,
//! as recipe steps over people.csv. Each edit changes only what it names:
//! every other value, and the order of the rows, stay as they were.

use std::collections::BTreeMap;

use arrow::array::{Array, AsArray};
use dataliq_lib::engine::{Dataset, DatasetSource, Param, RequestKey};
use dataliq_lib::recipe::{CellEdit, RecipeOutcome, RecipeStep, Step};
use dataliq_lib::view::{Filter, FilterOp};

use crate::filters::{Fx, fx};

type Rows = Vec<Vec<Option<String>>>;

fn on(step: Step) -> RecipeStep {
    RecipeStep {
        step,
        enabled: true,
    }
}

fn apply_to(fx: &Fx, id: &str, steps: &[RecipeStep]) -> RecipeOutcome {
    fx.engine
        .apply_recipe(id, steps, &RequestKey::default())
        .unwrap()
}

fn apply(fx: &Fx, steps: &[RecipeStep]) -> RecipeOutcome {
    apply_to(fx, &fx.dataset.id, steps)
}

/// Every row of the cleaned data, in its order, every value as text.
fn rows(fx: &Fx, out: &RecipeOutcome) -> Rows {
    let cols = out
        .columns
        .iter()
        .map(|c| format!("CAST(\"{}\" AS VARCHAR)", c.name.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(", ");
    let DatasetSource::Query { sql, .. } = &out.dataset.source else {
        panic!("{:?}", out.dataset.source)
    };
    let q = fx
        .engine
        .query(
            &format!("SELECT {cols} FROM {sql}"),
            &[],
            usize::MAX,
            &RequestKey::default(),
        )
        .unwrap();
    let mut all = Vec::new();
    for b in &q.batches {
        for r in 0..b.num_rows() {
            all.push(
                (0..b.num_columns())
                    .map(|c| {
                        let a = b.column(c).as_string::<i32>();
                        (!a.is_null(r)).then(|| a.value(r).to_string())
                    })
                    .collect(),
            );
        }
    }
    all
}

fn file_rows(fx: &Fx) -> Rows {
    rows(fx, &apply(fx, &[]))
}

fn cell(row: u64, column: &str, value: Option<&str>) -> CellEdit {
    CellEdit {
        row: Some(row),
        key: None,
        column: column.into(),
        value: value.map(str::to_string),
        old: None,
    }
}

fn error(out: &RecipeOutcome) -> String {
    out.steps
        .iter()
        .find_map(|s| s.error.clone())
        .unwrap_or_default()
}

#[test]
fn typed_values_change_only_their_cells() {
    let fx = fx();
    let before = file_rows(&fx);
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: None,
            cells: vec![
                cell(0, "name", Some("Soren Smith")),
                cell(3, "amount", Some("12.5")),
                cell(2, "city", Some("first")),
                // A later edit of the same cell wins.
                cell(2, "city", Some("Munich")),
                cell(5, "joined", None),
                cell(6, "name", Some("")),
                cell(7, "active", Some("true")),
            ],
        })],
    );
    assert_eq!(error(&out), "");
    let after = rows(&fx, &out);
    assert_eq!(after.len(), before.len());
    let mut want = before.clone();
    want[0][1] = Some("Soren Smith".into());
    want[3][3] = Some("12.5".into());
    want[2][2] = Some("Munich".into());
    want[5][4] = None;
    // Empty text stays empty text, not NULL.
    want[6][1] = Some(String::new());
    want[7][5] = Some("true".into());
    assert_eq!(after, want);
    // The file's own rows are untouched.
    assert_eq!(file_rows(&fx), before);
}

#[test]
fn values_must_fit_their_column() {
    let fx = fx();
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: None,
            cells: vec![cell(0, "amount", Some("12,5 €"))],
        })],
    );
    assert_eq!(
        error(&out),
        "\"12,5 €\" is not a valid DOUBLE value for \"amount\"."
    );
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: None,
            cells: vec![cell(0, "joined", Some("31/12/2024"))],
        })],
    );
    assert!(error(&out).contains("\"31/12/2024\" is not a valid DATE"));
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: None,
            cells: vec![cell(0, "nope", Some("x"))],
        })],
    );
    assert!(error(&out).contains("no column named \"nope\""));
}

#[test]
fn edits_by_key_follow_their_rows() {
    let fx = fx();
    let before = file_rows(&fx);
    let by_key = |key: &str, column: &str, value: &str| CellEdit {
        row: None,
        key: Some(key.into()),
        column: column.into(),
        value: Some(value.into()),
        old: None,
    };
    // Rows removed before the edit: the key still finds the right row.
    let out = apply(
        &fx,
        &[
            on(Step::DeleteRows {
                key: None,
                rows: vec![0, 1, 2],
                keys: vec![],
            }),
            on(Step::EditCells {
                key: Some("id".into()),
                cells: vec![
                    by_key("4", "city", "Tokyo"),
                    by_key("99999", "city", "nowhere"),
                ],
            }),
        ],
    );
    assert_eq!(error(&out), "");
    let after = rows(&fx, &out);
    assert_eq!(after.len(), before.len() - 3);
    let mut want: Rows = before[3..].to_vec();
    let four = want
        .iter()
        .position(|r| r[0].as_deref() == Some("4"))
        .unwrap();
    want[four][2] = Some("Tokyo".into());
    assert_eq!(after, want);

    // The key column itself isn't edited by key.
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: Some("id".into()),
            cells: vec![by_key("4", "id", "40")],
        })],
    );
    assert!(
        error(&out).contains("edit it by row number"),
        "{}",
        error(&out)
    );
}

#[test]
fn set_values_on_matching_rows() {
    let fx = fx();
    let before = file_rows(&fx);
    let cheap = Filter {
        column: "amount".into(),
        path: None,
        op: FilterOp::Lt {
            value: Param::Float(100.0),
        },
        not: false,
    };
    let out = apply(
        &fx,
        &[on(Step::SetValues {
            column: "city".into(),
            value: Some("Cheap town".into()),
            expression: None,
            filter: Some(cheap.clone()),
        })],
    );
    assert_eq!(error(&out), "");
    let after = rows(&fx, &out);
    for (b, a) in before.iter().zip(&after) {
        let amount: Option<f64> = b[3].as_deref().map(|v| v.parse().unwrap());
        if amount.is_some_and(|x| x < 100.0) {
            assert_eq!(a[2].as_deref(), Some("Cheap town"));
        } else {
            // No amount (the test can't tell) or not cheap: unchanged.
            assert_eq!(a[2], b[2]);
        }
        assert_eq!((&a[..2], &a[3..]), (&b[..2], &b[3..]));
    }

    // A formula, on every row.
    let out = apply(
        &fx,
        &[on(Step::SetValues {
            column: "amount".into(),
            value: None,
            expression: Some("round(amount * 2, 2)".into()),
            filter: None,
        })],
    );
    assert_eq!(error(&out), "");
    for (b, a) in before.iter().zip(rows(&fx, &out)) {
        let doubled = b[3]
            .as_deref()
            .map(|v| (v.parse::<f64>().unwrap() * 2.0 * 100.0).round() / 100.0);
        assert_eq!(a[3].as_deref().map(|v| v.parse::<f64>().unwrap()), doubled);
    }

    // Emptied where it matches; a bad value is named.
    let out = apply(
        &fx,
        &[on(Step::SetValues {
            column: "amount".into(),
            value: None,
            expression: None,
            filter: Some(cheap),
        })],
    );
    assert_eq!(error(&out), "");
    let out = apply(
        &fx,
        &[on(Step::SetValues {
            column: "amount".into(),
            value: Some("lots".into()),
            expression: None,
            filter: None,
        })],
    );
    assert!(error(&out).contains("\"lots\" is not a valid DOUBLE"));
}

#[test]
fn rows_deleted_and_added_keep_the_order() {
    let fx = fx();
    let before = file_rows(&fx);
    let out = apply(
        &fx,
        &[on(Step::DeleteRows {
            key: None,
            rows: vec![1, 4],
            keys: vec![],
        })],
    );
    let want: Rows = before
        .iter()
        .enumerate()
        .filter(|(i, _)| ![1, 4].contains(i))
        .map(|(_, r)| r.clone())
        .collect();
    assert_eq!(rows(&fx, &out), want);

    let out = apply(
        &fx,
        &[on(Step::DeleteRows {
            key: Some("id".into()),
            rows: vec![],
            keys: vec!["2".into(), "5".into()],
        })],
    );
    let want: Rows = before
        .iter()
        .filter(|r| !matches!(r[0].as_deref(), Some("2" | "5")))
        .cloned()
        .collect();
    assert_eq!(rows(&fx, &out), want);

    let new_row = |id: &str, city: Option<&str>| {
        let mut m = BTreeMap::new();
        m.insert("id".to_string(), Some(id.to_string()));
        m.insert("city".to_string(), city.map(str::to_string));
        m
    };
    let out = apply(
        &fx,
        &[on(Step::AddRows {
            rows: vec![new_row("1001", Some("Oslo")), new_row("1002", None)],
        })],
    );
    assert_eq!(error(&out), "");
    let after = rows(&fx, &out);
    assert_eq!(&after[..before.len()], &before[..]);
    assert_eq!(
        after[before.len()],
        vec![
            Some("1001".into()),
            None,
            Some("Oslo".into()),
            None,
            None,
            None
        ]
    );
    assert_eq!(after[before.len() + 1][0].as_deref(), Some("1002"));
    assert_eq!(out.dataset.row_count, before.len() as u64 + 2);

    let out = apply(
        &fx,
        &[on(Step::AddRows {
            rows: vec![new_row("not a number", None)],
        })],
    );
    assert!(error(&out).contains("is not a valid BIGINT value for \"id\""));
}

#[test]
fn exact_values_stay_exact() {
    let fx = fx();
    // Values that spreadsheets change: long IDs, leading zeros, decimals.
    let source = DatasetSource::Query {
        sql: "(SELECT * FROM (VALUES \
              (9007199254740993::BIGINT, '00123', 0.1::DECIMAL(20,10), 'a'), \
              (9223372036854775807::BIGINT, '000', 12345678901.0000000001::DECIMAL(22,10), 'b')) \
              AS t(id, code, price, note))"
            .into(),
        params: vec![],
    };
    fx.engine.datasets.insert(Dataset {
        id: "exact".into(),
        source,
        row_count: 2,
        cached: false,
    });
    let out = apply_to(
        &fx,
        "exact",
        &[on(Step::EditCells {
            key: None,
            cells: vec![
                cell(0, "note", Some("edited")),
                cell(1, "id", Some("-9223372036854775808")),
            ],
        })],
    );
    assert_eq!(error(&out), "");
    assert_eq!(
        rows(&fx, &out),
        vec![
            vec![
                Some("9007199254740993".into()),
                Some("00123".into()),
                Some("0.1000000000".into()),
                Some("edited".into()),
            ],
            vec![
                Some("-9223372036854775808".into()),
                Some("000".into()),
                Some("12345678901.0000000001".into()),
                Some("b".into()),
            ],
        ]
    );
}

#[test]
fn edit_steps_run_as_a_standalone_script() {
    let fx = fx();
    let steps = [
        on(Step::EditCells {
            key: None,
            cells: vec![cell(0, "name", Some("O'Neil"))],
        }),
        on(Step::DeleteRows {
            key: None,
            rows: vec![1],
            keys: vec![],
        }),
    ];
    let app = apply(&fx, &steps);
    let path =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/csv/people.csv");
    let reader = dataliq_lib::sources::Source::new(&path, Default::default())
        .unwrap()
        .resolve_dialect(&fx.engine)
        .unwrap()
        .reader_display_sql()
        .unwrap();
    let script = fx
        .engine
        .recipe_script(&fx.dataset.id, &steps, &reader, &[])
        .unwrap();
    let conn = duckdb::Connection::open_in_memory().unwrap();
    let mut stmt = conn
        .prepare(&format!(
            "SELECT CAST(name AS VARCHAR) FROM ({})",
            script.trim_end_matches(';')
        ))
        .unwrap();
    let names: Vec<Option<String>> = stmt
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let want: Vec<Option<String>> = rows(&fx, &app).into_iter().map(|r| r[1].clone()).collect();
    assert_eq!(names, want);
    assert_eq!(names[0].as_deref(), Some("O'Neil"));
}

#[test]
fn view_rows_are_found_as_file_rows() {
    use dataliq_lib::view::{SortKey, ViewSpec};
    let fx = fx();
    let before = file_rows(&fx);
    let key = RequestKey::default();
    // Unfiltered: positions are the view's own.
    let refs = fx
        .engine
        .row_refs(
            &fx.dataset.id,
            &ViewSpec::default(),
            10,
            13,
            &["name".into()],
            Some("id"),
            &key,
        )
        .unwrap();
    let found: Vec<u64> = refs.iter().map(|r| r.row).collect();
    assert_eq!(found, [10, 11, 12]);
    for r in &refs {
        assert_eq!(r.values[0], before[r.row as usize][1]);
        assert_eq!(r.key, before[r.row as usize][0]);
    }
    // Filtered and sorted: each view row maps back to its file row.
    let spec = ViewSpec {
        filters: vec![Filter {
            column: "city".into(),
            path: None,
            op: FilterOp::Equals {
                value: Param::Text("Paris".into()),
            },
            not: false,
        }],
        sort: vec![SortKey {
            column: "amount".into(),
            descending: true,
        }],
        ..ViewSpec::default()
    };
    let refs = fx
        .engine
        .row_refs(
            &fx.dataset.id,
            &spec,
            0,
            5,
            &["city".into(), "amount".into()],
            None,
            &key,
        )
        .unwrap();
    assert_eq!(refs.len(), 5);
    let mut want: Vec<(usize, f64)> = before
        .iter()
        .enumerate()
        .filter(|(_, r)| r[2].as_deref() == Some("Paris"))
        .filter_map(|(i, r)| r[3].as_deref().map(|a| (i, a.parse::<f64>().unwrap())))
        .collect();
    want.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(&b.0)));
    for (r, (i, _)) in refs.iter().zip(&want) {
        assert_eq!(r.row as usize, *i);
        assert_eq!(r.values[0].as_deref(), Some("Paris"));
        assert_eq!(r.values[1], before[*i][3]);
    }
    // An edit made through a found row lands on that row.
    let first = &refs[0];
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: None,
            cells: vec![cell(first.row, "city", Some("Lyon"))],
        })],
    );
    assert_eq!(
        rows(&fx, &out)[first.row as usize][2].as_deref(),
        Some("Lyon")
    );
    // Too many at once is refused.
    assert!(
        fx.engine
            .row_refs(
                &fx.dataset.id,
                &ViewSpec::default(),
                0,
                200_000,
                &[],
                None,
                &key
            )
            .is_err()
    );
}

#[test]
fn key_columns_are_checked() {
    let fx = fx();
    let key = RequestKey::default();
    let id = fx.engine.key_check(&fx.dataset.id, "id", &key).unwrap();
    assert_eq!((id.rows, id.distinct, id.empty), (1000, 1000, 0));
    let city = fx.engine.key_check(&fx.dataset.id, "city", &key).unwrap();
    assert!(city.distinct < 20, "{city:?}");
    assert!(fx.engine.key_check(&fx.dataset.id, "nope", &key).is_err());
}

#[test]
fn bad_lines_are_listed_as_written() {
    use dataliq_lib::sources::{OpenOptions, Source};
    let fx = fx();
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.csv");
    let mut text = String::from("id,name,amount\n");
    for i in 1..=50 {
        text.push_str(&format!("{i},name {i},{i}.5\n"));
    }
    text.push_str("51,too,many,values\n52,few\n53,\"ok, quoted\",1.0\n");
    std::fs::write(&path, text).unwrap();
    let mut options = OpenOptions::default();
    options.csv.ignore_errors = true;
    let source = Source::new(&path, options)
        .unwrap()
        .resolve_dialect(&fx.engine)
        .unwrap();
    let bad = source.bad_lines(&fx.engine, 100).unwrap();
    assert_eq!(bad.total, 2, "{bad:?}");
    assert_eq!(bad.good_rows, 51);
    assert_eq!(bad.lines[0].line, 52);
    assert_eq!(bad.lines[0].text, "51,too,many,values");
    assert_eq!(bad.lines[0].reason, "TOO MANY COLUMNS");
    assert_eq!(bad.lines[1].line, 53);
    assert_eq!(bad.lines[1].text, "52,few");
    assert_eq!(bad.lines[1].reason, "MISSING COLUMNS");
    // Listed again from the same session: same answer.
    assert_eq!(source.bad_lines(&fx.engine, 1).unwrap().lines.len(), 1);
}

#[test]
fn edited_data_is_saved_only_as_a_new_file() {
    use dataliq_lib::export::{self, ExportFormat, ExportRequest, Exports};
    use dataliq_lib::view::ViewSpec;
    let fx = fx();
    let dir = tempfile::tempdir().unwrap();
    let opened = dir.path().join("people.csv");
    std::fs::write(&opened, "id\n1\n").unwrap();
    let out = apply(
        &fx,
        &[on(Step::EditCells {
            key: None,
            cells: vec![cell(0, "name", Some("Edited"))],
        })],
    );
    let request = |path: std::path::PathBuf| ExportRequest {
        dataset_id: out.dataset.id.clone(),
        spec: ViewSpec::default(),
        labels: Default::default(),
        path,
        format: ExportFormat::Csv,
        options: Default::default(),
        total_rows: None,
        opened: vec![opened.clone()],
        source_path: Some(opened.clone()),
    };
    let run =
        |req: &ExportRequest| export::export(&fx.engine, &Exports::default(), req, "j", &|_| {});
    // Never over the opened file, however its path is written.
    let same = dir.path().join(".").join("people.csv");
    let err = run(&request(same)).unwrap_err().to_string();
    assert!(err.contains("never changes the files it opens"), "{err}");
    assert_eq!(std::fs::read_to_string(&opened).unwrap(), "id\n1\n");

    // A new file is written whole.
    let target = dir.path().join("people-edited.csv");
    let done = run(&request(target.clone())).unwrap();
    assert_eq!(done.rows, 1000);
    let written = std::fs::read_to_string(&target).unwrap();
    assert!(
        written.lines().nth(1).unwrap().contains("Edited"),
        "{written}"
    );

    // A file open in another app isn't written over.
    std::fs::write(dir.path().join(".~lock.people-edited.csv#"), "x").unwrap();
    let err = run(&request(target.clone())).unwrap_err().to_string();
    assert!(err.contains("is open in LibreOffice"), "{err}");
    std::fs::remove_file(dir.path().join(".~lock.people-edited.csv#")).unwrap();
    // Nor one another holder has locked; once let go, it is replaced.
    let other = std::fs::File::options()
        .read(true)
        .write(true)
        .open(&target)
        .unwrap();
    other.lock().unwrap();
    assert!(
        run(&request(target.clone()))
            .unwrap_err()
            .to_string()
            .contains("is open in another app")
    );
    // Closed there (on Windows, unlocking isn't enough while it's still open for writing).
    drop(other);
    assert!(run(&request(target.clone())).is_ok());
    assert!(!dir.path().join("people-edited.csv.partial").exists());
}
