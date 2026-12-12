use std::path::Path;

use rusqlite::{Connection, params};
use serde_json::{Map, Value};

use crate::{epoch_ms_to_iso, expand_tilde, safe_json_loads};

/// Environment variable that overrides the opencode data directory used
/// for default multi-DB discovery.
pub const ZOO_OPENCODE_DATA_DIR: &str = "ZOO_OPENCODE_DATA_DIR";

/// Default opencode data directory (channel-based DB files live here).
const DEFAULT_DATA_DIR: &str = "~/.local/share/opencode";

/// Where to locate the `SQLite` databases behind a command's queries.
///
/// `Path` opens the single database named by an explicit `--db`;
/// `Aggregate` merges every `opencode*.db` file found in a data
/// directory (used when `--db` is absent).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbTarget {
    /// Explicit `--db <path>`: open exactly this file.
    Path(String),
    /// No `--db`: aggregate all `opencode*.db` files in the given data
    /// directory (tilde expansion applies).
    Aggregate(String),
}

impl DbTarget {
    /// Build a target from an optional explicit `--db` value. `None`
    /// selects the default aggregate mode, using the data directory
    /// resolved by [`opencode_data_dir`].
    #[must_use]
    pub fn from_cli(explicit: Option<String>) -> Self {
        explicit
            .map_or_else(|| Self::Aggregate(opencode_data_dir()), Self::Path)
    }
}

/// Resolve the opencode data directory: `ZOO_OPENCODE_DATA_DIR` when set,
/// otherwise `~/.local/share/opencode`.
#[must_use]
pub fn opencode_data_dir() -> String {
    std::env::var(ZOO_OPENCODE_DATA_DIR)
        .unwrap_or_else(|_| expand_tilde(DEFAULT_DATA_DIR))
}

/// Discover `opencode*.db` files in `data_dir` (tilde-expanded).
///
/// Ordering is deterministic: the exact `opencode.db` comes first,
/// remaining files follow lexicographically. A
/// symlinked `opencode*.db` is discovered like a regular file. Missing
/// or unreadable directories yield an empty list.
#[must_use]
pub fn discover_databases(data_dir: &str) -> Vec<String> {
    let dir = expand_tilde(data_dir);
    let mut files: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .filter_map(std::result::Result::ok)
                .filter(|e| {
                    let file_name = e.file_name();
                    let name = file_name.to_string_lossy();
                    // Path-based is_file follows symlinks; DirEntry
                    // file_type does not.
                    e.path().is_file()
                        && name.starts_with("opencode")
                        && name.ends_with(".db")
                })
                .map(|e| e.path().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    files.sort_by(|a, b| discovery_key(a).cmp(&discovery_key(b)));
    files
}

/// Sort key for discovered DB paths: the exact `opencode.db` sorts
/// first, everything else by file name.
fn discovery_key(path: &str) -> (bool, &str) {
    let name =
        Path::new(path).file_name().and_then(|s| s.to_str()).unwrap_or("");
    (name != "opencode.db", name)
}

/// Try to open the DB in read-only URI mode.  Returns None if the file does
/// not exist (returns empty results, no error).
#[must_use]
pub fn open_db(path: &str) -> Option<Connection> {
    let expanded = expand_tilde(path);
    if !Path::new(&expanded).exists() {
        return None;
    }
    let uri = format!("file:{expanded}?mode=ro");
    Connection::open(&uri).ok()
}

/// Open a connection for the given target.
///
/// Returns `None` when the target resolves to no databases (missing
/// explicit file, or no discovered `opencode*.db` files) — callers then
/// see no rows, as with a missing database.
#[must_use]
pub fn open_db_target(target: &DbTarget) -> Option<Connection> {
    match target {
        DbTarget::Path(path) => open_db(path),
        DbTarget::Aggregate(dir) => open_aggregate_in(dir),
    }
}

/// Required tables for a valid `OpenCode` V2 database.
const V2_TABLES: [&str; 3] = ["session_v2", "session_message", "session_part"];

/// Aggregates every `opencode*.db` file in `data_dir` into one connection.
///
/// The first file becomes the main connection, the rest are `ATTACH`ed
/// read-only as `aux1..auxN`, and temporary views named `session_v2`,
/// `session_message`, and `session_part` merge the per-table rows across
/// all valid V2 databases. Databases missing any of the three V2 tables are
/// ignored as a whole.
#[must_use]
pub fn open_aggregate_in(data_dir: &str) -> Option<Connection> {
    let paths = discover_databases(data_dir);
    if paths.is_empty() {
        return None;
    }
    if paths.len() == 1 {
        let conn = open_db(&paths[0])?;
        return is_valid_v2_schema(&conn, "main").then_some(conn);
    }
    open_multi_db(&paths).or_else(|| {
        paths
            .into_iter()
            .find_map(|p| open_db(&p).filter(|c| is_valid_v2_schema(c, "main")))
    })
}

/// Open the first path as the main connection, ATTACH the rest, and create
/// the merge views.
fn open_multi_db(paths: &[String]) -> Option<Connection> {
    let conn = open_db(&paths[0])?;
    for (i, path) in paths.iter().enumerate().skip(1) {
        let expanded = expand_tilde(path);
        let uri = format!("file:{expanded}?mode=ro").replace('\'', "''");
        conn.execute_batch(&format!("ATTACH DATABASE '{uri}' AS aux{i}"))
            .ok()?;
    }
    create_merge_views(&conn, paths.len()).ok()?;
    Some(conn)
}

/// True when `schema` declares all three V2 tables (`session_v2`,
/// `session_message`, `session_part`).
fn is_valid_v2_schema(conn: &Connection, schema: &str) -> bool {
    V2_TABLES.iter().all(|table| {
        table_columns(conn, schema, table).is_ok_and(|c| !c.is_empty())
    })
}

/// Return the column names of `table` in `schema`, in table order.
///
/// Uses `PRAGMA schema.table_info(table)`, whose result rows carry the
/// column `name` at field index 1 (after `cid`).
fn table_columns(
    conn: &Connection,
    schema: &str,
    table: &str,
) -> rusqlite::Result<Vec<String>> {
    let sql = format!("PRAGMA {schema}.table_info({table})");
    let mut stmt = conn.prepare(&sql)?;
    let cols = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(cols)
}

/// Quote a `SQLite` identifier (column/table name) for interpolation into a
/// generated statement, escaping any embedded double quotes by doubling.
fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Create temp views shadowing `session_v2`, `session_message`, and
/// `session_part` with a UNION ALL over all valid attached V2 databases.
///
/// A database is valid only if it declares all three tables; databases
/// missing any of the three tables are ignored as a whole. Each view exposes
/// the union of column names across valid databases, ordered first by the
/// first valid database's column order and then by any remaining columns from
/// later databases, filling missing columns with `NULL AS <col>`.
fn create_merge_views(conn: &Connection, count: usize) -> rusqlite::Result<()> {
    let mut valid_schemas: Vec<(String, [Vec<String>; 3])> = Vec::new();
    for i in 0..count {
        let schema =
            if i == 0 { "main".to_string() } else { format!("aux{i}") };
        let Ok(v2) = table_columns(conn, &schema, V2_TABLES[0]) else {
            continue;
        };
        let Ok(msg) = table_columns(conn, &schema, V2_TABLES[1]) else {
            continue;
        };
        let Ok(part) = table_columns(conn, &schema, V2_TABLES[2]) else {
            continue;
        };
        if v2.is_empty() || msg.is_empty() || part.is_empty() {
            continue;
        }
        valid_schemas.push((schema, [v2, msg, part]));
    }
    if valid_schemas.is_empty() {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }

    for (table_idx, table) in V2_TABLES.iter().enumerate() {
        let mut expose: Vec<&String> = Vec::new();
        for (_, tables) in &valid_schemas {
            for col in &tables[table_idx] {
                if !expose.contains(&col) {
                    expose.push(col);
                }
            }
        }

        let sources: Vec<String> = valid_schemas
            .iter()
            .map(|(schema, tables)| {
                let this_cols = &tables[table_idx];
                let select: Vec<String> = expose
                    .iter()
                    .map(|col| {
                        let quoted = quote_ident(col);
                        if this_cols.contains(col) {
                            quoted
                        } else {
                            format!("NULL AS {quoted}")
                        }
                    })
                    .collect();
                format!("SELECT {} FROM {schema}.{table}", select.join(", "))
            })
            .collect();
        let sql = format!(
            "CREATE TEMP VIEW {table} AS {}",
            sources.join(" UNION ALL ")
        );
        conn.execute_batch(&sql)?;
    }
    Ok(())
}

/// Returned when a session ID prefix matches multiple sessions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AmbiguousPrefix {
    /// The original prefix that was ambiguous.
    pub prefix: String,
    /// All matching session IDs.
    pub matches: Vec<String>,
}

/// Resolve a possibly-prefix session ID to a full session ID.
///
/// First tries exact match, then falls back to LIKE prefix match.
/// The target determines whether the lookup spans a single DB (explicit
/// `--db`) or every `opencode*.db` file in the data dir (aggregate mode),
/// so prefix collisions between databases surface as ambiguous.
///
/// In aggregate mode the same session ID can exist in more than one
/// database; the exact match still resolves to that single ID (all rows
/// share the value), and later queries on it return the merged rows from
/// every database.
///
/// Returns:
/// - `Ok(Some(id))` — unique match
/// - `Ok(None)` — not found
/// - `Err(AmbiguousPrefix)` — ambiguous (struct with prefix and list of matches)
///
/// # Errors
///
/// Returns [`AmbiguousPrefix`] when the prefix matches multiple sessions.
pub fn resolve_session_id(
    prefix: &str,
    target: &DbTarget,
) -> Result<Option<String>, AmbiguousPrefix> {
    // Empty prefix would match all sessions with LIKE '%'.
    if prefix.is_empty() {
        return Ok(None);
    }

    let Some(conn) = open_db_target(target) else {
        return Ok(None);
    };

    // 1. Try exact match. `DISTINCT` dedups rows when the same session
    // ID exists in several databases' merged view.
    let Ok(mut stmt) =
        conn.prepare("SELECT DISTINCT id FROM session_v2 WHERE id = ?")
    else {
        return Ok(None);
    };
    let Ok(mut rows) = stmt.query_map(params![prefix], |row| row.get("id"))
    else {
        return Ok(None);
    };
    let exact: Option<String> = rows.find_map(std::result::Result::ok);

    if let Some(id) = exact {
        return Ok(Some(id));
    }

    // 2. Fall back to LIKE prefix match
    let pattern = format!("{prefix}%");
    let Ok(mut like_stmt) =
        conn.prepare("SELECT DISTINCT id FROM session_v2 WHERE id LIKE ?")
    else {
        return Ok(None);
    };
    let Ok(like_rows) =
        like_stmt.query_map(params![pattern], |row| row.get("id"))
    else {
        return Ok(None);
    };
    let matches: Vec<String> =
        like_rows.filter_map(std::result::Result::ok).collect();

    match matches.len() {
        0 => Ok(None),
        1 => Ok(Some(matches[0].clone())),
        _ => Err(AmbiguousPrefix { prefix: prefix.to_string(), matches }),
    }
}

/// Convert a session DB row to a `serde_json::Value` object.
///
/// Handles string columns, JSON model parsing, epoch-ms-to-ISO timestamps,
/// and numeric columns.
#[must_use]
pub fn row_to_session_value(row: &rusqlite::Row<'_>) -> Value {
    let mut m = Map::new();

    // Simple string columns — gracefully return Null if column missing
    for key in &["id", "parent_id", "title", "slug", "agent", "directory"] {
        let val = row.get::<_, Option<String>>(*key).ok().flatten();
        m.insert(key.to_string(), val.map_or(Value::Null, Value::String));
    }

    // Model: stored as a JSON string, parse it
    let model_str = row.get::<_, Option<String>>("model").ok().flatten();
    match model_str {
        Some(s) => {
            let parsed = safe_json_loads(&s).unwrap_or(Value::String(s));
            m.insert("model".to_string(), parsed);
        }
        None => {
            m.insert("model".to_string(), Value::Null);
        }
    }

    // Timestamps: epoch ms -> ISO
    for key in &["time_created", "time_updated"] {
        let val = row.get::<_, Option<i64>>(*key).ok().flatten();
        m.insert(
            key.to_string(),
            val.map_or(Value::Null, |v| Value::String(epoch_ms_to_iso(v))),
        );
    }

    // Numeric columns
    for key in &[
        "cost",
        "tokens_input",
        "tokens_output",
        "tokens_reasoning",
        "tokens_cache_read",
        "tokens_cache_write",
    ] {
        let val = row.get::<_, Option<f64>>(*key).ok().flatten();
        m.insert(
            key.to_string(),
            val.map_or(Value::Null, |v| {
                serde_json::Number::from_f64(v)
                    .map_or(Value::Null, Value::Number)
            }),
        );
    }

    Value::Object(m)
}

/// Run a session query with the given WHERE/ORDER/LIMIT clause and parameters.
///
/// Constructs `SELECT {SESSION_COLS} FROM session_v2 {where_order}`,
/// maps each row through `row_to_session_value`, and returns results.
///
/// The caller includes the full suffix starting from WHERE through LIMIT
/// in `where_order`, e.g. `"WHERE parent_id IS NULL ORDER BY
/// time_updated DESC LIMIT ?"`.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the SQL query fails.
pub fn query_sessions_where(
    target: &DbTarget,
    where_order: &str,
    params: &[&dyn rusqlite::types::ToSql],
) -> Result<Vec<Value>, rusqlite::Error> {
    let Some(conn) = open_db_target(target) else {
        return Ok(vec![]);
    };
    let sql = format!("SELECT {SESSION_COLS} FROM session_v2 {where_order}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params, |row| Ok(row_to_session_value(row)))?;
    rows.collect::<Result<Vec<_>, _>>()
}

/// Session table columns used in SELECT queries.
///
/// Uses `*` to avoid drifting out of sync with the `OpenCode` session table
/// schema. `row_to_session_value` reads columns by name, ignoring any columns
/// it does not recognize and returning `Null` for missing columns.
pub const SESSION_COLS: &str = "*";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_db;
    use crate::test_support::{self, TestResult};
    use std::fs;

    /// Helper: create a `SQLite` database with session fixtures inside a
    /// fresh temp directory. Returns the file path. Caller should delete
    /// it after the test.
    fn create_test_db() -> Result<String, Box<dyn std::error::Error>> {
        let path =
            test_support::temp_dir("zutil-resolve-session")?.join("session.db");

        let conn = Connection::open(&path)?;
        test_db::create_common_tables(&conn)?;

        for id in ["ses-abc123", "ses-def456", "ses-abc789"] {
            conn.execute(
                "INSERT INTO session_v2 (id, project_id, slug, directory, \
                 version, time_created, time_updated) \
                 VALUES (?1, 'proj', 'slug', '/d', '2.4.1', 0, 0)",
                rusqlite::params![id],
            )?;
        }

        conn.close().map_err(|(_, err)| err)?;
        Ok(path.to_str().ok_or("non-utf8 db path")?.to_string())
    }

    /// Create a temp dir holding two `opencode*.db` fixtures. Returns the
    /// dir path; the caller removes it after the test.
    fn create_two_db_dir_tmp(
        db1_ids: &[&str],
        db2_ids: &[&str],
    ) -> Result<String, Box<dyn std::error::Error>> {
        let dir = test_support::temp_dir("zutil-two-db")?;
        test_db::create_two_db_dir(&dir, db1_ids, db2_ids)?;
        Ok(dir.to_string_lossy().to_string())
    }

    #[test]
    fn test_resolve_session_id_exact_match() -> TestResult {
        let db_path = create_test_db()?;
        let target = DbTarget::Path(db_path.clone());
        let result = resolve_session_id("ses-abc123", &target);
        assert_eq!(result, Ok(Some("ses-abc123".to_string())));
        let _ = fs::remove_file(&db_path);
        Ok(())
    }

    #[test]
    fn test_resolve_session_id_prefix_unique() -> TestResult {
        let db_path = create_test_db()?;
        let target = DbTarget::Path(db_path.clone());
        // "ses-def" only matches ses-def456
        let result = resolve_session_id("ses-def", &target);
        assert_eq!(result, Ok(Some("ses-def456".to_string())));
        let _ = fs::remove_file(&db_path);
        Ok(())
    }

    #[test]
    fn test_resolve_session_id_no_match() -> TestResult {
        let db_path = create_test_db()?;
        let target = DbTarget::Path(db_path.clone());
        let result = resolve_session_id("nonexistent", &target);
        assert_eq!(result, Ok(None));
        let _ = fs::remove_file(&db_path);
        Ok(())
    }

    #[test]
    fn test_resolve_session_id_nonexistent_db() {
        let target = DbTarget::Path("/tmp/nonexistent_resolve_test.db".into());
        let result = resolve_session_id("ses-abc123", &target);
        assert_eq!(result, Ok(None));
    }

    #[test]
    fn test_resolve_session_id_prefix_case_sensitive() -> TestResult {
        let db_path = create_test_db()?;
        let target = DbTarget::Path(db_path.clone());
        // SQLite LIKE is case-insensitive by default for ASCII,
        // but exact match IS case-sensitive. This test verifies
        // the exact match path.
        let result = resolve_session_id("SES-ABC123", &target);
        // Exact match is case-sensitive, so this won't match "ses-abc123"
        // But prefix LIKE is case-insensitive, so "SES-ABC" would match
        // "ses-abc123" and "ses-abc789" -> ambiguous
        // For "SES-ABC123", exact fails, LIKE with "SES-ABC123%" matches only
        // "ses-abc123" since LIKE is case-insensitive for ASCII
        assert_eq!(result, Ok(Some("ses-abc123".to_string())));
        let _ = fs::remove_file(&db_path);
        Ok(())
    }

    #[test]
    fn test_resolve_session_id_empty_string_returns_none() -> TestResult {
        let db_path = create_test_db()?;
        let target = DbTarget::Path(db_path.clone());
        // Empty string would match ALL sessions with LIKE '%';
        // the guard at the top of resolve_session_id should return None.
        let result = resolve_session_id("", &target);
        assert_eq!(result, Ok(None));
        let _ = fs::remove_file(&db_path);
        Ok(())
    }

    // ── Default aggregation across multiple databases ────────────────────

    #[test]
    fn test_aggregate_resolve_finds_sessions_in_both_dbs() -> TestResult {
        let dir = create_two_db_dir_tmp(
            &["ses-abc123", "ses-def456", "ses-abc789"],
            &["ses-xyz001", "ses-xyz002"],
        )?;
        let target = DbTarget::Aggregate(dir.clone());

        // A session living only in the second DB resolves through the
        // aggregate connection.
        assert_eq!(
            resolve_session_id("ses-xyz001", &target),
            Ok(Some("ses-xyz001".to_string()))
        );
        // Sessions in the first DB keep resolving (exact + prefix paths).
        assert_eq!(
            resolve_session_id("ses-abc123", &target),
            Ok(Some("ses-abc123".to_string()))
        );
        assert_eq!(
            resolve_session_id("ses-def", &target),
            Ok(Some("ses-def456".to_string()))
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_cross_db_prefix_ambiguous() -> TestResult {
        // "ses-abc" appears in both DBs: abc123/abc789 (first), abc999 (second).
        let dir = create_two_db_dir_tmp(
            &["ses-abc123", "ses-def456", "ses-abc789"],
            &["ses-abc999", "ses-xyz001"],
        )?;
        let target = DbTarget::Aggregate(dir.clone());

        let result = resolve_session_id("ses-abc", &target)
            .err()
            .ok_or("cross-DB prefix collision must surface as ambiguous")?;
        let mut matches = result.matches;
        matches.sort();
        assert_eq!(result.prefix, "ses-abc");
        assert_eq!(
            matches,
            vec![
                "ses-abc123".to_string(),
                "ses-abc789".to_string(),
                "ses-abc999".to_string(),
            ]
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_exact_match_same_id_in_both_dbs() -> TestResult {
        // The same session ID exists in both databases: the merged view
        // carries both DBs' rows, but the exact match must still resolve
        // to the single shared ID.
        let dir = create_two_db_dir_tmp(&["ses-shared"], &["ses-shared"])?;
        let target = DbTarget::Aggregate(dir.clone());

        assert_eq!(
            resolve_session_id("ses-shared", &target),
            Ok(Some("ses-shared".to_string()))
        );

        // Both DBs' rows remain visible through the merged view.
        let conn =
            open_aggregate_in(&dir).ok_or("aggregate open should work")?;
        let count: i64 = conn.query_row(
            "SELECT count(*) FROM session_v2 WHERE id = 'ses-shared'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(count, 2, "both databases contribute the shared row");

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_query_sessions_where_merged() -> TestResult {
        let dir = create_two_db_dir_tmp(
            &["ses-abc123", "ses-def456", "ses-abc789"],
            &["ses-xyz001", "ses-xyz002"],
        )?;
        let target = DbTarget::Aggregate(dir.clone());

        let rows = query_sessions_where(&target, "ORDER BY id", &[])?;
        let ids: Vec<&str> = rows
            .iter()
            .filter_map(|r| r.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(ids.len(), 5, "both DBs must contribute sessions");
        assert!(ids.contains(&"ses-abc123"), "first DB row present");
        assert!(ids.contains(&"ses-xyz001"), "second DB row present");

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    /// Create a DB file whose `session_v2` table declares its columns in
    /// `col_order` (the listed names, in order). `session_message` and
    /// `session_part` tables are created normally. Inserts one session row
    /// with the given `title`/`agent`/`directory`/`time_updated` for
    /// verification.
    fn create_reordered_session_db(
        dir: &std::path::Path,
        file: &str,
        col_order: &[&str],
        title: &str,
        agent: &str,
        directory: &str,
    ) -> Result<(), Box<dyn std::error::Error>> {
        let path = dir.join(file);
        let conn = Connection::open(&path)?;
        conn.execute_batch(&format!(
            "CREATE TABLE session_v2 ({})",
            col_order
                .iter()
                .map(|c| format!("{c} TEXT"))
                .collect::<Vec<_>>()
                .join(", ")
        ))?;
        // session_message/session_part must exist too so all merge views
        // build.
        conn.execute_batch(
            "CREATE TABLE session_message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                type TEXT NOT NULL,
                seq INTEGER NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL
            );
            CREATE TABLE session_part (
                message_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                type TEXT NOT NULL,
                call_id TEXT,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL,
                PRIMARY KEY (message_id, ordinal)
            );",
        )?;

        let mut cols = String::new();
        let mut vals: Vec<String> = Vec::new();
        // Quote a string literal for SQL, escaping embedded quotes.
        let q = |s: &str| format!("'{}'", s.replace('\'', "''"));
        for c in col_order {
            if !cols.is_empty() {
                cols.push(',');
            }
            cols.push_str(c);
            let v = match *c {
                "id" => q("ses-order"),
                "title" => q(title),
                "agent" => q(agent),
                "directory" => q(directory),
                "time_updated" => "1715000999000".to_string(),
                _ => "NULL".to_string(),
            };
            vals.push(v);
        }
        conn.execute(
            &format!(
                "INSERT INTO session_v2 ({cols}) VALUES ({})",
                vals.join(", ")
            ),
            [],
        )?;
        conn.close().map_err(|(_, err)| err)?;
        Ok(())
    }

    #[test]
    fn test_aggregate_merges_by_column_name_across_orders() -> TestResult {
        let dir = test_support::temp_dir("zutil-order")?;

        // Main DB: modern order (title early, agent/directory near front).
        create_reordered_session_db(
            &dir,
            "opencode.db",
            &[
                "id",
                "parent_id",
                "title",
                "slug",
                "agent",
                "directory",
                "model",
                "time_created",
                "time_updated",
            ],
            "main title",
            "beaver",
            "/main",
        )?;
        // Stable DB: a different physical column order (the real-world
        // drift). title, agent, and time_updated all sit at DIFFERENT
        // indices than in main, so a position-based merge would scramble
        // title (rendering it as the directory) and null out time_updated.
        create_reordered_session_db(
            &dir,
            "opencode-stable.db",
            &[
                "id",
                "parent_id",
                "agent",
                "slug",
                "time_updated",
                "directory",
                "title",
                "model",
                "time_created",
            ],
            "stable title",
            "kiwi",
            "/stable",
        )?;

        let target = DbTarget::Aggregate(dir.to_string_lossy().to_string());
        let rows = query_sessions_where(&target, "ORDER BY id", &[])?;
        assert_eq!(rows.len(), 2, "both databases contribute a row");

        let matching = rows
            .iter()
            .filter(|r| {
                r.get("id").and_then(Value::as_str) == Some("ses-order")
            })
            .count();
        assert_eq!(matching, 2, "same id present in both dbs");

        for row in &rows {
            let title = row.get("title").and_then(Value::as_str).unwrap_or("");
            let agent = row.get("agent").and_then(Value::as_str).unwrap_or("");
            let directory =
                row.get("directory").and_then(Value::as_str).unwrap_or("");
            // Each DB's row must show its own title/agent/directory and
            // not a value from the other DB's mismatched position.
            assert!(
                (title == "main title"
                    && agent == "beaver"
                    && directory == "/main")
                    || (title == "stable title"
                        && agent == "kiwi"
                        && directory == "/stable"),
                "row scrambled: title={title:?} agent={agent:?} dir={directory:?}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_merge_view_nulls_missing_aux_column() -> TestResult {
        let dir = test_support::temp_dir("zutil-nullfill")?;

        // Main DB has the full session column set.
        create_reordered_session_db(
            &dir,
            "opencode.db",
            &["id", "parent_id", "title", "agent", "directory", "time_updated"],
            "main title",
            "beaver",
            "/main",
        )?;
        // Aux DB is missing the `directory` column (future schema drift):
        // the merged view must still expose it, NULL for the aux row.
        create_reordered_session_db(
            &dir,
            "opencode-stable.db",
            &["id", "parent_id", "title", "agent", "time_updated"],
            "stable title",
            "kiwi",
            "/stable",
        )?;

        let target = DbTarget::Aggregate(dir.to_string_lossy().to_string());
        let rows = query_sessions_where(&target, "ORDER BY id", &[])?;
        assert_eq!(rows.len(), 2, "both databases contribute a row");

        for row in &rows {
            let title = row.get("title").and_then(Value::as_str).unwrap_or("");
            let agent = row.get("agent").and_then(Value::as_str).unwrap_or("");
            let directory = row.get("directory");
            if title == "main title" {
                assert_eq!(agent, "beaver", "main agent");
                assert_eq!(
                    directory,
                    Some(&Value::String("/main".to_string())),
                    "main directory"
                );
            } else if title == "stable title" {
                assert_eq!(agent, "kiwi", "aux agent");
                assert_eq!(
                    directory,
                    Some(&Value::Null),
                    "aux lacks `directory`, must be NULL-filled"
                );
            } else {
                return Err(format!("unexpected row: {row:?}").into());
            }
        }

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_merge_views_cover_message_and_part() -> TestResult {
        let dir = create_two_db_dir_tmp(
            &["ses-abc123", "ses-def456"],
            &["ses-xyz001", "ses-xyz002"],
        )?;
        let conn =
            open_aggregate_in(&dir).ok_or("aggregate open should work")?;

        let msg_count: i64 =
            conn.query_row("SELECT count(*) FROM session_message", [], |r| {
                r.get(0)
            })?;
        assert_eq!(msg_count, 2, "one message row per DB, merged");

        let part_count: i64 =
            conn.query_row("SELECT count(*) FROM session_part", [], |r| {
                r.get(0)
            })?;
        assert_eq!(part_count, 2, "one part row per DB, merged");

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_empty_dir_like_missing_db() -> TestResult {
        let dir = test_support::temp_dir("zutil-empty-dir")?;
        let target = DbTarget::Aggregate(dir.to_string_lossy().to_string());

        // Zero DBs found behaves like a missing database.
        assert_eq!(resolve_session_id("ses-abc", &target), Ok(None));
        let rows = query_sessions_where(&target, "ORDER BY id", &[])?;
        assert_eq!(rows, [] as [Value; 0]);

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_aggregate_single_db_dir_works() -> TestResult {
        let dir = create_two_db_dir_tmp(&["ses-abc123", "ses-def456"], &[])?;
        let target = DbTarget::Aggregate(dir.clone());

        assert_eq!(
            resolve_session_id("ses-def", &target),
            Ok(Some("ses-def456".to_string()))
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_discover_databases_sorted_and_filtered() -> TestResult {
        let dir = test_support::temp_dir("zutil-discover")?;
        for name in [
            "opencode.db",
            "opencode-stable.db",
            "opencode-beta.db",
            "other.db",
            "opencode.db-wal",
        ] {
            fs::write(dir.join(name), b"x")?;
        }

        let found = discover_databases(&dir.to_string_lossy());
        let names: Vec<String> = found
            .iter()
            .map(|p| {
                std::path::Path::new(p)
                    .file_name()
                    .map_or_else(String::new, |s| {
                        s.to_string_lossy().to_string()
                    })
            })
            .collect();
        assert_eq!(
            names,
            vec![
                "opencode.db".to_string(),
                "opencode-beta.db".to_string(),
                "opencode-stable.db".to_string(),
            ],
            "only opencode*.db files; default opencode.db first, rest sorted"
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn test_discover_databases_follows_symlinks() -> TestResult {
        let dir = test_support::temp_dir("zutil-discover-symlink")?;
        fs::write(dir.join("opencode.db"), b"x")?;
        // A symlinked opencode*.db must be discovered too (DirEntry
        // file_type does not follow symlinks; path-based is_file does).
        std::os::unix::fs::symlink(
            dir.join("opencode.db"),
            dir.join("opencode-link.db"),
        )?;

        let found = discover_databases(&dir.to_string_lossy());
        let names: Vec<String> = found
            .iter()
            .map(|p| {
                std::path::Path::new(p)
                    .file_name()
                    .map_or_else(String::new, |s| {
                        s.to_string_lossy().to_string()
                    })
            })
            .collect();
        assert!(
            names.contains(&"opencode-link.db".to_string()),
            "symlinked DB must be discovered, got: {names:?}"
        );

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }

    #[test]
    fn test_v2_aggregate_ignores_incomplete_db_missing_session_part()
    -> TestResult {
        let dir = test_support::temp_dir("zutil-v2-missing-part")?;

        let conn1 = Connection::open(dir.join("opencode.db"))?;
        test_db::create_common_tables(&conn1)?;
        conn1.execute(
            "INSERT INTO session_v2 (id, project_id, slug, directory, title, \
             version, time_created, time_updated) \
             VALUES ('ses_v2_main','p','s','/d','main v2','2.5.1',1000,2000)",
            [],
        )?;
        test_db::insert_message(
            &conn1,
            "msg_1",
            "ses_v2_main",
            "assistant",
            1,
            1000,
            "{}",
        )?;
        test_db::insert_part(
            &conn1,
            &test_db::PartRow {
                message_id: "msg_1",
                session_id: "ses_v2_main",
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 1000,
                time_updated: 2000,
                data: r#"{"type":"text","text":"hi"}"#,
            },
        )?;
        conn1.close().map_err(|(_, err)| err)?;

        // Aux DB lacks session_part: the entire DB must be ignored.
        let conn2 = Connection::open(dir.join("opencode-stable.db"))?;
        conn2.execute_batch(
            "CREATE TABLE session_v2 (
                id TEXT PRIMARY KEY,
                project_id TEXT NOT NULL,
                slug TEXT NOT NULL,
                directory TEXT NOT NULL,
                title TEXT,
                version TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL
            );
            CREATE TABLE session_message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                type TEXT NOT NULL,
                seq INTEGER NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL
            );",
        )?;
        conn2.execute(
            "INSERT INTO session_v2 VALUES ('ses_v2_aux','p','s2','/d2','aux v2','2.0.0',3000,4000)",
            [],
        )?;
        conn2.execute(
            "INSERT INTO session_message VALUES ('msg_2','ses_v2_aux','user',1,3000,3000,'{\"text\":\"hello\"}')",
            [],
        )?;
        conn2.close().map_err(|(_, err)| err)?;

        let target = DbTarget::Aggregate(dir.to_string_lossy().to_string());
        assert_eq!(resolve_session_id("ses_v2_aux", &target), Ok(None));
        assert_eq!(
            resolve_session_id("ses_v2_main", &target),
            Ok(Some("ses_v2_main".to_string()))
        );
        let rows = query_sessions_where(&target, "ORDER BY id", &[])?;
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].get("id").and_then(Value::as_str),
            Some("ses_v2_main")
        );

        let conn = open_aggregate_in(&dir.to_string_lossy())
            .ok_or("aggregate open")?;
        let msg_count: i64 =
            conn.query_row("SELECT count(*) FROM session_message", [], |r| {
                r.get(0)
            })?;
        assert_eq!(msg_count, 1);
        let part_count: i64 =
            conn.query_row("SELECT count(*) FROM session_part", [], |r| {
                r.get(0)
            })?;
        assert_eq!(part_count, 1);

        let _ = fs::remove_dir_all(&dir);
        Ok(())
    }
}
