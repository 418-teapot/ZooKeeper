use std::path::Path;

use rusqlite::Connection;

/// Create the `session_v2`, `session_message`, and `session_part` tables
/// matching `OpenCode` 2.4.1+.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the SQL table creation fails.
pub fn create_common_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE session_v2 (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            workspace_id TEXT,
            parent_id TEXT,
            slug TEXT NOT NULL,
            directory TEXT NOT NULL,
            path TEXT,
            title TEXT,
            version TEXT NOT NULL,
            cost REAL DEFAULT 0 NOT NULL,
            tokens_input INTEGER DEFAULT 0 NOT NULL,
            tokens_output INTEGER DEFAULT 0 NOT NULL,
            tokens_reasoning INTEGER DEFAULT 0 NOT NULL,
            tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
            tokens_cache_write INTEGER DEFAULT 0 NOT NULL,
            agent TEXT,
            model TEXT,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL,
            time_idle INTEGER,
            time_busy INTEGER,
            idle_outcome TEXT
        );
        CREATE TABLE session_message (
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
    )
}

/// Create a two-database fixture directory.
///
/// `opencode.db` holds `db1_ids` and `opencode-stable.db` holds
/// `db2_ids`, both with the full `session_v2`/`session_message`/
/// `session_part` schema. One message + part pair is inserted per
/// database (attached to the first id of each list) so the merge views can
/// be exercised for all three tables.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if any fixture table or row cannot be
/// created.
pub fn create_two_db_dir(
    dir: &Path,
    db1_ids: &[&str],
    db2_ids: &[&str],
) -> rusqlite::Result<()> {
    create_db_with_rows(&dir.join("opencode.db"), db1_ids)?;
    create_db_with_rows(&dir.join("opencode-stable.db"), db2_ids)
}

/// Create a second-DB fixture (session `ses-900` + one user message).
///
/// The session lives only in this database with unique
/// title/slug/agent/model values. Used by CLI integration tests to
/// exercise multi-DB aggregation.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if any fixture table or row cannot be
/// created.
pub fn create_second_db(path: &Path) -> rusqlite::Result<()> {
    let conn = Connection::open(path)?;
    create_common_tables(&conn)?;

    insert_session(
        &conn,
        &SessionRow {
            id: "ses-900",
            parent_id: None,
            title: "archived stable channel session",
            slug: "archived-stable-channel",
            agent: "kiwi",
            directory: "/srv",
            model: r#"{"id":"deepseek-v4","providerID":"deepseek"}"#,
            time_created: 1_715_000_600_000,
            time_updated: 1_715_000_700_000,
            cost: 0.001,
            tokens_input: 10,
            tokens_output: 5,
            tokens_reasoning: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
        },
    )?;

    insert_message(
        &conn,
        "msg-900",
        "ses-900",
        "user",
        1,
        1_715_000_610_000,
        r#"{"time":{"created":1715000610000},"text":"hello from the stable channel","files":[],"agents":[]}"#,
    )?;

    conn.close().map_err(|(_, err)| err)
}

/// Create a single fixture DB file with the full three-table schema and
/// one message + part row pair per (first) session.
fn create_db_with_rows(path: &Path, ids: &[&str]) -> rusqlite::Result<()> {
    let conn = Connection::open(path)?;
    create_common_tables(&conn)?;
    for id in ids {
        conn.execute(
            "INSERT INTO session_v2 (id, project_id, slug, directory, \
             version, time_created, time_updated) \
             VALUES (?1, 'proj-test', 'slug', '/app', '2.4.1', 0, 0)",
            rusqlite::params![id],
        )?;
    }
    if let Some(first) = ids.first() {
        let msg_id = format!("fix-msg-{first}");
        insert_message(
            &conn,
            &msg_id,
            first,
            "assistant",
            1,
            0,
            r#"{"content":[]}"#,
        )?;
        insert_part(
            &conn,
            &PartRow {
                message_id: &msg_id,
                session_id: first,
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 0,
                time_updated: 0,
                data: r#"{"type":"text","text":"fixture"}"#,
            },
        )?;
    }
    conn.close().map_err(|(_, err)| err)
}

/// Column values for one `session_v2` row in a CLI fixture database.
pub struct SessionRow<'a> {
    /// Primary key, e.g. `ses-001`.
    pub id: &'a str,
    /// Parent session id, or `None` for a root session.
    pub parent_id: Option<&'a str>,
    /// Human-readable session title.
    pub title: &'a str,
    /// URL-ish slug derived from the title.
    pub slug: &'a str,
    /// Agent that owns the session.
    pub agent: &'a str,
    /// Working directory recorded on the session.
    pub directory: &'a str,
    /// Raw JSON model descriptor, e.g. `{"id":"gpt-5","providerID":"openai"}`,
    /// or empty string for NULL.
    pub model: &'a str,
    /// Creation time in epoch milliseconds.
    pub time_created: i64,
    /// Last-update time in epoch milliseconds.
    pub time_updated: i64,
    /// Accumulated cost.
    pub cost: f64,
    /// Input token count.
    pub tokens_input: i64,
    /// Output token count.
    pub tokens_output: i64,
    /// Reasoning token count.
    pub tokens_reasoning: i64,
    /// Cache-read token count.
    pub tokens_cache_read: i64,
    /// Cache-write token count.
    pub tokens_cache_write: i64,
}

/// Insert one `session_v2` row from `row`.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the insert fails.
pub fn insert_session(
    conn: &Connection,
    row: &SessionRow<'_>,
) -> rusqlite::Result<()> {
    let model = (!row.model.is_empty()).then_some(row.model);
    let agent = (!row.agent.is_empty()).then_some(row.agent);
    conn.execute(
        "INSERT INTO session_v2 (
            id, project_id, parent_id, slug, directory, title, version,
            cost, tokens_input, tokens_output, tokens_reasoning,
            tokens_cache_read, tokens_cache_write, agent, model,
            time_created, time_updated
        ) VALUES (
            ?1, 'proj-test', ?2, ?3, ?4, ?5, '2.4.1',
            ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
        )",
        rusqlite::params![
            row.id,
            row.parent_id,
            row.slug,
            row.directory,
            row.title,
            row.cost,
            row.tokens_input,
            row.tokens_output,
            row.tokens_reasoning,
            row.tokens_cache_read,
            row.tokens_cache_write,
            agent,
            model,
            row.time_created,
            row.time_updated,
        ],
    )?;
    Ok(())
}

/// Insert one `session_message` row.
///
/// `msg_type` is stored in the `type` column; `data` is the raw JSON
/// payload stored on the row.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the insert fails.
pub fn insert_message(
    conn: &Connection,
    id: &str,
    session_id: &str,
    msg_type: &str,
    seq: i64,
    time_created: i64,
    data: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO session_message (
            id, session_id, type, seq, time_created, time_updated, data
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            id,
            session_id,
            msg_type,
            seq,
            time_created,
            time_created,
            data,
        ],
    )?;
    Ok(())
}

/// Column values for one `session_part` row in a fixture database.
pub struct PartRow<'a> {
    /// Owning `session_message.id`.
    pub message_id: &'a str,
    /// Owning `session_v2.id`.
    pub session_id: &'a str,
    /// Zero-based part index within the message.
    pub ordinal: i64,
    /// Part kind (`text`, `reasoning`, `tool`).
    pub part_type: &'a str,
    /// Tool call id (`tool_...`), or `None` for non-tool parts.
    pub call_id: Option<&'a str>,
    /// Creation time in epoch milliseconds.
    pub time_created: i64,
    /// Last-update time in epoch milliseconds.
    pub time_updated: i64,
    /// Raw JSON part payload.
    pub data: &'a str,
}

/// Insert one `session_part` row.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the insert fails.
pub fn insert_part(
    conn: &Connection,
    row: &PartRow<'_>,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO session_part (
            message_id, session_id, ordinal, type, call_id,
            time_created, time_updated, data
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            row.message_id,
            row.session_id,
            row.ordinal,
            row.part_type,
            row.call_id,
            row.time_created,
            row.time_updated,
            row.data,
        ],
    )?;
    Ok(())
}

/// Insert the two sessions shared verbatim by the `zfind`, `zinspect`,
/// and `ztrace` CLI fixtures.
///
/// `ses-001` is the root "auth middleware debug" session (agent
/// `beaver`, `/app`) and `ses-002` is the root "DB migration from v2 to
/// v3" session (agent `lynx`, `/db`, with no session-level model so
/// model-absent tests remain deterministic).
///
/// Call [`create_common_tables`] before this helper.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if either insert fails.
pub fn seed_common_sessions(conn: &Connection) -> rusqlite::Result<()> {
    insert_session(
        conn,
        &SessionRow {
            id: "ses-001",
            parent_id: None,
            title: "auth middleware debug",
            slug: "auth-middleware-debug",
            agent: "beaver",
            directory: "/app",
            model: r#"{"id":"gpt-5","providerID":"openai"}"#,
            time_created: 1_715_000_000_000,
            time_updated: 1_715_000_100_000,
            cost: 0.012,
            tokens_input: 500,
            tokens_output: 300,
            tokens_reasoning: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
        },
    )?;
    insert_session(
        conn,
        &SessionRow {
            id: "ses-002",
            parent_id: None,
            title: "DB migration from v2 to v3",
            slug: "db-migration-v2-v3",
            agent: "lynx",
            directory: "/db",
            model: "",
            time_created: 1_715_000_200_000,
            time_updated: 1_715_000_300_000,
            cost: 0.008,
            tokens_input: 200,
            tokens_output: 100,
            tokens_reasoning: 50,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
        },
    )
}

/// Create the `conversation_summaries` table matching Antigravity's
/// summary database.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the SQL table creation fails.
pub fn create_antigravity_summaries_table(
    conn: &Connection,
) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            preview TEXT NOT NULL DEFAULT '',
            last_modified_time TEXT NOT NULL DEFAULT '',
            workspace_uris TEXT NOT NULL DEFAULT '',
            agent_name TEXT NOT NULL DEFAULT '',
            parent_conversation_id TEXT NOT NULL DEFAULT ''
        );",
    )
}

/// Row fields for inserting into Antigravity `conversation_summaries`.
pub struct AntigravitySummaryRow<'a> {
    /// Conversation UUID.
    pub conversation_id: &'a str,
    /// Conversation title.
    pub title: &'a str,
    /// Preview fallback when title is empty.
    pub preview: &'a str,
    /// Modified timestamp text (`YYYY-MM-DD HH:MM:SS.ffffff+00:00`).
    pub last_modified_time: &'a str,
    /// JSON-encoded array of workspace URIs.
    pub workspace_uris: &'a str,
    /// Agent name (`""` when none).
    pub agent_name: &'a str,
    /// Parent conversation UUID (`""` for root sessions).
    pub parent_conversation_id: &'a str,
}

/// Insert a row into Antigravity's `conversation_summaries` table.
///
/// # Errors
///
/// Returns a `rusqlite::Error` if the SQL insert fails.
pub fn insert_antigravity_summary(
    conn: &Connection,
    row: &AntigravitySummaryRow<'_>,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO conversation_summaries (
            conversation_id, title, preview, last_modified_time,
            workspace_uris, agent_name, parent_conversation_id
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            row.conversation_id,
            row.title,
            row.preview,
            row.last_modified_time,
            row.workspace_uris,
            row.agent_name,
            row.parent_conversation_id,
        ],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestResult;

    /// Open an in-memory DB with the `session_v2`/`session_message` tables ready.
    fn memory_db() -> Result<Connection, rusqlite::Error> {
        let conn = Connection::open_in_memory()?;
        create_common_tables(&conn)?;
        Ok(conn)
    }

    fn session_text(
        conn: &Connection,
        id: &str,
        column: &str,
    ) -> rusqlite::Result<String> {
        conn.query_row(
            &format!("SELECT {column} FROM session_v2 WHERE id = ?1"),
            rusqlite::params![id],
            |row| row.get(0),
        )
    }

    fn session_i64(
        conn: &Connection,
        id: &str,
        column: &str,
    ) -> rusqlite::Result<i64> {
        conn.query_row(
            &format!("SELECT {column} FROM session_v2 WHERE id = ?1"),
            rusqlite::params![id],
            |row| row.get(0),
        )
    }

    fn session_f64(
        conn: &Connection,
        id: &str,
        column: &str,
    ) -> rusqlite::Result<f64> {
        conn.query_row(
            &format!("SELECT {column} FROM session_v2 WHERE id = ?1"),
            rusqlite::params![id],
            |row| row.get(0),
        )
    }

    #[test]
    fn test_seed_common_sessions_count() -> TestResult {
        let conn = memory_db()?;
        seed_common_sessions(&conn)?;
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM session_v2", [], |row| {
                row.get(0)
            })?;
        assert_eq!(count, 2);
        Ok(())
    }

    #[test]
    fn test_seed_common_sessions_ses_001() -> TestResult {
        let conn = memory_db()?;
        seed_common_sessions(&conn)?;
        assert_eq!(
            session_text(&conn, "ses-001", "title")?,
            "auth middleware debug"
        );
        assert_eq!(
            session_text(&conn, "ses-001", "slug")?,
            "auth-middleware-debug"
        );
        assert_eq!(session_text(&conn, "ses-001", "agent")?, "beaver");
        assert_eq!(session_text(&conn, "ses-001", "directory")?, "/app");
        assert_eq!(
            session_text(&conn, "ses-001", "model")?,
            r#"{"id":"gpt-5","providerID":"openai"}"#
        );
        assert_eq!(
            session_i64(&conn, "ses-001", "time_created")?,
            1_715_000_000_000
        );
        assert!(
            (session_f64(&conn, "ses-001", "cost")? - 0.012).abs()
                < f64::EPSILON
        );
        assert_eq!(session_i64(&conn, "ses-001", "tokens_input")?, 500);
        assert_eq!(session_i64(&conn, "ses-001", "tokens_output")?, 300);
        Ok(())
    }

    #[test]
    fn test_seed_common_sessions_ses_002() -> TestResult {
        let conn = memory_db()?;
        seed_common_sessions(&conn)?;
        assert_eq!(
            session_text(&conn, "ses-002", "title")?,
            "DB migration from v2 to v3"
        );
        assert_eq!(session_text(&conn, "ses-002", "agent")?, "lynx");
        assert_eq!(session_text(&conn, "ses-002", "directory")?, "/db");
        assert_eq!(
            session_i64(&conn, "ses-002", "time_created")?,
            1_715_000_200_000
        );
        assert_eq!(session_i64(&conn, "ses-002", "tokens_reasoning")?, 50);
        Ok(())
    }

    #[test]
    fn test_insert_session_null_parent() -> TestResult {
        let conn = memory_db()?;
        insert_session(
            &conn,
            &SessionRow {
                id: "ses-100",
                parent_id: None,
                title: "t",
                slug: "s",
                agent: "a",
                directory: "/d",
                model: "",
                time_created: 1,
                time_updated: 2,
                cost: 0.0,
                tokens_input: 0,
                tokens_output: 0,
                tokens_reasoning: 0,
                tokens_cache_read: 0,
                tokens_cache_write: 0,
            },
        )?;
        let parent: Option<String> = conn.query_row(
            "SELECT parent_id FROM session_v2 WHERE id = 'ses-100'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(parent, None);
        Ok(())
    }

    #[test]
    fn test_insert_message_and_part_roundtrip() -> TestResult {
        let conn = memory_db()?;
        insert_message(
            &conn,
            "msg-001",
            "ses-001",
            "assistant",
            1,
            1_715_000_010_000,
            "{}",
        )?;
        insert_part(
            &conn,
            &PartRow {
                message_id: "msg-001",
                session_id: "ses-001",
                ordinal: 0,
                part_type: "text",
                call_id: None,
                time_created: 1_715_000_010_000,
                time_updated: 1_715_000_010_000,
                data: r#"{"type":"text","text":"hi"}"#,
            },
        )?;
        let (sid, mtype, data): (String, String, String) = conn.query_row(
            "SELECT session_id, type, data FROM session_message WHERE id = 'msg-001'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(sid, "ses-001");
        assert_eq!(mtype, "assistant");
        assert_eq!(data, "{}");

        let pdata: String = conn.query_row(
            "SELECT data FROM session_part WHERE message_id = 'msg-001' AND ordinal = 0",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(pdata, r#"{"type":"text","text":"hi"}"#);
        Ok(())
    }
}
