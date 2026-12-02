//! One cleaning step as SQL over the previous step's query. Column names
//! reach SQL only through `quote_ident` after being checked against the
//! current schema; user values are inlined as safely quoted literals, so a
//! recipe is one standalone query (it can be copied as a script).

use super::{Case, DateUnit, NewType, Step};
use crate::engine::Param;
use crate::engine::sql::{inline_params, literal, quote_ident};
use crate::error::{AppError, Result};
use crate::sources::ColumnMeta;
use crate::view::{Filter, ProfileKind, Relation, ViewSpec, build};

/// Row position kept while removing duplicates (not a name users have).
const POS: &str = "__dataliq_pos";

fn column<'a>(schema: &'a [ColumnMeta], name: &str) -> Result<&'a ColumnMeta> {
    schema
        .iter()
        .find(|c| c.name == name)
        .ok_or_else(|| AppError::Query(format!("There is no column named \"{name}\".")))
}

fn text(s: &str) -> String {
    literal(&Param::Text(s.to_string()))
}

/// Every column in order, `f` choosing a new expression (or none) for some.
fn project(schema: &[ColumnMeta], f: impl Fn(&ColumnMeta) -> Option<String>) -> String {
    schema
        .iter()
        .map(|c| {
            let q = quote_ident(&c.name);
            match f(c) {
                Some(expr) => format!("{expr} AS {q}"),
                None => q,
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn check_new_name(schema: &[ColumnMeta], name: &str, except: Option<&str>) -> Result<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::Query("Give the column a name.".into()));
    }
    if name == POS {
        return Err(AppError::Query(format!(
            "\"{POS}\" is a name DataLiq uses itself."
        )));
    }
    if schema
        .iter()
        .any(|c| c.name.eq_ignore_ascii_case(name) && Some(c.name.as_str()) != except)
    {
        return Err(AppError::Query(format!(
            "There is already a column named \"{name}\"."
        )));
    }
    Ok(())
}

fn require_text(meta: &ColumnMeta, what: &str) -> Result<()> {
    if ProfileKind::of(&meta.r#type) == ProfileKind::Text {
        Ok(())
    } else {
        Err(AppError::Query(format!(
            "{what} works on text columns; \"{}\" is {}.",
            meta.name, meta.r#type
        )))
    }
}

/// The DuckDB type for a "change type" step.
pub fn duckdb_type(t: NewType) -> &'static str {
    match t {
        NewType::Integer => "BIGINT",
        NewType::Number => "DOUBLE",
        NewType::Text => "VARCHAR",
        NewType::Date => "DATE",
        NewType::Timestamp => "TIMESTAMP",
        NewType::Boolean => "BOOLEAN",
    }
}

/// `col` converted to `to`: NULL where it can't be (counted by the step).
pub fn convert(col: &str, meta: &ColumnMeta, to: NewType, format: Option<&str>) -> String {
    let format = format.filter(|f| !f.trim().is_empty());
    match (to, format) {
        (NewType::Date | NewType::Timestamp, Some(f))
            if ProfileKind::of(&meta.r#type) == ProfileKind::Text =>
        {
            let parsed = format!("try_strptime({col}, {})", text(f));
            if to == NewType::Date {
                format!("CAST({parsed} AS DATE)")
            } else {
                parsed
            }
        }
        _ => format!("TRY_CAST({col} AS {})", duckdb_type(to)),
    }
}

/// Most typed-in values one step holds (a paste of a big block); beyond
/// that, "Set values" changes a whole column at once.
pub const MAX_TYPED_VALUES: usize = 100_000;

/// A column values can be typed into: not a nested one (lists, records).
fn require_typable(meta: &ColumnMeta) -> Result<()> {
    let t = meta.r#type.to_ascii_uppercase();
    if t.ends_with(']') || ["STRUCT", "MAP", "UNION"].iter().any(|n| t.starts_with(n)) {
        return Err(AppError::Query(format!(
            "Values can't be typed into \"{}\": it holds nested values ({}).",
            meta.name, meta.r#type
        )));
    }
    Ok(())
}

/// `value` as a literal of the column's type; none is empty (NULL).
fn typed(value: Option<&str>, meta: &ColumnMeta) -> String {
    match value {
        Some(v) => format!("CAST({} AS {})", text(v), meta.r#type),
        None => format!("CAST(NULL AS {})", meta.r#type),
    }
}

/// The text values a step reads as its columns' types, by column (checked
/// before the step runs, so a bad one is named instead of failing the query).
pub(crate) fn typed_values<'a>(
    step: &'a Step,
    schema: &'a [ColumnMeta],
) -> Vec<(&'a ColumnMeta, Vec<&'a str>)> {
    let mut out: Vec<(&ColumnMeta, Vec<&str>)> = Vec::new();
    let mut add = |name: &str, value: &'a str| {
        let Some(meta) = schema.iter().find(|c| c.name == name) else {
            return;
        };
        match out.iter_mut().find(|(m, _)| m.name == meta.name) {
            Some((_, values)) => values.push(value),
            None => out.push((meta, vec![value])),
        }
    };
    match step {
        Step::EditCells { cells, .. } => {
            for c in cells {
                if let Some(v) = &c.value {
                    add(&c.column, v);
                }
            }
        }
        Step::SetValues {
            column,
            value: Some(v),
            expression: None,
            ..
        } => add(column, v),
        Step::AddRows { rows } => {
            for row in rows {
                for (name, v) in row {
                    if let Some(v) = v {
                        add(name, v);
                    }
                }
            }
        }
        _ => {}
    }
    out
}

/// Which row an edit is for: its position, or its key value.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum RowId {
    At(u64),
    Key(String),
}

impl RowId {
    fn sql(&self) -> String {
        match self {
            RowId::At(n) => format!("{n}::BIGINT"),
            RowId::Key(k) => text(k),
        }
    }
}

/// The rows of `prev` with each one's position (0-based, in order) as [`POS`].
fn numbered(prev: &str) -> String {
    format!(
        "(SELECT *, row_number() OVER () - 1 AS {} FROM {prev})",
        quote_ident(POS)
    )
}

fn edit_cells_sql(
    key: Option<&str>,
    cells: &[super::CellEdit],
    prev: &str,
    schema: &[ColumnMeta],
) -> Result<String> {
    if cells.len() > MAX_TYPED_VALUES {
        return Err(AppError::Query(format!(
            "One change holds at most {MAX_TYPED_VALUES} values; use Set values for a whole column."
        )));
    }
    if cells.is_empty() {
        return Ok(format!("SELECT * FROM {prev}"));
    }
    let key = key
        .map(|k| column(schema, k).map(|m| m.name.as_str()))
        .transpose()?;
    // The edited columns, in the file's order, and each row's last values.
    let mut edited: Vec<usize> = Vec::new();
    let mut rows: std::collections::BTreeMap<RowId, Vec<Option<Option<&str>>>> =
        std::collections::BTreeMap::new();
    for cell in cells {
        let i = schema
            .iter()
            .position(|c| c.name == cell.column)
            .ok_or_else(|| {
                AppError::Query(format!("There is no column named \"{}\".", cell.column))
            })?;
        require_typable(&schema[i])?;
        if Some(cell.column.as_str()) == key {
            return Err(AppError::Query(format!(
                "\"{}\" is the column edits find their rows by; edit it by row number instead.",
                cell.column
            )));
        }
        let id = match (key, cell.row, &cell.key) {
            (None, Some(n), _) => RowId::At(n),
            (Some(_), _, Some(k)) => RowId::Key(k.clone()),
            (None, None, _) => {
                return Err(AppError::Query("An edit is missing its row.".into()));
            }
            (Some(_), _, None) => {
                return Err(AppError::Query("An edit is missing its key value.".into()));
            }
        };
        if !edited.contains(&i) {
            edited.push(i);
        }
        let slot = edited.iter().position(|&e| e == i).unwrap();
        let values = rows.entry(id).or_default();
        if values.len() <= slot {
            values.resize(slot + 1, None);
        }
        values[slot] = Some(cell.value.as_deref());
    }
    let mut order: Vec<usize> = (0..edited.len()).collect();
    order.sort_by_key(|&s| edited[s]);

    let id_col = quote_ident("__dataliq_id");
    let set = |s: usize| quote_ident(&format!("__dataliq_set_{s}"));
    let val = |s: usize| quote_ident(&format!("__dataliq_v_{s}"));
    let values = rows
        .iter()
        .map(|(id, vals)| {
            let mut parts = vec![id.sql()];
            for &s in &order {
                let meta = &schema[edited[s]];
                match vals.get(s).copied().flatten() {
                    Some(v) => {
                        parts.push("TRUE".into());
                        parts.push(typed(v, meta));
                    }
                    None => {
                        parts.push("FALSE".into());
                        parts.push(typed(None, meta));
                    }
                }
            }
            format!("({})", parts.join(", "))
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut names = vec![id_col.clone()];
    for &s in &order {
        names.push(set(s));
        names.push(val(s));
    }
    let projection = schema
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let q = quote_ident(&c.name);
            match edited.iter().position(|&e| e == i) {
                Some(s) => format!(
                    "CASE WHEN __dl_e.{} THEN __dl_e.{} ELSE __dl_s.{q} END AS {q}",
                    set(s),
                    val(s)
                ),
                None => format!("__dl_s.{q}"),
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let pos = quote_ident(POS);
    let on = match key {
        None => format!("__dl_s.{pos} = __dl_e.{id_col}"),
        Some(k) => format!(
            "CAST(__dl_s.{} AS VARCHAR) = __dl_e.{id_col}",
            quote_ident(k)
        ),
    };
    // The join may reorder rows: they go back to their order by position.
    Ok(format!(
        "SELECT {projection} FROM {} AS __dl_s LEFT JOIN (VALUES {values}) AS __dl_e({}) ON {on} \
         ORDER BY __dl_s.{pos}",
        numbered(prev),
        names.join(", ")
    ))
}

fn set_values_sql(
    name: &str,
    value: Option<&str>,
    expression: Option<&str>,
    filter: Option<&Filter>,
    prev: &str,
    schema: &[ColumnMeta],
) -> Result<String> {
    let meta = column(schema, name)?;
    let new = match expression.map(str::trim) {
        Some("") => return Err(AppError::Query("Type a SQL expression.".into())),
        Some(e) if e.contains(';') => {
            return Err(AppError::Query(
                "A formula is one expression, without ';'.".into(),
            ));
        }
        Some(e) => format!("({e})"),
        None => {
            require_typable(meta)?;
            typed(value, meta)
        }
    };
    let expr = match filter {
        Some(f) => {
            column(schema, &f.column)?;
            // Rows where the test can't tell (NULL) keep their value.
            let test = crate::view::condition(f, schema)?;
            format!("CASE WHEN {test} THEN {new} ELSE {} END", quote_ident(name))
        }
        None => new,
    };
    Ok(format!(
        "SELECT {} FROM {prev}",
        project(schema, |c| (c.name == name).then(|| expr.clone()))
    ))
}

fn delete_rows_sql(
    key: Option<&str>,
    rows: &[u64],
    keys: &[String],
    prev: &str,
    schema: &[ColumnMeta],
) -> Result<String> {
    let pos = quote_ident(POS);
    match key {
        None if rows.is_empty() => Ok(format!("SELECT * FROM {prev}")),
        None => {
            let list = rows
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            Ok(format!(
                "SELECT * EXCLUDE ({pos}) FROM {} WHERE {pos} NOT IN ({list}) ORDER BY {pos}",
                numbered(prev)
            ))
        }
        Some(_) if keys.is_empty() => Ok(format!("SELECT * FROM {prev}")),
        Some(k) => {
            let k = quote_ident(&column(schema, k)?.name);
            let list = keys.iter().map(|v| text(v)).collect::<Vec<_>>().join(", ");
            // Rows with no key value stay.
            Ok(format!(
                "SELECT * FROM {prev} WHERE coalesce(CAST({k} AS VARCHAR) NOT IN ({list}), TRUE)"
            ))
        }
    }
}

fn add_rows_sql(
    rows: &[std::collections::BTreeMap<String, Option<String>>],
    prev: &str,
    schema: &[ColumnMeta],
) -> Result<String> {
    if rows.is_empty() {
        return Ok(format!("SELECT * FROM {prev}"));
    }
    if rows.len() * schema.len().max(1) > MAX_TYPED_VALUES {
        return Err(AppError::Query(format!(
            "One change holds at most {MAX_TYPED_VALUES} values."
        )));
    }
    for row in rows {
        for (name, v) in row {
            let meta = column(schema, name)?;
            if v.is_some() {
                require_typable(meta)?;
            }
        }
    }
    let pos = quote_ident(POS);
    let part = quote_ident("__dataliq_part");
    let values = rows
        .iter()
        .enumerate()
        .map(|(n, row)| {
            let mut parts: Vec<String> = schema
                .iter()
                .map(|c| typed(row.get(&c.name).and_then(|v| v.as_deref()), c))
                .collect();
            parts.push(n.to_string());
            format!("({})", parts.join(", "))
        })
        .collect::<Vec<_>>()
        .join(", ");
    let mut names: Vec<String> = schema.iter().map(|c| quote_ident(&c.name)).collect();
    names.push(pos.clone());
    let cols: Vec<String> = schema.iter().map(|c| quote_ident(&c.name)).collect();
    Ok(format!(
        "SELECT * EXCLUDE ({part}, {pos}) FROM (\
         SELECT *, 0 AS {part} FROM {} \
         UNION ALL SELECT {}, {pos}, 1 AS {part} FROM (VALUES {values}) AS __dl_a({})\
         ) ORDER BY {part}, {pos}",
        numbered(prev),
        cols.join(", "),
        names.join(", ")
    ))
}

/// `pattern` as a regular expression matching it literally.
fn regex_escape(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len());
    for ch in pattern.chars() {
        if "\\.+*?()|[]{}^$".contains(ch) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// The query of `step` over the relation `prev` (a name or a parenthesised
/// query), whose columns are `schema`.
pub fn step_sql(step: &Step, prev: &str, schema: &[ColumnMeta]) -> Result<String> {
    let from = format!("FROM {prev}");
    Ok(match step {
        Step::Rename { column: name, to } => {
            column(schema, name)?;
            check_new_name(schema, to, Some(name))?;
            let cols = schema
                .iter()
                .map(|c| {
                    if &c.name == name {
                        format!("{} AS {}", quote_ident(name), quote_ident(to.trim()))
                    } else {
                        quote_ident(&c.name)
                    }
                })
                .collect::<Vec<_>>()
                .join(", ");
            format!("SELECT {cols} {from}")
        }
        Step::ChangeType {
            column: name,
            to,
            format,
        } => {
            let meta = column(schema, name)?;
            let expr = convert(&quote_ident(name), meta, *to, format.as_deref());
            format!(
                "SELECT {} {from}",
                project(schema, |c| (&c.name == name).then(|| expr.clone()))
            )
        }
        Step::Trim { column: name } => {
            let meta = column(schema, name)?;
            require_text(meta, "Trimming spaces")?;
            let expr = format!("trim({})", quote_ident(name));
            format!(
                "SELECT {} {from}",
                project(schema, |c| (&c.name == name).then(|| expr.clone()))
            )
        }
        Step::ChangeCase { column: name, case } => {
            let meta = column(schema, name)?;
            require_text(meta, "Changing case")?;
            let q = quote_ident(name);
            let expr = match case {
                Case::Upper => format!("upper({q})"),
                Case::Lower => format!("lower({q})"),
                // Each run of letters: first upper case, the rest lower case
                // (as spreadsheets' PROPER: "o'neil-smith" -> "O'Neil-Smith").
                Case::Title => format!(
                    "array_to_string(list_transform(regexp_extract_all(lower({q}), \
                     '\\p{{L}}+|\\P{{L}}+'), w -> upper(w[1]) || w[2:]), '')"
                ),
            };
            format!(
                "SELECT {} {from}",
                project(schema, |c| (&c.name == name).then(|| expr.clone()))
            )
        }
        Step::Replace {
            column: name,
            find,
            replace,
            regex,
            case_sensitive,
        } => {
            let meta = column(schema, name)?;
            require_text(meta, "Find and replace")?;
            if find.is_empty() {
                return Err(AppError::Query("Type what to find.".into()));
            }
            let q = quote_ident(name);
            let expr = if !regex && *case_sensitive {
                format!("replace({q}, {}, {})", text(find), text(replace))
            } else {
                let pattern = if *regex {
                    find.clone()
                } else {
                    regex_escape(find)
                };
                // In a replacement, \ starts a group reference; plain text has none.
                let with = if *regex {
                    replace.clone()
                } else {
                    replace.replace('\\', "\\\\")
                };
                let flags = if *case_sensitive { "g" } else { "gi" };
                format!(
                    "regexp_replace({q}, {}, {}, {})",
                    text(&pattern),
                    text(&with),
                    text(flags)
                )
            };
            format!(
                "SELECT {} {from}",
                project(schema, |c| (&c.name == name).then(|| expr.clone()))
            )
        }
        Step::Split {
            column: name,
            delimiter,
            into,
            keep,
        } => {
            let meta = column(schema, name)?;
            if delimiter.is_empty() {
                return Err(AppError::Query("Type the text to split on.".into()));
            }
            if into.len() < 2 {
                return Err(AppError::Query("Split into at least two columns.".into()));
            }
            let mut taken: Vec<ColumnMeta> = schema
                .iter()
                .filter(|c| *keep || &c.name != name)
                .cloned()
                .collect();
            for n in into {
                check_new_name(&taken, n, None)?;
                taken.push(ColumnMeta {
                    name: n.trim().to_string(),
                    r#type: "VARCHAR".into(),
                });
            }
            let q = quote_ident(name);
            let value = if ProfileKind::of(&meta.r#type) == ProfileKind::Text {
                q.clone()
            } else {
                format!("CAST({q} AS VARCHAR)")
            };
            let parts = into
                .iter()
                .enumerate()
                .map(|(i, n)| {
                    format!(
                        "nullif(split_part({value}, {}, {}), '') AS {}",
                        text(delimiter),
                        i + 1,
                        quote_ident(n.trim())
                    )
                })
                .collect::<Vec<_>>();
            let mut cols = Vec::new();
            for c in schema {
                if &c.name == name {
                    if *keep {
                        cols.push(q.clone());
                    }
                    cols.extend(parts.iter().cloned());
                } else {
                    cols.push(quote_ident(&c.name));
                }
            }
            format!("SELECT {} {from}", cols.join(", "))
        }
        Step::FillEmpty {
            column: name,
            value,
        } => {
            let meta = column(schema, name)?;
            let q = quote_ident(name);
            let fill = format!("CAST({} AS {})", text(value), meta.r#type);
            // Text columns: empty strings count as empty too.
            let expr = if ProfileKind::of(&meta.r#type) == ProfileKind::Text {
                format!("coalesce(nullif({q}, ''), {fill})")
            } else {
                format!("coalesce({q}, {fill})")
            };
            format!(
                "SELECT {} {from}",
                project(schema, |c| (&c.name == name).then(|| expr.clone()))
            )
        }
        Step::RemoveDuplicates { columns } => {
            let keys = match columns {
                Some(cols) if !cols.is_empty() => {
                    for c in cols {
                        column(schema, c)?;
                    }
                    cols.clone()
                }
                _ => schema.iter().map(|c| c.name.clone()).collect(),
            };
            let pos = quote_ident(POS);
            let keys = keys
                .iter()
                .map(|k| quote_ident(k))
                .collect::<Vec<_>>()
                .join(", ");
            // The first of each set of duplicates stays, in file order.
            format!(
                "SELECT * EXCLUDE ({pos}) FROM (SELECT *, row_number() OVER () AS {pos} {from}) \
                 QUALIFY row_number() OVER (PARTITION BY {keys} ORDER BY {pos}) = 1 ORDER BY {pos}"
            )
        }
        Step::RemoveRows { filter } => {
            column(schema, &filter.column)?;
            // Keep the rows the filter doesn't match (its "not", which keeps
            // rows where the test is NULL).
            let keep = Filter {
                not: !filter.not,
                ..filter.clone()
            };
            let relation = Relation {
                sql: prev.to_string(),
                params: Vec::new(),
                row_order: None,
            };
            let built = build(
                &ViewSpec {
                    filters: vec![keep],
                    ..ViewSpec::default()
                },
                &relation,
                schema,
            )?;
            inline_params(&built.select, &built.params)
        }
        Step::RoundDate {
            column: name,
            unit,
            into,
        } => {
            let meta = column(schema, name)?;
            let t = meta.r#type.to_ascii_uppercase();
            if ProfileKind::of(&meta.r#type) != ProfileKind::Temporal || t.contains("TIME ZONE") {
                return Err(AppError::Query(format!(
                    "Rounding works on date and time columns; \"{name}\" is {}.",
                    meta.r#type
                )));
            }
            let is_date = t == "DATE";
            if is_date && *unit == DateUnit::Hour {
                return Err(AppError::Query(format!(
                    "\"{name}\" holds dates without a time: round to a day or longer."
                )));
            }
            let part = match unit {
                DateUnit::Hour => "hour",
                DateUnit::Day => "day",
                DateUnit::Week => "week",
                DateUnit::Month => "month",
                DateUnit::Quarter => "quarter",
                DateUnit::Year => "year",
            };
            let q = quote_ident(name);
            // A day or longer is a date; hours keep the time.
            let expr = if *unit == DateUnit::Hour {
                format!("date_trunc('hour', {q})")
            } else {
                format!("CAST(date_trunc('{part}', {q}) AS DATE)")
            };
            match into.as_deref().map(str::trim).filter(|n| !n.is_empty()) {
                Some(new) => {
                    check_new_name(schema, new, None)?;
                    format!("SELECT *, {expr} AS {} {from}", quote_ident(new))
                }
                None => format!(
                    "SELECT {} {from}",
                    project(schema, |c| (&c.name == name).then(|| expr.clone()))
                ),
            }
        }
        Step::ShiftTime {
            column: name,
            minutes,
        } => {
            let meta = column(schema, name)?;
            let t = meta.r#type.to_ascii_uppercase();
            if !(t.starts_with("TIMESTAMP") || t == "TIME") || t.contains("TIME ZONE") {
                return Err(AppError::Query(format!(
                    "Shifting works on time columns; \"{name}\" is {}.",
                    meta.r#type
                )));
            }
            if minutes.unsigned_abs() > 60 * 24 * 366 {
                return Err(AppError::Query("Shift by at most a year.".into()));
            }
            let expr = format!("({} + INTERVAL ({minutes}) MINUTE)", quote_ident(name));
            format!(
                "SELECT {} {from}",
                project(schema, |c| (&c.name == name).then(|| expr.clone()))
            )
        }
        Step::Unnest {
            column: name,
            path,
            into,
        } => {
            let meta = column(schema, name)?;
            let list = crate::view::struct_path(name, path);
            if path.is_empty() && !meta.r#type.trim_end().ends_with("[]") {
                return Err(AppError::Query(format!(
                    "\"{name}\" isn't an array (it is {}).",
                    meta.r#type
                )));
            }
            // Empty and missing arrays keep their record (as NULL), like a left join.
            let items = format!("unnest(CASE WHEN len({list}) > 0 THEN {list} ELSE [NULL] END)");
            match (
                path.is_empty(),
                into.as_deref().map(str::trim).filter(|n| !n.is_empty()),
            ) {
                (true, None) => format!(
                    "SELECT {} {from}",
                    project(schema, |c| (&c.name == name).then(|| items.clone()))
                ),
                (_, Some(new)) => {
                    check_new_name(schema, new, None)?;
                    format!("SELECT *, {items} AS {} {from}", quote_ident(new))
                }
                (false, None) => {
                    return Err(AppError::Query(
                        "Give the unnested items a column name.".into(),
                    ));
                }
            }
        }
        Step::EditCells { key, cells } => edit_cells_sql(key.as_deref(), cells, prev, schema)?,
        Step::SetValues {
            column: name,
            value,
            expression,
            filter,
        } => set_values_sql(
            name,
            value.as_deref(),
            expression.as_deref(),
            filter.as_ref(),
            prev,
            schema,
        )?,
        Step::DeleteRows { key, rows, keys } => {
            delete_rows_sql(key.as_deref(), rows, keys, prev, schema)?
        }
        Step::AddRows { rows } => add_rows_sql(rows, prev, schema)?,
        Step::Calculate { name, expression } => {
            check_new_name(schema, name, None)?;
            if expression.trim().is_empty() {
                return Err(AppError::Query("Type a SQL expression.".into()));
            }
            if expression.contains(';') {
                return Err(AppError::Query(
                    "A calculated column is one expression, without ';'.".into(),
                ));
            }
            format!(
                "SELECT *, ({}) AS {} {from}",
                expression.trim(),
                quote_ident(name.trim())
            )
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::view::FilterOp;

    fn schema() -> Vec<ColumnMeta> {
        [
            ("id", "BIGINT"),
            ("name", "VARCHAR"),
            ("amount", "DOUBLE"),
            ("joined", "VARCHAR"),
        ]
        .iter()
        .map(|(n, t)| ColumnMeta {
            name: n.to_string(),
            r#type: t.to_string(),
        })
        .collect()
    }

    const PREV: &str = "t";

    fn dated() -> Vec<ColumnMeta> {
        [
            ("day", "DATE"),
            ("at", "TIMESTAMP"),
            ("tz", "TIMESTAMP WITH TIME ZONE"),
            ("n", "BIGINT"),
        ]
        .iter()
        .map(|(n, t)| ColumnMeta {
            name: n.to_string(),
            r#type: t.to_string(),
        })
        .collect()
    }

    #[test]
    fn rounding_and_shifting_dates() {
        let s = |step: Step| step_sql(&step, PREV, &dated());
        assert_eq!(
            s(Step::RoundDate {
                column: "at".into(),
                unit: DateUnit::Month,
                into: Some(" month ".into()),
            })
            .unwrap(),
            "SELECT *, CAST(date_trunc('month', \"at\") AS DATE) AS \"month\" FROM t"
        );
        assert_eq!(
            s(Step::RoundDate {
                column: "at".into(),
                unit: DateUnit::Hour,
                into: None,
            })
            .unwrap(),
            "SELECT \"day\", date_trunc('hour', \"at\") AS \"at\", \"tz\", \"n\" FROM t"
        );
        let hour_of_date = Step::RoundDate {
            column: "day".into(),
            unit: DateUnit::Hour,
            into: None,
        };
        assert!(
            s(hour_of_date)
                .unwrap_err()
                .to_string()
                .contains("without a time")
        );
        for column in ["n", "tz"] {
            let step = Step::RoundDate {
                column: column.into(),
                unit: DateUnit::Day,
                into: None,
            };
            assert!(s(step).is_err(), "{column}");
        }
        assert_eq!(
            s(Step::ShiftTime {
                column: "at".into(),
                minutes: 330,
            })
            .unwrap(),
            "SELECT \"day\", (\"at\" + INTERVAL (330) MINUTE) AS \"at\", \"tz\", \"n\" FROM t"
        );
        let date_shift = Step::ShiftTime {
            column: "day".into(),
            minutes: 60,
        };
        assert!(s(date_shift).is_err());
    }

    fn sql(step: Step) -> String {
        step_sql(&step, PREV, &schema()).unwrap()
    }

    #[test]
    fn column_steps() {
        let all = [
            sql(Step::Rename {
                column: "name".into(),
                to: "Full name".into(),
            }),
            sql(Step::ChangeType {
                column: "joined".into(),
                to: NewType::Date,
                format: Some("%d/%m/%Y".into()),
            }),
            sql(Step::ChangeType {
                column: "amount".into(),
                to: NewType::Integer,
                format: None,
            }),
            sql(Step::Trim {
                column: "name".into(),
            }),
            sql(Step::ChangeCase {
                column: "name".into(),
                case: Case::Title,
            }),
            sql(Step::Replace {
                column: "name".into(),
                find: "Mr. ".into(),
                replace: "".into(),
                regex: false,
                case_sensitive: false,
            }),
            sql(Step::Replace {
                column: "name".into(),
                find: "(\\w+) (\\w+)".into(),
                replace: "\\2, \\1".into(),
                regex: true,
                case_sensitive: true,
            }),
            sql(Step::Split {
                column: "name".into(),
                delimiter: " ".into(),
                into: vec!["first".into(), "last".into()],
                keep: false,
            }),
            sql(Step::FillEmpty {
                column: "amount".into(),
                value: "0".into(),
            }),
            sql(Step::FillEmpty {
                column: "name".into(),
                value: "O'Neil".into(),
            }),
        ];
        insta::assert_snapshot!(all.join("\n\n"));
    }

    #[test]
    fn row_steps() {
        let all = [
            sql(Step::RemoveDuplicates { columns: None }),
            sql(Step::RemoveDuplicates {
                columns: Some(vec!["name".into()]),
            }),
            sql(Step::RemoveRows {
                filter: Filter {
                    column: "amount".into(),
                    path: None,
                    op: FilterOp::Lt {
                        value: Param::Float(0.0),
                    },
                    not: false,
                },
            }),
            sql(Step::Calculate {
                name: "with tax".into(),
                expression: "amount * 1.2".into(),
            }),
        ];
        insta::assert_snapshot!(all.join("\n\n"));
    }

    #[test]
    fn steps_explain_what_is_wrong() {
        let err = |step: Step| step_sql(&step, PREV, &schema()).unwrap_err().to_string();
        assert!(
            err(Step::Trim {
                column: "id".into()
            })
            .contains("text columns")
        );
        assert!(
            err(Step::Rename {
                column: "id".into(),
                to: "NAME".into()
            })
            .contains("already a column named")
        );
        assert!(
            err(Step::Calculate {
                name: "x".into(),
                expression: "1; DROP TABLE t".into()
            })
            .contains("without ';'")
        );
        assert!(
            err(Step::Split {
                column: "name".into(),
                delimiter: " ".into(),
                into: vec!["only".into()],
                keep: false
            })
            .contains("at least two")
        );
        assert!(
            err(Step::Trim {
                column: "nope".into()
            })
            .contains("no column named")
        );
        // Renaming a column to its own name in another case is fine.
        assert!(
            step_sql(
                &Step::Rename {
                    column: "id".into(),
                    to: "ID".into()
                },
                PREV,
                &schema()
            )
            .is_ok()
        );
    }

    #[test]
    fn plain_text_is_matched_literally() {
        assert_eq!(regex_escape("a.b*c"), "a\\.b\\*c");
    }
}
