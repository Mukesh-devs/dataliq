//! Rows of a view as rows of its dataset, for editing: where each one is
//! among the dataset's rows (its position, 0-based, in their order), its
//! key value, and its values as exact text. An edit names its row by that
//! position (or key), whatever the view's filters and sort.

use serde::Serialize;

use super::{Relation, ViewSpec, build};
use crate::engine::sql::quote_ident;
use crate::engine::{DatasetSource, Engine, RequestKey};
use crate::error::{AppError, Result};

/// Most rows one request may name (a paste of a big block).
pub const MAX_ROW_REFS: u64 = 100_000;

/// The dataset position of each row (not a name users have).
const ROW: &str = "__dataliq_row";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowRef {
    /// Position among the dataset's rows (0-based, in their order).
    pub row: u64,
    /// The key column's value as text, when a key was asked for.
    pub key: Option<String>,
    /// The asked columns' values as text (`CAST(… AS VARCHAR)`, exact:
    /// long integers and decimals keep every digit); null for NULL.
    pub values: Vec<Option<String>>,
}

/// What a column would be like as the key edits find their rows by.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyCheck {
    pub rows: u64,
    /// Distinct key values (NULL not counted).
    pub distinct: u64,
    /// Rows with no key value: they can't be edited by key.
    pub empty: u64,
}

impl Engine {
    /// The rows at positions `[start, end)` of the view `spec` over dataset
    /// `id`, as rows of the dataset, with the values of `columns` and of
    /// `key` (as text).
    #[allow(clippy::too_many_arguments)]
    pub fn row_refs(
        &self,
        id: &str,
        spec: &ViewSpec,
        start: u64,
        end: u64,
        columns: &[String],
        key: Option<&str>,
        req: &RequestKey,
    ) -> Result<Vec<RowRef>> {
        let end = end.max(start);
        if end - start > MAX_ROW_REFS {
            return Err(AppError::Query(format!(
                "Change at most {MAX_ROW_REFS} rows at once; use Set values for more."
            )));
        }
        let base = self.datasets.get(id)?;
        let schema = self.dataset_columns(id)?;
        let has = |name: &str| -> Result<String> {
            schema
                .iter()
                .find(|c| c.name == name)
                .map(|c| quote_ident(&c.name))
                .ok_or_else(|| AppError::Query(format!("There is no column named \"{name}\".")))
        };
        let mut picked = Vec::new();
        for c in columns {
            picked.push(format!("CAST({} AS VARCHAR)", has(c)?));
        }
        let key_expr = match key {
            Some(k) => format!("CAST({} AS VARCHAR)", has(k)?),
            None => "NULL::VARCHAR".into(),
        };
        let rel = Relation::of(&base.source);
        let row = quote_ident(ROW);
        // Tables number their rows; other data is numbered in its order. The
        // grid's view breaks sort ties by the same number over a table.
        let (numbered, row_order) = match &base.source {
            DatasetSource::Table(_) | DatasetSource::Materialized { .. } => (
                format!("(SELECT *, rowid AS {row} FROM {})", rel.sql),
                Some(row.clone()),
            ),
            _ => (
                format!(
                    "(SELECT *, row_number() OVER () - 1 AS {row} FROM {})",
                    rel.sql
                ),
                None,
            ),
        };
        let view = build(
            &ViewSpec {
                columns: None,
                ..spec.clone()
            },
            &Relation {
                sql: numbered,
                params: rel.params,
                row_order,
            },
            &schema,
        )?;
        let mut select = vec![format!("{row}::BIGINT"), key_expr];
        select.extend(picked);
        let sql = format!(
            "SELECT {} FROM ({} LIMIT {} OFFSET {start}) AS __dl_v",
            select.join(", "),
            view.select,
            end - start
        );
        let out = self.query(&sql, &view.params, usize::MAX, req)?;
        let mut refs = Vec::with_capacity((end - start) as usize);
        for b in &out.batches {
            use arrow::array::{Array, AsArray};
            let rows = b.column(0).as_primitive::<arrow::datatypes::Int64Type>();
            let text = |c: usize, r: usize| {
                let a = b.column(c).as_string::<i32>();
                (!a.is_null(r)).then(|| a.value(r).to_string())
            };
            for r in 0..b.num_rows() {
                refs.push(RowRef {
                    row: rows.value(r) as u64,
                    key: text(1, r),
                    values: (0..columns.len()).map(|c| text(2 + c, r)).collect(),
                });
            }
        }
        Ok(refs)
    }

    /// How well `column` of dataset `id` names its rows.
    pub fn key_check(&self, id: &str, column: &str, req: &RequestKey) -> Result<KeyCheck> {
        let base = self.datasets.get(id)?;
        let schema = self.dataset_columns(id)?;
        let meta = schema
            .iter()
            .find(|c| c.name == column)
            .ok_or_else(|| AppError::Query(format!("There is no column named \"{column}\".")))?;
        let q = quote_ident(&meta.name);
        let rel = Relation::of(&base.source);
        let sql = format!(
            "SELECT count(*)::BIGINT, count(DISTINCT {q})::BIGINT, \
             count(*) FILTER ({q} IS NULL)::BIGINT FROM {}",
            rel.sql
        );
        let out = self.query(&sql, &rel.params, 1, req)?;
        let b = out
            .batches
            .first()
            .ok_or_else(|| AppError::Internal("key check returned no rows".into()))?;
        let at = |c: usize| {
            use arrow::array::AsArray;
            b.column(c)
                .as_primitive::<arrow::datatypes::Int64Type>()
                .value(0) as u64
        };
        Ok(KeyCheck {
            rows: at(0),
            distinct: at(1),
            empty: at(2),
        })
    }
}
