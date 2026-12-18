//! Local SQLite FTS5 cross-session conversation search index.
//!
//! Indexes public `log.jsonl` payloads from `<data_dir>/sessions-v1/<session_id>/log.jsonl`
//! into `<state_dir>/search-fts5.sqlite3`. Never writes inside the operator's `sessions-v1`
//! directory. Strictly validates log format versions and surfaces unknown/malformed versions
//! as inspectable warnings instead of silently skipping them.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use anyhow::Context;
use pt_bridge::{ConversationSearchHit, SearchConversationsResponse};
use pt_wire::{
    PublicAttributionV1, PublicBlockV1, PublicHistoryBodyV1, PublicHistoryItemV1,
    UnknownWireReason, WireStreamKind, WireStrict,
};
use rusqlite::{params, Connection};
use serde_json::Value;

const DB_FILENAME: &str = "search-fts5.sqlite3";
const DEFAULT_LIMIT: usize = 25;
const MAX_LIMIT: usize = 100;

/// Local SQLite FTS5 index over saved `<data_dir>/sessions-v1/*/log.jsonl` files.
pub struct ConversationSearchIndex {
    db_path: PathBuf,
    sessions_v1_dir: PathBuf,
    conn: Mutex<Option<Connection>>,
}

#[derive(Debug, Clone)]
struct IndexedSessionRow {
    title: String,
    project_cwd: String,
    file_size: i64,
    mtime_ns: i64,
    format_size: i64,
    format_mtime_ns: i64,
    content_hash: String,
    warning: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedMessage {
    turn_index: u64,
    prompt_id: Option<String>,
    role: String,
    content: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedLog {
    messages: Vec<ParsedMessage>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone)]
struct SessionMeta {
    title: String,
    project_cwd: String,
}

impl ConversationSearchIndex {
    pub fn new(state_dir: &Path, polytoken_data_dir: &Path) -> Self {
        Self {
            db_path: state_dir.join(DB_FILENAME),
            sessions_v1_dir: polytoken_data_dir.join("sessions-v1"),
            conn: Mutex::new(None),
        }
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    fn with_conn<T>(&self, f: impl FnOnce(&mut Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("search index mutex poisoned"))?;
        if guard.is_none() {
            if let Some(parent) = self.db_path.parent() {
                std::fs::create_dir_all(parent).with_context(|| {
                    format!("create search index directory {}", parent.display())
                })?;
            }
            let conn = Connection::open(&self.db_path)
                .with_context(|| format!("open search index {}", self.db_path.display()))?;
            init_schema(&conn)?;
            *guard = Some(conn);
        }
        let conn = guard.as_mut().expect("connection initialized");
        f(conn)
    }

    /// Synchronize the FTS5 index with disk and execute a ranked full-text search.
    pub fn search(
        &self,
        raw_query: &str,
        limit: Option<usize>,
    ) -> anyhow::Result<SearchConversationsResponse> {
        let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let trimmed = raw_query.trim();
        self.with_conn(|conn| {
            let warnings = sync_index(conn, &self.sessions_v1_dir)?;
            if trimmed.is_empty() {
                return Ok(SearchConversationsResponse {
                    hits: Vec::new(),
                    warnings,
                });
            }
            let Some(fts_query) = build_fts5_query(trimmed) else {
                return Ok(SearchConversationsResponse {
                    hits: Vec::new(),
                    warnings,
                });
            };
            let mut stmt = conn.prepare(
                "SELECT
                    m.session_id,
                    m.title,
                    m.project_cwd,
                    m.turn_index,
                    m.prompt_id,
                    m.role,
                    snippet(search_messages_fts, 0, '«', '»', '…', 18) AS snip
                 FROM search_messages_fts
                 JOIN search_messages m ON m.id = search_messages_fts.rowid
                 WHERE search_messages_fts MATCH ?1
                 ORDER BY bm25(search_messages_fts), m.id DESC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![fts_query, limit as i64], |row| {
                let session_id: String = row.get(0)?;
                let title: String = row.get(1)?;
                let project_cwd: String = row.get(2)?;
                let turn_index: i64 = row.get(3)?;
                let prompt_id: Option<String> = row.get(4)?;
                let role: String = row.get(5)?;
                let raw_snip: String = row.get(6)?;
                let matched_text = extract_matched_text(&raw_snip, trimmed);
                let snippet = raw_snip.replace(['«', '»'], "");
                Ok(ConversationSearchHit {
                    session_key: format!("local:{session_id}"),
                    session_id,
                    title,
                    project_cwd,
                    turn_index: u64::try_from(turn_index).unwrap_or(0),
                    prompt_id,
                    role,
                    snippet,
                    matched_text,
                })
            })?;
            let mut hits = Vec::new();
            for row in rows {
                hits.push(row?);
            }
            Ok(SearchConversationsResponse { hits, warnings })
        })
    }

    /// Immediately purge and (if still present on disk) re-index a single session.
    /// Called on rewind, compaction, context clear, and archive/delete so stale hits
    /// never linger in the index.
    pub fn invalidate_session(&self, session_id: &str) -> anyhow::Result<()> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return Ok(());
        }
        self.with_conn(|conn| {
            delete_session_rows(conn, session_id)?;
            let session_dir = self.sessions_v1_dir.join(session_id);
            let log_path = session_dir.join("log.jsonl");
            if log_path.is_file() {
                let _ = index_single_session(conn, session_id, &session_dir, &log_path, None)?;
            }
            Ok(())
        })
    }
}

fn init_schema(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;

         CREATE TABLE IF NOT EXISTS indexed_sessions (
             session_id TEXT PRIMARY KEY,
             title TEXT NOT NULL,
             project_cwd TEXT NOT NULL,
             file_size INTEGER NOT NULL,
             mtime_ns INTEGER NOT NULL,
             format_size INTEGER NOT NULL DEFAULT -1,
             format_mtime_ns INTEGER NOT NULL DEFAULT 0,
             content_hash TEXT NOT NULL,
             warning TEXT
         );

         CREATE TABLE IF NOT EXISTS search_messages (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             session_id TEXT NOT NULL,
             title TEXT NOT NULL,
             project_cwd TEXT NOT NULL,
             turn_index INTEGER NOT NULL,
             prompt_id TEXT,
             role TEXT NOT NULL,
             content TEXT NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_search_messages_session
             ON search_messages(session_id);

         CREATE VIRTUAL TABLE IF NOT EXISTS search_messages_fts USING fts5(
             content,
             content='search_messages',
             content_rowid='id',
             tokenize='unicode61'
         );

         CREATE TRIGGER IF NOT EXISTS search_messages_ai
         AFTER INSERT ON search_messages BEGIN
             INSERT INTO search_messages_fts(rowid, content)
             VALUES (new.id, new.content);
         END;

         CREATE TRIGGER IF NOT EXISTS search_messages_ad
         AFTER DELETE ON search_messages BEGIN
             INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
             VALUES ('delete', old.id, old.content);
         END;

         CREATE TRIGGER IF NOT EXISTS search_messages_au
         AFTER UPDATE ON search_messages BEGIN
             INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
             VALUES ('delete', old.id, old.content);
             INSERT INTO search_messages_fts(rowid, content)
             VALUES (new.id, new.content);
         END;",
    )?;
    // Upgrade older local cache DBs in place if they predate format.json staleness columns.
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN format_size INTEGER NOT NULL DEFAULT -1",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN format_mtime_ns INTEGER NOT NULL DEFAULT 0",
        [],
    );
    Ok(())
}

fn delete_session_rows(conn: &mut Connection, session_id: &str) -> anyhow::Result<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "DELETE FROM search_messages WHERE session_id = ?1",
        params![session_id],
    )?;
    tx.execute(
        "DELETE FROM indexed_sessions WHERE session_id = ?1",
        params![session_id],
    )?;
    tx.commit()?;
    Ok(())
}

fn load_indexed_sessions(conn: &Connection) -> anyhow::Result<HashMap<String, IndexedSessionRow>> {
    let mut stmt = conn.prepare(
        "SELECT session_id, title, project_cwd, file_size, mtime_ns, format_size, format_mtime_ns, content_hash, warning
         FROM indexed_sessions",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            IndexedSessionRow {
                title: row.get(1)?,
                project_cwd: row.get(2)?,
                file_size: row.get(3)?,
                mtime_ns: row.get(4)?,
                format_size: row.get(5)?,
                format_mtime_ns: row.get(6)?,
                content_hash: row.get(7)?,
                warning: row.get(8)?,
            },
        ))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (id, entry) = row?;
        map.insert(id, entry);
    }
    Ok(map)
}

fn sync_index(conn: &mut Connection, sessions_v1_dir: &Path) -> anyhow::Result<Vec<String>> {
    let existing = load_indexed_sessions(conn)?;
    let mut seen = HashSet::new();
    let mut warnings = Vec::new();

    if let Ok(entries) = std::fs::read_dir(sessions_v1_dir) {
        let mut dirs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        dirs.sort();

        for session_dir in dirs {
            let Some(session_id) = session_dir
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let log_path = session_dir.join("log.jsonl");
            if !log_path.is_file() {
                continue;
            }
            seen.insert(session_id.to_string());
            let prev = existing.get(session_id);
            if let Some(warn) =
                index_single_session(conn, session_id, &session_dir, &log_path, prev)?
            {
                warnings.extend(
                    warn.lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty())
                        .map(str::to_string),
                );
            }
        }
    }

    for stale_id in existing.keys() {
        if !seen.contains(stale_id) {
            delete_session_rows(conn, stale_id)?;
        }
    }

    Ok(warnings)
}

fn file_stat(path: &Path) -> anyhow::Result<(i64, i64)> {
    let meta = std::fs::metadata(path)?;
    let size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    Ok((size, mtime_ns))
}

fn fnv1a_update(hash: &mut u64, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u64::from(b);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

fn session_content_hash(format_bytes: Option<&[u8]>, log_bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    match format_bytes {
        Some(bytes) => {
            fnv1a_update(&mut hash, b"fmt:1\0");
            fnv1a_update(&mut hash, bytes);
        }
        None => {
            fnv1a_update(&mut hash, b"fmt:0\0");
        }
    }
    fnv1a_update(&mut hash, b"\0log:\0");
    fnv1a_update(&mut hash, log_bytes);
    format!("{hash:016x}")
}

fn read_session_meta(session_dir: &Path, session_id: &str) -> SessionMeta {
    let mut title = None;
    let mut project_cwd = None;

    for filename in ["session.json", "record.json"] {
        let Ok(raw) = std::fs::read_to_string(session_dir.join(filename)) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if title.is_none() {
            title = ["inferred_title", "session_title", "title", "last_user_message_preview"]
                .iter()
                .find_map(|k| {
                    val.get(*k)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                });
        }
        if project_cwd.is_none() {
            project_cwd = ["project_path", "project_cwd", "cwd"]
                .iter()
                .find_map(|k| {
                    val.get(*k)
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                });
        }
    }

    let project_cwd = project_cwd.unwrap_or_default();
    let title = title.unwrap_or_else(|| {
        let fallback = project_cwd
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .unwrap_or("");
        if fallback.is_empty() {
            session_id.to_string()
        } else {
            fallback.to_string()
        }
    });
    SessionMeta { title, project_cwd }
}

fn index_single_session(
    conn: &mut Connection,
    session_id: &str,
    session_dir: &Path,
    log_path: &Path,
    prev: Option<&IndexedSessionRow>,
) -> anyhow::Result<Option<String>> {
    let (file_size, mtime_ns) = match file_stat(log_path) {
        Ok(stat) => stat,
        Err(err) => {
            return Ok(Some(format!(
                "session {session_id}: failed to stat log.jsonl: {err}"
            )));
        }
    };
    let format_path = session_dir.join("format.json");
    let (format_size, format_mtime_ns) = match std::fs::metadata(&format_path) {
        Ok(meta) => {
            let size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
                .unwrap_or(0);
            (size, mtime)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (-1, 0),
        Err(err) => {
            return Ok(Some(format!(
                "session {session_id}: failed to stat format.json: {err}"
            )));
        }
    };
    let meta = read_session_meta(session_dir, session_id);

    if let Some(prev) = prev {
        if prev.file_size == file_size
            && prev.mtime_ns == mtime_ns
            && prev.format_size == format_size
            && prev.format_mtime_ns == format_mtime_ns
            && prev.title == meta.title
            && prev.project_cwd == meta.project_cwd
        {
            return Ok(prev.warning.clone());
        }
    }

    let format_bytes = if format_size >= 0 {
        match std::fs::read(&format_path) {
            Ok(b) => Some(b),
            Err(err) => {
                return Ok(Some(format!(
                    "session {session_id}: failed to read format.json: {err}"
                )));
            }
        }
    } else {
        None
    };

    let bytes = match std::fs::read(log_path) {
        Ok(b) => b,
        Err(err) => {
            return Ok(Some(format!(
                "session {session_id}: failed to read log.jsonl: {err}"
            )));
        }
    };
    let content_hash = session_content_hash(format_bytes.as_deref(), &bytes);

    if let Some(prev) = prev {
        if prev.content_hash == content_hash
            && prev.title == meta.title
            && prev.project_cwd == meta.project_cwd
        {
            conn.execute(
                "UPDATE indexed_sessions
                 SET file_size = ?1, mtime_ns = ?2, format_size = ?3, format_mtime_ns = ?4
                 WHERE session_id = ?5",
                params![file_size, mtime_ns, format_size, format_mtime_ns, session_id],
            )?;
            return Ok(prev.warning.clone());
        }
    }

    if let Some(ref fmt_bytes) = format_bytes {
        if let Err(warn) = validate_format_json(session_id, fmt_bytes) {
            store_session_warning(
                conn,
                session_id,
                &meta,
                file_size,
                mtime_ns,
                format_size,
                format_mtime_ns,
                &content_hash,
                &warn,
            )?;
            return Ok(Some(warn));
        }
    }

    let raw = match std::str::from_utf8(&bytes) {
        Ok(s) => s,
        Err(err) => {
            let warn = format!("session {session_id}: log.jsonl is not valid UTF-8 ({err})");
            store_session_warning(
                conn,
                session_id,
                &meta,
                file_size,
                mtime_ns,
                format_size,
                format_mtime_ns,
                &content_hash,
                &warn,
            )?;
            return Ok(Some(warn));
        }
    };

    match parse_log_jsonl(session_id, raw) {
        Ok(parsed) => {
            let warning = (!parsed.warnings.is_empty()).then(|| parsed.warnings.join("\n"));
            let tx = conn.transaction()?;
            tx.execute(
                "DELETE FROM search_messages WHERE session_id = ?1",
                params![session_id],
            )?;
            {
                let mut insert = tx.prepare(
                    "INSERT INTO search_messages
                        (session_id, title, project_cwd, turn_index, prompt_id, role, content)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )?;
                for msg in &parsed.messages {
                    insert.execute(params![
                        session_id,
                        meta.title,
                        meta.project_cwd,
                        i64::try_from(msg.turn_index).unwrap_or(0),
                        msg.prompt_id.as_deref(),
                        msg.role,
                        msg.content,
                    ])?;
                }
            }
            tx.execute(
                "INSERT OR REPLACE INTO indexed_sessions
                    (session_id, title, project_cwd, file_size, mtime_ns, format_size, format_mtime_ns, content_hash, warning)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    session_id,
                    meta.title,
                    meta.project_cwd,
                    file_size,
                    mtime_ns,
                    format_size,
                    format_mtime_ns,
                    content_hash,
                    warning.as_deref(),
                ],
            )?;
            tx.commit()?;
            Ok(warning)
        }
        Err(warn) => {
            store_session_warning(
                conn,
                session_id,
                &meta,
                file_size,
                mtime_ns,
                format_size,
                format_mtime_ns,
                &content_hash,
                &warn,
            )?;
            Ok(Some(warn))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn store_session_warning(
    conn: &mut Connection,
    session_id: &str,
    meta: &SessionMeta,
    file_size: i64,
    mtime_ns: i64,
    format_size: i64,
    format_mtime_ns: i64,
    content_hash: &str,
    warning: &str,
) -> anyhow::Result<()> {
    let tx = conn.transaction()?;
    tx.execute(
        "DELETE FROM search_messages WHERE session_id = ?1",
        params![session_id],
    )?;
    tx.execute(
        "INSERT OR REPLACE INTO indexed_sessions
            (session_id, title, project_cwd, file_size, mtime_ns, format_size, format_mtime_ns, content_hash, warning)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            session_id,
            meta.title,
            meta.project_cwd,
            file_size,
            mtime_ns,
            format_size,
            format_mtime_ns,
            content_hash,
            warning,
        ],
    )?;
    tx.commit()?;
    Ok(())
}

/// Strictly validate `sessions-v1/<session_id>/format.json` against Polytoken v0.10.4 (`format_version == 1`).
fn validate_format_json(session_id: &str, bytes: &[u8]) -> Result<(), String> {
    let raw = std::str::from_utf8(bytes)
        .map_err(|err| format!("session {session_id}: format.json is not valid UTF-8 ({err})"))?;
    let val: Value = serde_json::from_str(raw)
        .map_err(|err| format!("session {session_id}: malformed JSON in format.json: {err}"))?;
    let Some(obj) = val.as_object() else {
        return Err(format!(
            "session {session_id}: malformed format.json (expected JSON object)"
        ));
    };
    let Some(ver) = obj.get("format_version") else {
        return Err(format!(
            "session {session_id}: format.json is missing required format_version"
        ));
    };
    if ver.as_u64() != Some(1) {
        return Err(format!(
            "session {session_id}: unsupported format.json format_version {ver} (expected 1)"
        ));
    }
    Ok(())
}

fn ensure_turn_index(
    turn_order: &mut Vec<String>,
    turn_index_by_id: &mut HashMap<String, u64>,
    turn_id: &str,
) -> u64 {
    if let Some(&idx) = turn_index_by_id.get(turn_id) {
        return idx;
    }
    let idx = turn_order.len() as u64;
    turn_order.push(turn_id.to_string());
    turn_index_by_id.insert(turn_id.to_string(), idx);
    idx
}

const KNOWN_LOG_ENVELOPE_KEYS: &[&str] = &[
    "attribution",
    "committed_at",
    "index",
    "lineage",
    "message",
    "prompt_id",
    "public_payload",
];

fn collect_unknown_object_keys(
    obj: &serde_json::Map<String, Value>,
    known_keys: &[&str],
) -> Vec<String> {
    let mut unknown: Vec<String> = obj
        .keys()
        .filter(|k| !known_keys.contains(&k.as_str()))
        .cloned()
        .collect();
    unknown.sort();
    unknown
}

/// Parse Polytoken v0.10.4 `sessions-v1/<session_id>/log.jsonl` records (`PublicHistoryItemV1`
/// envelopes) into searchable user & assistant messages with transcript-accurate `turn_index`
/// and `prompt_id`. Validates the strict `v0.10.4` schema and surfaces unknown variants or
/// unexpected extra fields as inspectable warnings (with `session_id`, 1-based line number, and
/// field/variant details). Returns `Err(warning)` on malformed JSON or broken envelope shapes.
fn parse_log_jsonl(session_id: &str, raw: &str) -> Result<ParsedLog, String> {
    let mut messages: Vec<ParsedMessage> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut turn_order: Vec<String> = Vec::new();
    let mut turn_index_by_id: HashMap<String, u64> = HashMap::new();

    for (idx, raw_line) in raw.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let val: Value = serde_json::from_str(line).map_err(|err| {
            format!("session {session_id}: malformed JSON in log.jsonl line {line_no}: {err}")
        })?;
        let Some(obj) = val.as_object() else {
            return Err(format!(
                "session {session_id}: malformed log.jsonl record on line {line_no} (expected JSON object)"
            ));
        };

        // Unwrap Polytoken v0.10.4 `public_payload` envelope (or direct `PublicHistoryItemV1`).
        let item_val = if let Some(payload) = obj.get("public_payload") {
            for key in collect_unknown_object_keys(obj, KNOWN_LOG_ENVELOPE_KEYS) {
                warnings.push(format!(
                    "session {session_id}: log.jsonl line {line_no}: unknown log envelope field \"{key}\""
                ));
            }
            if let Some(attr_val) = obj.get("attribution") {
                match serde_json::from_value::<PublicAttributionV1>(attr_val.clone()) {
                    Ok(attr) => {
                        for diag in attr.collect_wire_diagnostics(WireStreamKind::History, "", None)
                        {
                            if diag.reason == UnknownWireReason::UnhandledFields {
                                let fields = diag.unhandled_field_paths.join(", ");
                                warnings.push(format!(
                                    "session {session_id}: log.jsonl line {line_no}: unknown attribution field(s) [{fields}]"
                                ));
                            }
                        }
                    }
                    Err(err) => {
                        warnings.push(format!(
                            "session {session_id}: log.jsonl line {line_no}: invalid log envelope attribution: {err}"
                        ));
                    }
                }
            }

            let Some(payload_obj) = payload.as_object() else {
                return Err(format!(
                    "session {session_id}: malformed public_payload on line {line_no} (expected JSON object)"
                ));
            };
            let Some(state) = payload_obj.get("state").and_then(Value::as_str) else {
                return Err(format!(
                    "session {session_id}: missing public_payload.state on line {line_no}"
                ));
            };
            match state {
                "non_public" => {
                    for key in collect_unknown_object_keys(payload_obj, &["state"]) {
                        warnings.push(format!(
                            "session {session_id}: log.jsonl line {line_no}: unknown public_payload field \"{key}\""
                        ));
                    }
                    continue;
                }
                "present" => {
                    for key in collect_unknown_object_keys(payload_obj, &["state", "item"]) {
                        warnings.push(format!(
                            "session {session_id}: log.jsonl line {line_no}: unknown public_payload field \"{key}\""
                        ));
                    }
                    let Some(item_val) = payload_obj.get("item").filter(|v| v.is_object()) else {
                        return Err(format!(
                            "session {session_id}: missing public_payload.item on line {line_no}"
                        ));
                    };
                    item_val.clone()
                }
                other => {
                    return Err(format!(
                        "session {session_id}: unsupported public_payload.state {other:?} on line {line_no}"
                    ));
                }
            }
        } else if obj.get("body").and_then(Value::as_object).is_some() {
            val
        } else {
            return Err(format!(
                "session {session_id}: unrecognized log.jsonl record on line {line_no} (missing public_payload)"
            ));
        };

        let item: PublicHistoryItemV1 = serde_json::from_value(item_val).map_err(|err| {
            format!("session {session_id}: invalid PublicHistoryItemV1 on line {line_no}: {err}")
        })?;

        for diag in
            item.collect_wire_diagnostics(WireStreamKind::History, "", item.emitted_at.as_deref())
        {
            match diag.reason {
                UnknownWireReason::UnknownVariant => {
                    let kind = diag.wire_type.as_deref().unwrap_or("<missing type>");
                    warnings.push(format!(
                        "session {session_id}: log.jsonl line {line_no}: unknown history variant \"{kind}\""
                    ));
                }
                UnknownWireReason::UnhandledFields => {
                    let context = diag.wire_type.as_deref().unwrap_or("PublicHistoryItemV1");
                    let fields = diag.unhandled_field_paths.join(", ");
                    warnings.push(format!(
                        "session {session_id}: log.jsonl line {line_no}: unknown field(s) [{fields}] in {context}"
                    ));
                }
                UnknownWireReason::DecodeError => {
                    warnings.push(format!(
                        "session {session_id}: log.jsonl line {line_no}: decode error in PublicHistoryItemV1"
                    ));
                }
            }
        }

        let raw_index = item.raw_index;
        let prompt_id = item
            .prompt_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        match &item.body {
            PublicHistoryBodyV1::UserMessage(user) => {
                let turn_id = prompt_id
                    .clone()
                    .unwrap_or_else(|| format!("turn-{raw_index}"));
                let turn_index =
                    ensure_turn_index(&mut turn_order, &mut turn_index_by_id, &turn_id);
                let text = user.content.text.trim();
                if !text.is_empty() {
                    if let Some(existing) = prompt_id.as_ref().and_then(|pid| {
                        messages.iter_mut().find(|m| {
                            m.role == "user"
                                && m.turn_index == turn_index
                                && m.prompt_id.as_deref() == Some(pid.as_str())
                        })
                    }) {
                        existing.content.push('\n');
                        existing.content.push_str(text);
                    } else {
                        messages.push(ParsedMessage {
                            turn_index,
                            prompt_id,
                            role: "user".to_string(),
                            content: text.to_string(),
                        });
                    }
                }
            }
            PublicHistoryBodyV1::AssistantMessage(assistant) => {
                let turn_id = prompt_id
                    .clone()
                    .unwrap_or_else(|| format!("turn-{raw_index}"));
                let turn_index =
                    ensure_turn_index(&mut turn_order, &mut turn_index_by_id, &turn_id);
                let parts: Vec<&str> = assistant
                    .blocks
                    .iter()
                    .filter_map(|block| match block {
                        PublicBlockV1::Text(t) => {
                            let trimmed = t.text.text.trim();
                            (!trimmed.is_empty()).then_some(trimmed)
                        }
                        PublicBlockV1::Thinking(_)
                        | PublicBlockV1::ToolUse(_)
                        | PublicBlockV1::ToolResult(_)
                        | PublicBlockV1::Image(_)
                        | PublicBlockV1::Unknown(_) => None,
                    })
                    .collect();
                if !parts.is_empty() {
                    let text = parts.join("\n");
                    if let Some(existing) = prompt_id.as_ref().and_then(|pid| {
                        messages.iter_mut().find(|m| {
                            m.role == "assistant"
                                && m.turn_index == turn_index
                                && m.prompt_id.as_deref() == Some(pid.as_str())
                        })
                    }) {
                        existing.content.push('\n');
                        existing.content.push_str(&text);
                    } else {
                        messages.push(ParsedMessage {
                            turn_index,
                            prompt_id,
                            role: "assistant".to_string(),
                            content: text,
                        });
                    }
                }
            }
            // Recognized Polytoken v0.10.4 non-message history items (skipped cleanly, 0 warnings).
            PublicHistoryBodyV1::ToolResult(_)
            | PublicHistoryBodyV1::FacetSwitch(_)
            | PublicHistoryBodyV1::ModelSwitch(_)
            | PublicHistoryBodyV1::McpServerSwitch(_)
            | PublicHistoryBodyV1::ModelOptionsChanged(_)
            | PublicHistoryBodyV1::ContextCleared(_)
            | PublicHistoryBodyV1::Compaction(_)
            | PublicHistoryBodyV1::SystemReminder(_)
            | PublicHistoryBodyV1::NotificationBatch(_)
            | PublicHistoryBodyV1::SubagentSpawn(_)
            | PublicHistoryBodyV1::SubagentComplete(_)
            | PublicHistoryBodyV1::SessionLifecycle(_)
            | PublicHistoryBodyV1::PluginCard(_)
            | PublicHistoryBodyV1::ClassifierDecision(_)
            | PublicHistoryBodyV1::ImageReference(_)
            | PublicHistoryBodyV1::LocalCommand(_)
            | PublicHistoryBodyV1::TurnOutcomeV1(_) => {}
            // Unknown history variant: warning already recorded via `collect_wire_diagnostics`.
            PublicHistoryBodyV1::Unknown(_) => {}
        }
    }

    Ok(ParsedLog { messages, warnings })
}

/// Build a safe FTS5 MATCH expression with prefix matching per whitespace token.
fn build_fts5_query(raw: &str) -> Option<String> {
    let mut terms = Vec::new();
    for token in raw.split_whitespace() {
        let cleaned = token.trim_matches('"').trim();
        if cleaned.is_empty() {
            continue;
        }
        let escaped = cleaned.replace('"', "\"\"");
        terms.push(format!("\"{escaped}\"*"));
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" "))
    }
}

fn extract_matched_text(raw_snippet: &str, fallback: &str) -> String {
    if let Some(start) = raw_snippet.find('«') {
        let rest = &raw_snippet[start + '«'.len_utf8()..];
        if let Some(end) = rest.find('»') {
            let matched = rest[..end].trim();
            if !matched.is_empty() {
                return matched.to_string();
            }
        }
    }
    fallback.to_string()
}

/// Helper used in tests to verify row count in SQLite directly.
#[cfg(test)]
fn count_indexed_messages(conn: &Connection, session_id: &str) -> i64 {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT COUNT(*) FROM search_messages WHERE session_id = ?1",
        params![session_id],
        |row| row.get(0),
    )
    .optional()
    .unwrap()
    .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dirs(label: &str) -> (PathBuf, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "pt-search-test-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = root.join("state");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(data_dir.join("sessions-v1")).unwrap();
        (root, state_dir, data_dir)
    }

    fn envelope_present(raw_index: u64, prompt_id: &str, body: Value) -> Value {
        json!({
            "index": raw_index,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-18T10:00:00Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": raw_index,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "attribution": {
                        "provenance": "captured",
                        "secret_coverage": "current_inventory"
                    },
                    "prompt_id": prompt_id,
                    "emitted_at": "2026-12-18T10:00:00Z",
                    "body": body
                }
            }
        })
    }

    fn envelope_non_public(index: u64) -> Value {
        json!({
            "index": index,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-18T10:00:00Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "public_payload": {
                "state": "non_public"
            }
        })
    }

    fn user_record(raw_index: u64, prompt_id: &str, text: &str) -> Value {
        envelope_present(
            raw_index,
            prompt_id,
            json!({
                "type": "user_message",
                "content": { "text": text, "truncated": false }
            }),
        )
    }

    fn assistant_record(raw_index: u64, prompt_id: &str, blocks: Value) -> Value {
        envelope_present(
            raw_index,
            prompt_id,
            json!({
                "type": "assistant_message",
                "blocks": blocks
            }),
        )
    }

    fn assistant_text_record(raw_index: u64, prompt_id: &str, text: &str) -> Value {
        assistant_record(
            raw_index,
            prompt_id,
            json!([
                {
                    "type": "text",
                    "text": { "text": text, "truncated": false }
                }
            ]),
        )
    }

    fn tool_result_record(raw_index: u64, prompt_id: &str) -> Value {
        envelope_present(
            raw_index,
            prompt_id,
            json!({
                "type": "tool_result",
                "results": []
            }),
        )
    }

    fn write_session(
        data_dir: &Path,
        session_id: &str,
        title: &str,
        project_path: &str,
        format_json: Option<&str>,
        lines: &[Value],
    ) {
        let dir = data_dir.join("sessions-v1").join(session_id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("session.json"),
            serde_json::to_string(&json!({
                "version": 2,
                "session_id": session_id,
                "project_path": project_path,
                "inferred_title": title
            }))
            .unwrap(),
        )
        .unwrap();
        if let Some(fmt) = format_json {
            std::fs::write(dir.join("format.json"), fmt).unwrap();
        }
        let body = lines
            .iter()
            .map(|v| serde_json::to_string(v).unwrap())
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        std::fs::write(dir.join("log.jsonl"), body).unwrap();
    }

    #[test]
    fn fts5_indexes_real_public_history_envelopes_and_aggregates_assistant_turns() {
        let (root, state_dir, data_dir) = temp_dirs("multi");
        write_session(
            &data_dir,
            "sess-alpha",
            "Worker pool latency",
            "/tmp/alpha",
            Some(r#"{"format_version":1}"#),
            &[
                user_record(0, "019c0000-0000-7000-8000-000000000001", "Investigate the zirconium scheduler stall"),
                envelope_non_public(1),
                // First assistant chunk (with thinking + tool_use + text)
                assistant_record(
                    2,
                    "019c0000-0000-7000-8000-000000000001",
                    json!([
                        { "type": "thinking", "text": { "text": "internal thought", "truncated": false } },
                        { "type": "text", "text": { "text": "Checking worker queues for zirconium stall.", "truncated": false } },
                        { "type": "tool_use", "id": "tu-1", "name": "read", "input": { "value": {}, "truncated": false } }
                    ]),
                ),
                tool_result_record(3, "019c0000-0000-7000-8000-000000000001"),
                // Second assistant chunk sharing the same prompt_id -> aggregated into same turn 0
                assistant_text_record(
                    4,
                    "019c0000-0000-7000-8000-000000000001",
                    "The zirconium scheduler stall happens when worker queues saturate.",
                ),
                // Second turn (turn_index = 1)
                user_record(5, "019c0000-0000-7000-8000-000000000002", "Follow up on queue depth"),
                assistant_text_record(
                    6,
                    "019c0000-0000-7000-8000-000000000002",
                    "Increased max queue depth to prevent zirconium backpressure.",
                ),
            ],
        );
        write_session(
            &data_dir,
            "sess-beta",
            "Parser refactor",
            "/tmp/beta",
            Some(r#"{"format_version":1}"#),
            &[
                user_record(0, "019c0000-0000-7000-8000-000000000010", "Add unicode tokenizer support"),
                assistant_text_record(
                    1,
                    "019c0000-0000-7000-8000-000000000010",
                    "Updated tokenizer to handle zirconium glyphs cleanly.",
                ),
            ],
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("zirconium", Some(10)).expect("search succeeds");
        assert!(res.warnings.is_empty(), "unexpected warnings: {:?}", res.warnings);
        // alpha turn 0 user + alpha turn 0 aggregated assistant + alpha turn 1 assistant + beta turn 0 assistant = 4 hits
        assert_eq!(res.hits.len(), 4);
        assert!(index.db_path().starts_with(&state_dir));
        assert!(index.db_path().is_file());
        // Never writes anything inside sessions-v1
        assert!(!data_dir.join("sessions-v1").join(DB_FILENAME).exists());

        let alpha_user = res
            .hits
            .iter()
            .find(|h| h.session_id == "sess-alpha" && h.role == "user")
            .expect("alpha user hit");
        assert_eq!(alpha_user.session_key, "local:sess-alpha");
        assert_eq!(alpha_user.title, "Worker pool latency");
        assert_eq!(alpha_user.project_cwd, "/tmp/alpha");
        assert_eq!(alpha_user.turn_index, 0);
        assert_eq!(
            alpha_user.prompt_id.as_deref(),
            Some("019c0000-0000-7000-8000-000000000001")
        );
        assert!(alpha_user.snippet.to_lowercase().contains("zirconium"));
        assert_eq!(alpha_user.matched_text.to_lowercase(), "zirconium");

        // Verify turn 1 assistant has accurate turn_index = 1 and prompt_id
        let alpha_turn1 = res
            .hits
            .iter()
            .find(|h| {
                h.session_id == "sess-alpha"
                    && h.prompt_id.as_deref() == Some("019c0000-0000-7000-8000-000000000002")
            })
            .expect("alpha turn 1 hit");
        assert_eq!(alpha_turn1.turn_index, 1);
        assert_eq!(alpha_turn1.role, "assistant");

        // Verify thinking blocks are excluded from indexed text
        assert!(index
            .search("internal thought", Some(10))
            .unwrap()
            .hits
            .is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rewind_compaction_clear_and_delete_invalidation_removes_stale_hits() {
        let (root, state_dir, data_dir) = temp_dirs("invalidate");
        write_session(
            &data_dir,
            "sess-rw",
            "Rewind test",
            "/tmp/rw",
            Some(r#"{"format_version":1}"#),
            &[
                user_record(0, "p-0", "Keep alpha baseline"),
                assistant_text_record(1, "p-0", "Baseline acknowledged"),
                user_record(2, "p-1", "Temporary quartz_ephemeral_token"),
                assistant_text_record(3, "p-1", "Discussing quartz_ephemeral_token"),
            ],
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let initial = index.search("quartz_ephemeral_token", None).unwrap();
        assert_eq!(initial.hits.len(), 2);

        // 1. Rewind: rewrite log.jsonl without turn 1 and explicitly invalidate
        write_session(
            &data_dir,
            "sess-rw",
            "Rewind test",
            "/tmp/rw",
            Some(r#"{"format_version":1}"#),
            &[
                user_record(0, "p-0", "Keep alpha baseline"),
                assistant_text_record(1, "p-0", "Baseline acknowledged"),
                user_record(2, "p-2", "Post-rewind obsidian_replacement"),
            ],
        );
        index.invalidate_session("sess-rw").unwrap();

        let stale = index.search("quartz_ephemeral_token", None).unwrap();
        assert!(stale.hits.is_empty(), "rewound hit must not remain: {:?}", stale.hits);
        let fresh = index.search("obsidian_replacement", None).unwrap();
        assert_eq!(fresh.hits.len(), 1);
        assert_eq!(fresh.hits[0].turn_index, 1);

        // 2. Compaction / clear: replace log with compacted summary and invalidate
        write_session(
            &data_dir,
            "sess-rw",
            "Rewind test",
            "/tmp/rw",
            Some(r#"{"format_version":1}"#),
            &[assistant_text_record(0, "p-3", "Compacted summary emerald_state")],
        );
        index.invalidate_session("sess-rw").unwrap();
        assert!(index.search("obsidian_replacement", None).unwrap().hits.is_empty());
        assert_eq!(index.search("emerald_state", None).unwrap().hits.len(), 1);

        // 3. Delete session dir: invalidation purges all indexed rows
        std::fs::remove_dir_all(data_dir.join("sessions-v1/sess-rw")).unwrap();
        index.invalidate_session("sess-rw").unwrap();
        assert!(index.search("emerald_state", None).unwrap().hits.is_empty());
        index
            .with_conn(|conn| {
                assert_eq!(count_indexed_messages(conn, "sess-rw"), 0);
                Ok(())
            })
            .unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn format_json_validation_surfaces_warnings_and_tracks_staleness() {
        let (root, state_dir, data_dir) = temp_dirs("format-json");
        write_session(
            &data_dir,
            "sess-good",
            "Valid session",
            "/tmp/good",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-ok", "Searchable sapphire_keyword")],
        );
        write_session(
            &data_dir,
            "sess-future",
            "Future format session",
            "/tmp/future",
            Some(r#"{"format_version":99}"#),
            &[user_record(0, "p-future", "Unindexed sapphire_keyword")],
        );
        write_session(
            &data_dir,
            "sess-missing-ver",
            "Missing version session",
            "/tmp/missing",
            Some(r#"{}"#),
            &[user_record(0, "p-missing", "Unindexed sapphire_keyword")],
        );
        write_session(
            &data_dir,
            "sess-bad-json",
            "Bad JSON session",
            "/tmp/bad",
            Some(r#"{not-json"#),
            &[user_record(0, "p-bad", "Unindexed sapphire_keyword")],
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("sapphire_keyword", None).unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].session_id, "sess-good");
        assert_eq!(res.warnings.len(), 3, "expected 3 warnings, got: {:?}", res.warnings);
        assert!(res
            .warnings
            .iter()
            .any(|w| w.contains("sess-future") && w.contains("99")));
        assert!(res
            .warnings
            .iter()
            .any(|w| w.contains("sess-missing-ver") && w.contains("format_version")));
        assert!(res
            .warnings
            .iter()
            .any(|w| w.contains("sess-bad-json") && w.contains("format.json")));

        // Subsequent search still surfaces warnings while files are unchanged.
        let res2 = index.search("sapphire_keyword", None).unwrap();
        assert_eq!(res2.warnings.len(), 3);

        // Updating format.json alone (without touching log.jsonl) triggers re-validation.
        std::fs::write(
            data_dir.join("sessions-v1/sess-future/format.json"),
            r#"{"format_version":1}"#,
        )
        .unwrap();
        let res3 = index.search("sapphire_keyword", None).unwrap();
        assert_eq!(res3.hits.len(), 2);
        assert_eq!(res3.warnings.len(), 2);
        assert!(!res3.warnings.iter().any(|w| w.contains("sess-future")));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_log_jsonl_surfaces_inspectable_warnings_for_unknown_types_blocks_and_fields() {
        let mut unknown_envelope = user_record(0, "p-1", "Valid user prompt topaz_marker");
        unknown_envelope
            .as_object_mut()
            .unwrap()
            .insert("envelope_extra_v9".to_string(), json!("unexpected"));
        unknown_envelope["public_payload"]
            .as_object_mut()
            .unwrap()
            .insert("payload_extra_v9".to_string(), json!(42));

        let unknown_body = envelope_present(
            1,
            "p-1",
            json!({
                "type": "quantum_checkpoint_v99",
                "qubits": 128
            }),
        );

        let unknown_block_and_field = assistant_record(
            2,
            "p-1",
            json!([
                {
                    "type": "text",
                    "text": { "text": "Assistant answer topaz_marker", "truncated": false },
                    "block_extra_v9": true
                },
                {
                    "type": "audio_waveform_v1",
                    "duration_ms": 1200
                }
            ]),
        );

        let mut unknown_item_and_body_fields = envelope_present(
            3,
            "p-2",
            json!({
                "type": "session_lifecycle",
                "kind": "created",
                "lifecycle_extra_v9": "surprise"
            }),
        );
        unknown_item_and_body_fields["public_payload"]["item"]
            .as_object_mut()
            .unwrap()
            .insert("item_extra_v9".to_string(), json!("surprise"));

        let raw = [
            unknown_envelope,
            unknown_body,
            unknown_block_and_field,
            unknown_item_and_body_fields,
        ]
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_log_jsonl("sess-drift", &raw).expect("parses with warnings");
        assert_eq!(parsed.messages.len(), 2);
        assert!(
            parsed.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 1")
                    && w.contains("envelope_extra_v9")
            }),
            "missing outer envelope field warning: {:?}",
            parsed.warnings
        );
        assert!(
            parsed.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 1")
                    && w.contains("payload_extra_v9")
            }),
            "missing public_payload field warning: {:?}",
            parsed.warnings
        );
        assert!(
            parsed.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 2")
                    && w.contains("quantum_checkpoint_v99")
            }),
            "missing unknown body variant warning: {:?}",
            parsed.warnings
        );
        assert!(
            parsed.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 3")
                    && w.contains("audio_waveform_v1")
            }),
            "missing unknown assistant block warning: {:?}",
            parsed.warnings
        );
        assert!(
            parsed.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 3")
                    && w.contains("block_extra_v9")
            }),
            "missing unknown block field warning: {:?}",
            parsed.warnings
        );
        assert!(
            parsed.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 4")
                    && w.contains("item_extra_v9")
                    && w.contains("lifecycle_extra_v9")
            }),
            "missing unknown item/body field warning: {:?}",
            parsed.warnings
        );

        // Also verify ConversationSearchIndex::search surfaces the warnings while indexing valid text.
        let (root, state_dir, data_dir) = temp_dirs("schema-drift");
        write_session(
            &data_dir,
            "sess-drift",
            "Schema drift session",
            "/tmp/drift",
            Some(r#"{"format_version":1}"#),
            &[
                envelope_present(
                    0,
                    "p-1",
                    json!({
                        "type": "user_message",
                        "content": { "text": "Searchable topaz_marker", "truncated": false }
                    }),
                ),
                envelope_present(
                    1,
                    "p-1",
                    json!({
                        "type": "quantum_checkpoint_v99",
                        "qubits": 64
                    }),
                ),
            ],
        );
        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("topaz_marker", None).expect("search succeeds");
        assert_eq!(res.hits.len(), 1);
        assert!(
            res.warnings.iter().any(|w| {
                w.contains("sess-drift")
                    && w.contains("line 2")
                    && w.contains("quantum_checkpoint_v99")
            }),
            "expected surfaced search warning, got: {:?}",
            res.warnings
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_log_jsonl_valid_v0_10_4_records_produce_zero_warnings() {
        let mut lifecycle = envelope_present(
            0,
            "p-0",
            json!({
                "type": "session_lifecycle",
                "kind": "created"
            }),
        );
        lifecycle.as_object_mut().unwrap().insert(
            "message".to_string(),
            json!({
                "type": "session_lifecycle",
                "kind": "created",
                "session_id": "0jy9zb-gecko"
            }),
        );
        let raw = [
            lifecycle,
            envelope_non_public(1),
            user_record(2, "p-1", "Hello world"),
            assistant_record(
                3,
                "p-1",
                json!([
                    { "type": "thinking", "text": { "text": "plan", "truncated": false } },
                    { "type": "text", "text": { "text": "Done.", "truncated": false } },
                    { "type": "tool_use", "id": "tu-1", "name": "read", "input": { "value": {}, "truncated": false } }
                ]),
            ),
            tool_result_record(4, "p-1"),
        ]
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_log_jsonl("sess-clean", &raw).expect("valid v0.10.4 log parses");
        assert_eq!(parsed.messages.len(), 2);
        assert!(
            parsed.warnings.is_empty(),
            "valid v0.10.4 records must produce 0 warnings, got: {:?}",
            parsed.warnings
        );
    }
}
