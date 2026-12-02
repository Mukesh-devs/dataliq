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
