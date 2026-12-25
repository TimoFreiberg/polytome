//! Local SQLite FTS5 cross-session conversation search index.
//!
//! Indexes public `log.jsonl` payloads from `<data_dir>/sessions-v1/<session_id>/log.jsonl`
//! into `<state_dir>/search-fts5.sqlite3`. Never writes inside the operator's `sessions-v1`
//! directory. Strictly validates log format versions and surfaces unknown/malformed versions
//! as inspectable warnings instead of silently skipping them.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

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
const DEFAULT_RESCAN_TTL: Duration = Duration::from_secs(5);
const SEARCH_SCHEMA_VERSION: i32 = 2;
const MAX_RETURNED_WARNINGS: usize = 50;
const SNIPPET_MATCH_START: &str = "\u{0001}";
const SNIPPET_MATCH_END: &str = "\u{0002}";

#[cfg(test)]
thread_local! {
    static READ_SESSION_META_CALLS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

struct SearchIndexState {
    conn: Option<Connection>,
    last_full_scan: Option<Instant>,
    last_warnings: Vec<String>,
}

/// Per-stream cancellation token returned by [`ConversationSearchIndex::next_search_token`].
#[derive(Clone)]
pub struct SearchCancelToken {
    counter: Arc<AtomicU64>,
    expected_gen: u64,
}

impl SearchCancelToken {
    pub fn is_stale(&self) -> bool {
        self.counter.load(Ordering::Acquire) != self.expected_gen
    }
}

/// Local SQLite FTS5 index over saved `<data_dir>/sessions-v1/*/log.jsonl` files.
pub struct ConversationSearchIndex {
    db_path: PathBuf,
    sessions_v1_dir: PathBuf,
    rescan_ttl: Duration,
    stream_gens: Mutex<HashMap<String, Arc<AtomicU64>>>,
    state: Mutex<SearchIndexState>,
}

#[derive(Debug, Clone)]
struct IndexedSessionRow {
    title: String,
    project_cwd: String,
    file_size: i64,
    mtime_ns: i64,
    format_size: i64,
    format_mtime_ns: i64,
    session_meta_size: i64,
    session_meta_mtime_ns: i64,
    record_meta_size: i64,
    record_meta_mtime_ns: i64,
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
        Self::with_rescan_ttl(state_dir, polytoken_data_dir, DEFAULT_RESCAN_TTL)
    }

    fn with_rescan_ttl(state_dir: &Path, polytoken_data_dir: &Path, rescan_ttl: Duration) -> Self {
        Self {
            db_path: state_dir.join(DB_FILENAME),
            sessions_v1_dir: polytoken_data_dir.join("sessions-v1"),
            rescan_ttl,
            stream_gens: Mutex::new(HashMap::new()),
            state: Mutex::new(SearchIndexState {
                conn: None,
                last_full_scan: None,
                last_warnings: Vec::new(),
            }),
        }
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    /// Allocate a monotonically increasing search generation token scoped to `stream_id`.
    /// Older tokens on the same stream passed to [`Self::search_with_token`] bail early once
    /// superseded, while concurrent searches on other streams (or without a stream) are unaffected.
    pub fn next_search_token(&self, stream_id: &str) -> SearchCancelToken {
        let counter = {
            let mut map = self
                .stream_gens
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if map.len() > 256 && !map.contains_key(stream_id) {
                map.retain(|_, arc| Arc::strong_count(arc) > 1);
            }
            Arc::clone(
                map.entry(stream_id.to_string())
                    .or_insert_with(|| Arc::new(AtomicU64::new(0))),
            )
        };
        let expected_gen = counter.fetch_add(1, Ordering::AcqRel) + 1;
        SearchCancelToken {
            counter,
            expected_gen,
        }
    }

    /// Bypass the directory rescan TTL on the next search.
    pub fn force_rescan(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.last_full_scan = None;
        }
    }

    fn with_state<T>(
        &self,
        f: impl FnOnce(&mut SearchIndexState) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| anyhow::anyhow!("search index mutex poisoned"))?;
        if guard.conn.is_none() {
            if let Some(parent) = self.db_path.parent() {
                std::fs::create_dir_all(parent).with_context(|| {
                    format!("create search index directory {}", parent.display())
                })?;
            }
            let conn = Connection::open(&self.db_path)
                .with_context(|| format!("open search index {}", self.db_path.display()))?;
            init_schema(&conn)?;
            guard.conn = Some(conn);
        }
        f(&mut guard)
    }

    #[cfg(test)]
    fn with_conn<T>(&self, f: impl FnOnce(&mut Connection) -> anyhow::Result<T>) -> anyhow::Result<T> {
        self.with_state(|state| {
            let conn = state.conn.as_mut().expect("connection initialized");
            f(conn)
        })
    }

    /// Synchronize the FTS5 index with disk and execute a ranked full-text search.
    pub fn search(
        &self,
        raw_query: &str,
        limit: Option<usize>,
    ) -> anyhow::Result<SearchConversationsResponse> {
        self.search_with_token(raw_query, limit, None)
    }

    /// Execute a ranked full-text search if `cancel` has not been superseded on its stream.
    pub fn search_with_token(
        &self,
        raw_query: &str,
        limit: Option<usize>,
        cancel: Option<&SearchCancelToken>,
    ) -> anyhow::Result<SearchConversationsResponse> {
        if cancel.is_some_and(SearchCancelToken::is_stale) {
            return Ok(SearchConversationsResponse {
                hits: Vec::new(),
                warnings: Vec::new(),
            });
        }
        let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let trimmed = raw_query.trim();
        self.with_state(|state| {
            if cancel.is_some_and(SearchCancelToken::is_stale) {
                return Ok(SearchConversationsResponse {
                    hits: Vec::new(),
                    warnings: Vec::new(),
                });
            }
            let conn = state.conn.as_mut().expect("connection initialized");
            let needs_scan = state
                .last_full_scan
                .is_none_or(|last| last.elapsed() >= self.rescan_ttl);
            let warnings = if needs_scan {
                let w = sync_index(conn, &self.sessions_v1_dir)?;
                state.last_warnings = w.clone();
                state.last_full_scan = Some(Instant::now());
                w
            } else {
                state.last_warnings.clone()
            };
            if cancel.is_some_and(SearchCancelToken::is_stale) {
                return Ok(SearchConversationsResponse {
                    hits: Vec::new(),
                    warnings: Vec::new(),
                });
            }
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
                "WITH top_hits AS (
                     SELECT rowid AS id, bm25(search_messages_fts) AS score
                     FROM search_messages_fts
                     WHERE search_messages_fts MATCH ?3
                     ORDER BY score, rowid DESC
                     LIMIT ?4
                 )
                 SELECT
                    m.session_id,
                    m.title,
                    m.project_cwd,
                    m.turn_index,
                    m.prompt_id,
                    m.role,
                    snippet(search_messages_fts, 0, ?1, ?2, '…', 18) AS snip
                 FROM top_hits t
                 JOIN search_messages m ON m.id = t.id
                 JOIN search_messages_fts ON search_messages_fts.rowid = t.id
                 WHERE search_messages_fts MATCH ?3
                 ORDER BY t.score, t.id DESC",
            )?;
            let rows = stmt.query_map(
                params![SNIPPET_MATCH_START, SNIPPET_MATCH_END, fts_query, limit as i64],
                |row| {
                    let session_id: String = row.get(0)?;
                    let title: String = row.get(1)?;
                    let project_cwd: String = row.get(2)?;
                    let turn_index: i64 = row.get(3)?;
                    let prompt_id: Option<String> = row.get(4)?;
                    let role: String = row.get(5)?;
                    let raw_snip: String = row.get(6)?;
                    let (snippet, highlight_ranges, matched_text) =
                        parse_fts5_snippet(&raw_snip, trimmed);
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
                        highlight_ranges,
                    })
                },
            )?;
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
        self.with_state(|state| {
            state.last_full_scan = None;
            let conn = state.conn.as_mut().expect("connection initialized");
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
             session_meta_size INTEGER NOT NULL DEFAULT -1,
             session_meta_mtime_ns INTEGER NOT NULL DEFAULT 0,
             record_meta_size INTEGER NOT NULL DEFAULT -1,
             record_meta_mtime_ns INTEGER NOT NULL DEFAULT 0,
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
         AFTER UPDATE OF content ON search_messages BEGIN
             INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
             VALUES ('delete', old.id, old.content);
             INSERT INTO search_messages_fts(rowid, content)
             VALUES (new.id, new.content);
         END;",
    )?;
    // Upgrade older local cache DBs in place if they predate format.json / metadata staleness columns.
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN format_size INTEGER NOT NULL DEFAULT -1",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN format_mtime_ns INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN session_meta_size INTEGER NOT NULL DEFAULT -1",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN session_meta_mtime_ns INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN record_meta_size INTEGER NOT NULL DEFAULT -1",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE indexed_sessions ADD COLUMN record_meta_mtime_ns INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let current_version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if current_version < SEARCH_SCHEMA_VERSION {
        conn.execute_batch(&format!(
            "DROP TRIGGER IF EXISTS search_messages_au;
             CREATE TRIGGER search_messages_au
             AFTER UPDATE OF content ON search_messages BEGIN
                 INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
                 VALUES ('delete', old.id, old.content);
                 INSERT INTO search_messages_fts(rowid, content)
                 VALUES (new.id, new.content);
             END;
             UPDATE indexed_sessions
             SET file_size = -1, mtime_ns = 0, content_hash = '', warning = NULL
             WHERE warning IS NOT NULL;
             PRAGMA user_version = {SEARCH_SCHEMA_VERSION};"
        ))?;
    }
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
        "SELECT session_id, title, project_cwd, file_size, mtime_ns, format_size, format_mtime_ns,
                session_meta_size, session_meta_mtime_ns, record_meta_size, record_meta_mtime_ns,
                content_hash, warning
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
                session_meta_size: row.get(7)?,
                session_meta_mtime_ns: row.get(8)?,
                record_meta_size: row.get(9)?,
                record_meta_mtime_ns: row.get(10)?,
                content_hash: row.get(11)?,
                warning: row.get(12)?,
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

struct WarningCollector {
    items: Vec<String>,
    total: usize,
}

impl WarningCollector {
    fn new() -> Self {
        Self {
            items: Vec::new(),
            total: 0,
        }
    }

    fn push(&mut self, warning: String) {
        self.total += 1;
        if self.items.len() < MAX_RETURNED_WARNINGS {
            self.items.push(warning);
        }
    }

    fn extend(&mut self, iter: impl IntoIterator<Item = String>) {
        for warning in iter {
            self.push(warning);
        }
    }

    fn into_vec(mut self) -> Vec<String> {
        if self.total > MAX_RETURNED_WARNINGS {
            let remaining = self.total - MAX_RETURNED_WARNINGS;
            self.items.push(format!("…and {remaining} more"));
        }
        self.items
    }
}

fn sync_index(conn: &mut Connection, sessions_v1_dir: &Path) -> anyhow::Result<Vec<String>> {
    let existing = load_indexed_sessions(conn)?;
    let mut seen = HashSet::new();
    let mut unreadable = HashSet::new();
    let mut warnings = WarningCollector::new();
    let mut complete = true;

    match std::fs::read_dir(sessions_v1_dir) {
        Ok(entries) => {
            let mut dirs: Vec<PathBuf> = Vec::new();
            for entry_res in entries {
                let entry = match entry_res {
                    Ok(entry) => entry,
                    Err(err) => {
                        complete = false;
                        warnings.push(format!(
                            "failed to read entry in {}: {err}",
                            sessions_v1_dir.display()
                        ));
                        continue;
                    }
                };
                let path = entry.path();
                match std::fs::metadata(&path) {
                    Ok(meta) if meta.is_dir() => dirs.push(path),
                    Ok(_) => {}
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => {
                        if let Some(session_id) = path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .filter(|s| !s.is_empty())
                        {
                            unreadable.insert(session_id.to_string());
                            warnings.push(format!(
                                "session {session_id}: failed to inspect session directory: {err}"
                            ));
                        } else {
                            complete = false;
                            warnings.push(format!(
                                "failed to inspect {}: {err}",
                                path.display()
                            ));
                        }
                    }
                }
            }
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
                match std::fs::metadata(&log_path) {
                    Ok(meta) if meta.is_file() => {}
                    Ok(_) => continue,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) => {
                        unreadable.insert(session_id.to_string());
                        warnings.push(format!(
                            "session {session_id}: failed to inspect log.jsonl: {err}"
                        ));
                        continue;
                    }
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
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            // Directory does not exist: treat as a complete empty scan.
        }
        Err(err) => {
            complete = false;
            warnings.push(format!(
                "failed to read sessions directory {}: {err}",
                sessions_v1_dir.display()
            ));
        }
    }

    if complete {
        for stale_id in existing.keys() {
            if !seen.contains(stale_id) && !unreadable.contains(stale_id) {
                delete_session_rows(conn, stale_id)?;
            }
        }
    }

    Ok(warnings.into_vec())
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

fn optional_file_stat(path: &Path) -> Result<(i64, i64), std::io::Error> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            let size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| i64::try_from(d.as_nanos()).unwrap_or(i64::MAX))
                .unwrap_or(0);
            Ok((size, mtime))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok((-1, 0)),
        Err(err) => Err(err),
    }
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

fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<Value>(&raw).ok()
}

fn first_nonempty_str(val: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| {
        val.get(*k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

fn read_session_meta(session_dir: &Path, session_id: &str) -> SessionMeta {
    #[cfg(test)]
    READ_SESSION_META_CALLS.with(|c| c.set(c.get() + 1));

    let record_val = read_json_file(&session_dir.join("record.json"));
    let session_val = read_json_file(&session_dir.join("session.json"));

    // Match pt-fleet/src/local.rs::build_session_summary precedence:
    // explicit `record.json` `session_title` takes precedence over `session.json` metadata.
    let title = record_val
        .as_ref()
        .and_then(|val| first_nonempty_str(val, &["session_title"]))
        .or_else(|| {
            session_val.as_ref().and_then(|val| {
                first_nonempty_str(
                    val,
                    &[
                        "inferred_title",
                        "session_title",
                        "title",
                        "last_user_message_preview",
                    ],
                )
            })
        });

    let project_cwd = record_val
        .as_ref()
        .and_then(|val| first_nonempty_str(val, &["project_path", "project_cwd", "cwd"]))
        .or_else(|| {
            session_val
                .as_ref()
                .and_then(|val| first_nonempty_str(val, &["project_path", "project_cwd", "cwd"]))
        })
        .unwrap_or_default();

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
    let (format_size, format_mtime_ns) = match optional_file_stat(&format_path) {
        Ok(stat) => stat,
        Err(err) => {
            return Ok(Some(format!(
                "session {session_id}: failed to stat format.json: {err}"
            )));
        }
    };
    let (session_meta_size, session_meta_mtime_ns) =
        optional_file_stat(&session_dir.join("session.json")).unwrap_or((-1, 0));
    let (record_meta_size, record_meta_mtime_ns) =
        optional_file_stat(&session_dir.join("record.json")).unwrap_or((-1, 0));

    if let Some(prev) = prev {
        let log_and_format_unchanged = prev.file_size == file_size
            && prev.mtime_ns == mtime_ns
            && prev.format_size == format_size
            && prev.format_mtime_ns == format_mtime_ns;
        let meta_unchanged = prev.session_meta_size == session_meta_size
            && prev.session_meta_mtime_ns == session_meta_mtime_ns
            && prev.record_meta_size == record_meta_size
            && prev.record_meta_mtime_ns == record_meta_mtime_ns;
        if log_and_format_unchanged && meta_unchanged {
            return Ok(prev.warning.clone());
        }
        if log_and_format_unchanged {
            // Only session.json/record.json changed: update title/project without re-reading log.jsonl.
            let meta = read_session_meta(session_dir, session_id);
            let tx = conn.transaction()?;
            if meta.title != prev.title || meta.project_cwd != prev.project_cwd {
                tx.execute(
                    "UPDATE search_messages
                     SET title = ?1, project_cwd = ?2
                     WHERE session_id = ?3",
                    params![meta.title, meta.project_cwd, session_id],
                )?;
            }
            tx.execute(
                "UPDATE indexed_sessions
                 SET title = ?1, project_cwd = ?2,
                     session_meta_size = ?3, session_meta_mtime_ns = ?4,
                     record_meta_size = ?5, record_meta_mtime_ns = ?6
                 WHERE session_id = ?7",
                params![
                    meta.title,
                    meta.project_cwd,
                    session_meta_size,
                    session_meta_mtime_ns,
                    record_meta_size,
                    record_meta_mtime_ns,
                    session_id,
                ],
            )?;
            tx.commit()?;
            return Ok(prev.warning.clone());
        }
    }

    let meta = read_session_meta(session_dir, session_id);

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
                 SET file_size = ?1, mtime_ns = ?2, format_size = ?3, format_mtime_ns = ?4,
                     session_meta_size = ?5, session_meta_mtime_ns = ?6,
                     record_meta_size = ?7, record_meta_mtime_ns = ?8
                 WHERE session_id = ?9",
                params![
                    file_size,
                    mtime_ns,
                    format_size,
                    format_mtime_ns,
                    session_meta_size,
                    session_meta_mtime_ns,
                    record_meta_size,
                    record_meta_mtime_ns,
                    session_id,
                ],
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
                session_meta_size,
                session_meta_mtime_ns,
                record_meta_size,
                record_meta_mtime_ns,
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
                session_meta_size,
                session_meta_mtime_ns,
                record_meta_size,
                record_meta_mtime_ns,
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
                    let clean_content = sanitize_indexed_content(&msg.content);
                    insert.execute(params![
                        session_id,
                        meta.title,
                        meta.project_cwd,
                        i64::try_from(msg.turn_index).unwrap_or(0),
                        msg.prompt_id.as_deref(),
                        msg.role,
                        clean_content,
                    ])?;
                }
            }
            tx.execute(
                "INSERT OR REPLACE INTO indexed_sessions
                    (session_id, title, project_cwd, file_size, mtime_ns, format_size, format_mtime_ns,
                     session_meta_size, session_meta_mtime_ns, record_meta_size, record_meta_mtime_ns,
                     content_hash, warning)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    session_id,
                    meta.title,
                    meta.project_cwd,
                    file_size,
                    mtime_ns,
                    format_size,
                    format_mtime_ns,
                    session_meta_size,
                    session_meta_mtime_ns,
                    record_meta_size,
                    record_meta_mtime_ns,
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
                session_meta_size,
                session_meta_mtime_ns,
                record_meta_size,
                record_meta_mtime_ns,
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
    session_meta_size: i64,
    session_meta_mtime_ns: i64,
    record_meta_size: i64,
    record_meta_mtime_ns: i64,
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
            (session_id, title, project_cwd, file_size, mtime_ns, format_size, format_mtime_ns,
             session_meta_size, session_meta_mtime_ns, record_meta_size, record_meta_mtime_ns,
             content_hash, warning)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            session_id,
            meta.title,
            meta.project_cwd,
            file_size,
            mtime_ns,
            format_size,
            format_mtime_ns,
            session_meta_size,
            session_meta_mtime_ns,
            record_meta_size,
            record_meta_mtime_ns,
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

/// Decode public log records for both search and stopped-session Overview.
pub(crate) fn visit_log_jsonl(
    session_id: &str,
    raw: &str,
    mut visit: impl FnMut(PublicHistoryItemV1),
) -> Result<Vec<String>, String> {
    let mut warnings: Vec<String> = Vec::new();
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
        let mut outer_committed_at: Option<String> = None;
        let item_val = if let Some(payload) = obj.get("public_payload") {
            outer_committed_at = obj
                .get("committed_at")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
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
                    for key in collect_unknown_object_keys(payload_obj, &["state", "reason"]) {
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

        let mut item: PublicHistoryItemV1 = serde_json::from_value(item_val).map_err(|err| {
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

        if item.emitted_at.is_none() {
            item.emitted_at = outer_committed_at;
        }
        visit(item);
    }
    Ok(warnings)
}

/// Parse Polytoken v0.10.4 `sessions-v1/<session_id>/log.jsonl` records (`PublicHistoryItemV1`
/// envelopes) into searchable user & assistant messages with transcript-accurate `turn_index`
/// and `prompt_id`. Validates the strict `v0.10.4` schema and surfaces unknown variants or
/// unexpected extra fields as inspectable warnings (with `session_id`, 1-based line number, and
/// field/variant details). Returns `Err(warning)` on malformed JSON or broken envelope shapes.
fn parse_log_jsonl(session_id: &str, raw: &str) -> Result<ParsedLog, String> {
    let mut messages: Vec<ParsedMessage> = Vec::new();
    let mut turn_order: Vec<String> = Vec::new();
    let mut turn_index_by_id: HashMap<String, u64> = HashMap::new();

    let warnings = visit_log_jsonl(session_id, raw, |item| {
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
    })?;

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

fn sanitize_indexed_content(raw: &str) -> String {
    if raw.contains('\u{0001}') || raw.contains('\u{0002}') {
        raw.chars()
            .filter(|&c| c != '\u{0001}' && c != '\u{0002}')
            .collect()
    } else {
        raw.to_string()
    }
}

/// Strip FTS5 control-char match markers (`\u{0001}`/`\u{0002}`) from a snippet into:
/// - plain `snippet` with literal user characters (including `«`/`»`) untouched,
/// - `highlight_ranges` as `[start, end]` UTF-16 code-unit offsets (matching JS `String.prototype.slice`),
/// - `matched_text` (the first highlighted span, falling back to the query).
fn parse_fts5_snippet(raw_snippet: &str, fallback: &str) -> (String, Vec<[usize; 2]>, String) {
    let mut plain = String::with_capacity(raw_snippet.len());
    let mut ranges = Vec::new();
    let mut first_match: Option<String> = None;
    let mut utf16_offset: usize = 0;
    let mut match_start: Option<(usize, usize)> = None;

    for ch in raw_snippet.chars() {
        match ch {
            '\u{0001}' => {
                if match_start.is_none() {
                    match_start = Some((utf16_offset, plain.len()));
                }
            }
            '\u{0002}' => {
                if let Some((start_utf16, start_byte)) = match_start.take() {
                    if utf16_offset > start_utf16 {
                        ranges.push([start_utf16, utf16_offset]);
                        if first_match.is_none() {
                            let matched = plain[start_byte..].trim();
                            if !matched.is_empty() {
                                first_match = Some(matched.to_string());
                            }
                        }
                    }
                }
            }
            _ => {
                plain.push(ch);
                utf16_offset += ch.len_utf16();
            }
        }
    }

    let matched_text = first_match.unwrap_or_else(|| fallback.to_string());
    (plain, ranges, matched_text)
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
    fn stopped_overview_rebuilds_mentions_from_public_history() {
        let (root, _, data) = temp_dirs("stopped-overview");
        write_session(&data, "demo", "Demo", "/repo", None, &[
            user_record(0, "p", "[private](private.md)"),
            assistant_text_record(1, "p", "notes.md [link](linked.md)"),
            assistant_text_record(2, "p", "See `report.md`"),
            envelope_non_public(3),
        ]);
        let dir = data.join("sessions-v1/demo");
        std::fs::create_dir(dir.join("scratch")).unwrap();
        for name in ["private.md", "notes.md", "linked.md", "report.md"] {
            std::fs::write(dir.join("scratch").join(name), "").unwrap();
        }
        let artifacts = crate::core::stopped_artifacts(&dir, "demo", "/repo");
        let promoted: Vec<_> = artifacts.iter().filter(|a| a.mentioned)
            .map(|a| a.artifact_key.as_str()).collect();
        assert_eq!(promoted, ["linked.md", "report.md"]);
        std::fs::remove_dir_all(root).unwrap();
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

        // Updating format.json alone (without touching log.jsonl) triggers re-validation
        // once the rescan TTL is bypassed.
        std::fs::write(
            data_dir.join("sessions-v1/sess-future/format.json"),
            r#"{"format_version":1}"#,
        )
        .unwrap();
        index.force_rescan();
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

    #[test]
    fn session_meta_changes_update_title_while_unchanged_skips_read_session_meta() {
        let (root, state_dir, data_dir) = temp_dirs("skip-meta");
        write_session(
            &data_dir,
            "sess-meta",
            "Original Title",
            "/tmp/meta",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", "Inspect cobalt_fastpath_marker")],
        );

        READ_SESSION_META_CALLS.with(|c| c.set(0));
        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res1 = index.search("cobalt_fastpath_marker", None).unwrap();
        assert_eq!(res1.hits.len(), 1);
        assert_eq!(res1.hits[0].title, "Original Title");
        assert_eq!(res1.hits[0].snippet, "Inspect cobalt_fastpath_marker");
        assert_eq!(res1.hits[0].highlight_ranges, vec![[8, 30]]);
        assert_eq!(
            READ_SESSION_META_CALLS.with(|c| c.get()),
            1,
            "initial index must read session metadata once"
        );

        // Force a rescan with unchanged session.json / record.json / log.jsonl / format.json:
        // the fast-path MUST skip read_session_meta completely.
        index.force_rescan();
        let res_unchanged = index.search("cobalt_fastpath_marker", None).unwrap();
        assert_eq!(res_unchanged.hits.len(), 1);
        assert_eq!(res_unchanged.hits[0].title, "Original Title");
        assert_eq!(
            READ_SESSION_META_CALLS.with(|c| c.get()),
            1,
            "unchanged session.json must skip read_session_meta"
        );

        // Mutate session.json alone (without touching log.jsonl or format.json) and force rescan:
        // stat(session.json) detects the metadata change and updates the indexed title!
        std::fs::write(
            data_dir.join("sessions-v1/sess-meta/session.json"),
            serde_json::to_string(&json!({
                "inferred_title": "Mutated Title After Rename",
                "project_path": "/tmp/meta-renamed"
            }))
            .unwrap(),
        )
        .unwrap();
        index.force_rescan();
        let res2 = index.search("cobalt_fastpath_marker", None).unwrap();
        assert_eq!(res2.hits.len(), 1);
        assert_eq!(res2.hits[0].title, "Mutated Title After Rename");
        assert_eq!(res2.hits[0].project_cwd, "/tmp/meta-renamed");
        assert_eq!(
            READ_SESSION_META_CALLS.with(|c| c.get()),
            2,
            "mutated session.json must re-read metadata once"
        );

        // Subsequent forced rescan with unchanged session.json skips read_session_meta again.
        index.force_rescan();
        let res3 = index.search("cobalt_fastpath_marker", None).unwrap();
        assert_eq!(res3.hits.len(), 1);
        assert_eq!(res3.hits[0].title, "Mutated Title After Rename");
        assert_eq!(READ_SESSION_META_CALLS.with(|c| c.get()), 2);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn highlight_ranges_preserve_literal_guillemets_and_use_utf16_offsets() {
        let (root, state_dir, data_dir) = temp_dirs("guillemets");
        let text = "🚀 Keep «literal», unmatched «, nested ««x»», and beryllium_match intact";
        write_session(
            &data_dir,
            "sess-guillemet",
            "Guillemet test",
            "/tmp/guillemet",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", text)],
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("beryllium_match", None).unwrap();
        assert_eq!(res.hits.len(), 1);
        let hit = &res.hits[0];

        // Plain snippet preserves all literal guillemets verbatim with zero control markers.
        assert_eq!(hit.snippet, text);
        assert!(!hit.snippet.contains('\u{0001}'));
        assert!(!hit.snippet.contains('\u{0002}'));
        assert_eq!(hit.matched_text, "beryllium_match");
        assert_eq!(hit.highlight_ranges.len(), 1);

        // Verify the UTF-16 code-unit range slices out ONLY "beryllium_match" (accounting for 2-unit emoji 🚀).
        let utf16: Vec<u16> = hit.snippet.encode_utf16().collect();
        let [start, end] = hit.highlight_ranges[0];
        let sliced = String::from_utf16(&utf16[start..end]).expect("valid utf-16 slice");
        assert_eq!(sliced, "beryllium_match");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rescan_ttl_skips_redundant_dir_scans_until_invalidated_or_forced() {
        let (root, state_dir, data_dir) = temp_dirs("rescan-ttl");
        write_session(
            &data_dir,
            "sess-one",
            "First",
            "/tmp/one",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", "Initial amber_ttl_token")],
        );

        let index =
            ConversationSearchIndex::with_rescan_ttl(&state_dir, &data_dir, Duration::from_secs(60));
        let first = index.search("amber_ttl_token", None).unwrap();
        assert_eq!(first.hits.len(), 1);

        // Add a second session on disk within the TTL window.
        write_session(
            &data_dir,
            "sess-two",
            "Second",
            "/tmp/two",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-2", "Second amber_ttl_token")],
        );
        // Within TTL, no full dir scan runs so the new session is not yet seen.
        let cached = index.search("amber_ttl_token", None).unwrap();
        assert_eq!(cached.hits.len(), 1);

        // force_rescan() bypasses TTL immediately.
        index.force_rescan();
        let rescanned = index.search("amber_ttl_token", None).unwrap();
        assert_eq!(rescanned.hits.len(), 2);

        // Add a third session and verify invalidate_session() also bypasses TTL.
        write_session(
            &data_dir,
            "sess-three",
            "Third",
            "/tmp/three",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-3", "Third amber_ttl_token")],
        );
        assert_eq!(index.search("amber_ttl_token", None).unwrap().hits.len(), 2);
        index.invalidate_session("sess-one").unwrap();
        assert_eq!(index.search("amber_ttl_token", None).unwrap().hits.len(), 3);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn record_json_session_title_takes_precedence_over_session_json_inferred_title() {
        let (root, state_dir, data_dir) = temp_dirs("record-title-precedence");
        write_session(
            &data_dir,
            "sess-prec",
            "Inferred",
            "/tmp/inferred-proj",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", "Check garnet_precedence_token")],
        );
        let session_dir = data_dir.join("sessions-v1/sess-prec");
        std::fs::write(
            session_dir.join("record.json"),
            serde_json::to_string(&json!({
                "session_title": "Renamed",
                "project_path": "/tmp/record-proj"
            }))
            .unwrap(),
        )
        .unwrap();

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let initial = index.search("garnet_precedence_token", None).unwrap();
        assert_eq!(initial.hits.len(), 1);
        assert_eq!(initial.hits[0].title, "Renamed");
        assert_eq!(initial.hits[0].project_cwd, "/tmp/record-proj");

        // Record-only rename update with session.json untouched + force_rescan.
        std::fs::write(
            session_dir.join("record.json"),
            serde_json::to_string(&json!({
                "session_title": "Renamed Via Record",
                "project_path": "/tmp/record-proj"
            }))
            .unwrap(),
        )
        .unwrap();
        index.force_rescan();
        let after_rescan = index.search("garnet_precedence_token", None).unwrap();
        assert_eq!(after_rescan.hits.len(), 1);
        assert_eq!(after_rescan.hits[0].title, "Renamed Via Record");

        // Record-only rename update + invalidate_session.
        std::fs::write(
            session_dir.join("record.json"),
            serde_json::to_string(&json!({
                "session_title": "Renamed",
                "project_path": "/tmp/record-proj"
            }))
            .unwrap(),
        )
        .unwrap();
        index.invalidate_session("sess-prec").unwrap();
        let after_invalidate = index.search("garnet_precedence_token", None).unwrap();
        assert_eq!(after_invalidate.hits.len(), 1);
        assert_eq!(after_invalidate.hits[0].title, "Renamed");

        // Empty session_title in record.json falls back to session.json's inferred_title.
        std::fs::write(
            session_dir.join("record.json"),
            serde_json::to_string(&json!({
                "session_title": "",
                "project_path": "/tmp/record-proj"
            }))
            .unwrap(),
        )
        .unwrap();
        index.force_rescan();
        let fallback = index.search("garnet_precedence_token", None).unwrap();
        assert_eq!(fallback.hits.len(), 1);
        assert_eq!(fallback.hits[0].title, "Inferred");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_search_token_cancels_before_acquiring_lock_or_querying() {
        let (root, state_dir, data_dir) = temp_dirs("stale-gen");
        write_session(
            &data_dir,
            "sess-gen",
            "Gen test",
            "/tmp/gen",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", "Check crimson_cancel_token")],
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let stale_token = index.next_search_token("client-a");
        let latest_token = index.next_search_token("client-a");

        // Stale token bails before opening SQLite DB or scanning disk.
        let stale = index
            .search_with_token("crimson_cancel_token", None, Some(&stale_token))
            .unwrap();
        assert!(stale.hits.is_empty());
        assert!(stale.warnings.is_empty());
        assert!(
            !index.db_path().exists(),
            "stale search token must bail before initializing SQLite"
        );

        // Latest token runs normally and returns the hit.
        let fresh = index
            .search_with_token("crimson_cancel_token", None, Some(&latest_token))
            .unwrap();
        assert_eq!(fresh.hits.len(), 1);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_two_client_search_streams_do_not_cancel_each_other() {
        let (root, state_dir, data_dir) = temp_dirs("two-client-streams");
        write_session(
            &data_dir,
            "sess-multi",
            "Multi-client test",
            "/tmp/multi",
            Some(r#"{"format_version":1}"#),
            &[user_record(
                0,
                "p-1",
                "Check sapphire_client_a and emerald_client_b",
            )],
        );

        let index = Arc::new(ConversationSearchIndex::new(&state_dir, &data_dir));

        // Client A starts a search, then Client B starts a concurrent search on a different stream.
        let client_a_first = index.next_search_token("client-a");
        let client_b_first = index.next_search_token("client-b");

        assert!(
            !client_a_first.is_stale(),
            "client-b starting a search must NOT cancel client-a"
        );
        assert!(!client_b_first.is_stale());

        let idx_a = Arc::clone(&index);
        let tok_a = client_a_first.clone();
        let handle_a = std::thread::spawn(move || {
            idx_a
                .search_with_token("sapphire_client_a", None, Some(&tok_a))
                .unwrap()
        });

        let idx_b = Arc::clone(&index);
        let tok_b = client_b_first.clone();
        let handle_b = std::thread::spawn(move || {
            idx_b
                .search_with_token("emerald_client_b", None, Some(&tok_b))
                .unwrap()
        });

        let res_a = handle_a.join().unwrap();
        let res_b = handle_b.join().unwrap();
        assert_eq!(res_a.hits.len(), 1, "client-a search must succeed");
        assert_eq!(res_b.hits.len(), 1, "client-b search must succeed");

        // A newer search on client-a supersedes client-a's earlier token, without affecting client-b.
        let client_a_second = index.next_search_token("client-a");
        assert!(client_a_first.is_stale());
        assert!(!client_a_second.is_stale());
        assert!(!client_b_first.is_stale());

        let cancelled_a = index
            .search_with_token("sapphire_client_a", None, Some(&client_a_first))
            .unwrap();
        assert!(cancelled_a.hits.is_empty());

        let fresh_a = index
            .search_with_token("sapphire_client_a", None, Some(&client_a_second))
            .unwrap();
        assert_eq!(fresh_a.hits.len(), 1);

        // Requests without a stream token never cancel other callers and always execute.
        let unstreamed = index.search_with_token("sapphire_client_a", None, None).unwrap();
        assert_eq!(unstreamed.hits.len(), 1);
        assert!(!client_a_second.is_stale());
        assert!(!client_b_first.is_stale());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_session_meta_ignores_record_json_title_field() {
        let (root, _state_dir, data_dir) = temp_dirs("record-title-ignored");
        let session_dir = data_dir.join("sessions-v1").join("sess-ignore-title");
        std::fs::create_dir_all(&session_dir).unwrap();
        std::fs::write(
            session_dir.join("record.json"),
            serde_json::to_string(&json!({
                "session_title": "",
                "title": "Ignored by fleet"
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            session_dir.join("session.json"),
            serde_json::to_string(&json!({
                "inferred_title": "Inferred"
            }))
            .unwrap(),
        )
        .unwrap();

        let meta = read_session_meta(&session_dir, "sess-ignore-title");
        assert_eq!(meta.title, "Inferred");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn failed_or_unreadable_directory_scan_preserves_existing_search_rows() {
        let (root, state_dir, data_dir) = temp_dirs("unreadable-scan-preserves");
        write_session(
            &data_dir,
            "sess-keep",
            "Keep Me",
            "/tmp/keep",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", "Preserve obsidian_keep_token")],
        );
        write_session(
            &data_dir,
            "sess-delete",
            "Delete Me",
            "/tmp/delete",
            Some(r#"{"format_version":1}"#),
            &[user_record(0, "p-1", "Deleteable obsidian_delete_token")],
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        assert_eq!(index.search("obsidian_keep_token", None).unwrap().hits.len(), 1);
        assert_eq!(index.search("obsidian_delete_token", None).unwrap().hits.len(), 1);

        // 1. Replace sessions-v1 with a regular file so read_dir fails with a non-NotFound I/O error
        // (works deterministically across all platforms and even under root).
        let sessions_dir = data_dir.join("sessions-v1");
        let backup_dir = data_dir.join("sessions-v1.bak");
        std::fs::rename(&sessions_dir, &backup_dir).unwrap();
        std::fs::write(&sessions_dir, "not a directory").unwrap();

        index.force_rescan();
        let during_err = index.search("obsidian_keep_token", None).unwrap();
        assert_eq!(
            during_err.hits.len(),
            1,
            "failed read_dir must preserve existing indexed rows"
        );
        assert!(
            during_err
                .warnings
                .iter()
                .any(|w| w.contains("failed to read sessions directory")),
            "expected directory read warning, got: {:?}",
            during_err.warnings
        );

        // Restore directory.
        std::fs::remove_file(&sessions_dir).unwrap();
        std::fs::rename(&backup_dir, &sessions_dir).unwrap();

        // 2. On Unix (when non-root), verify an unreadable individual session directory preserves
        // that session's rows while still pruning genuinely deleted sessions.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let keep_dir = sessions_dir.join("sess-keep");
            let delete_dir = sessions_dir.join("sess-delete");
            let orig_perms = std::fs::metadata(&keep_dir).unwrap().permissions();
            std::fs::set_permissions(&keep_dir, std::fs::Permissions::from_mode(0o000)).unwrap();

            let blocked = std::fs::metadata(keep_dir.join("log.jsonl")).is_err();
            if blocked {
                std::fs::remove_dir_all(&delete_dir).unwrap();
                index.force_rescan();
                let keep_res = index.search("obsidian_keep_token", None).unwrap();
                assert_eq!(
                    keep_res.hits.len(),
                    1,
                    "unreadable session directory must preserve its indexed rows"
                );
                assert!(
                    keep_res
                        .warnings
                        .iter()
                        .any(|w| w.contains("sess-keep") && w.contains("log.jsonl")),
                    "expected unreadable session warning, got: {:?}",
                    keep_res.warnings
                );
                let deleted_res = index.search("obsidian_delete_token", None).unwrap();
                assert!(
                    deleted_res.hits.is_empty(),
                    "genuinely deleted session should still be pruned on complete scan"
                );
            }

            std::fs::set_permissions(&keep_dir, orig_perms).unwrap();
        }

        // 3. Removing sessions-v1 completely (ErrorKind::NotFound) is a complete empty scan
        // and prunes all rows.
        std::fs::remove_dir_all(&sessions_dir).unwrap();
        index.force_rescan();
        let after_not_found = index.search("obsidian_keep_token", None).unwrap();
        assert!(
            after_not_found.hits.is_empty(),
            "NotFound sessions directory should prune stale rows"
        );
        assert!(after_not_found.warnings.is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn non_public_payload_with_reason_produces_zero_warnings() {
        let non_public_with_reason = json!({
            "index": 0,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-18T10:00:00Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "public_payload": {
                "state": "non_public",
                "reason": "redacted_secret"
            }
        });
        let raw = [
            non_public_with_reason.clone(),
            user_record(1, "p-1", "Check peridot_reason_token"),
        ]
        .iter()
        .map(|v| serde_json::to_string(v).unwrap())
        .collect::<Vec<_>>()
        .join("\n");

        let parsed = parse_log_jsonl("sess-reason", &raw).expect("parses cleanly");
        assert_eq!(parsed.messages.len(), 1);
        assert!(
            parsed.warnings.is_empty(),
            "non_public with reason must produce 0 warnings, got: {:?}",
            parsed.warnings
        );

        // Unknown extra field on non_public must still surface an inspectable warning.
        let mut with_unknown = non_public_with_reason.clone();
        with_unknown["public_payload"]
            .as_object_mut()
            .unwrap()
            .insert("unexpected_non_public_v99".to_string(), json!(true));
        let raw_unknown = serde_json::to_string(&with_unknown).unwrap();
        let parsed_unknown = parse_log_jsonl("sess-reason-unknown", &raw_unknown).unwrap();
        assert_eq!(parsed_unknown.warnings.len(), 1);
        assert!(parsed_unknown.warnings[0].contains("unexpected_non_public_v99"));

        // End-to-end search index check.
        let (root, state_dir, data_dir) = temp_dirs("non-public-reason");
        write_session(
            &data_dir,
            "sess-reason",
            "Reason test",
            "/tmp/reason",
            Some(r#"{"format_version":1}"#),
            &[
                non_public_with_reason,
                user_record(1, "p-1", "Check peridot_reason_token"),
            ],
        );
        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("peridot_reason_token", None).unwrap();
        assert_eq!(res.hits.len(), 1);
        assert!(res.warnings.is_empty(), "unexpected warnings: {:?}", res.warnings);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn schema_version_upgrade_clears_stale_warnings_and_updates_trigger() {
        let (root, state_dir, data_dir) = temp_dirs("schema-upgrade");
        let non_public_with_reason = json!({
            "index": 0,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-18T10:00:00Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "public_payload": {
                "state": "non_public",
                "reason": "local_only"
            }
        });
        write_session(
            &data_dir,
            "sess-legacy",
            "Legacy session",
            "/tmp/legacy",
            Some(r#"{"format_version":1}"#),
            &[
                non_public_with_reason,
                user_record(1, "p-1", "Verify tourmaline_upgrade_token"),
            ],
        );

        // First index normally, then simulate a pre-v2 DB with user_version=0,
        // the legacy AFTER UPDATE trigger, and stale cached "reason" warnings.
        let index1 = ConversationSearchIndex::new(&state_dir, &data_dir);
        assert_eq!(
            index1.search("tourmaline_upgrade_token", None).unwrap().hits.len(),
            1
        );
        index1
            .with_conn(|conn| {
                conn.execute_batch(
                    "DROP TRIGGER IF EXISTS search_messages_au;
                     CREATE TRIGGER search_messages_au
                     AFTER UPDATE ON search_messages BEGIN
                         INSERT INTO search_messages_fts(search_messages_fts, rowid, content)
                         VALUES ('delete', old.id, old.content);
                         INSERT INTO search_messages_fts(rowid, content)
                         VALUES (new.id, new.content);
                     END;
                     UPDATE indexed_sessions
                     SET warning = 'session sess-legacy: log.jsonl line 1: unknown public_payload field \"reason\"'
                     WHERE session_id = 'sess-legacy';
                     PRAGMA user_version = 0;",
                )?;
                Ok(())
            })
            .unwrap();
        drop(index1);

        // Opening a fresh index must upgrade user_version, recreate the column-scoped trigger,
        // and re-parse sessions with stale warnings so they clear automatically.
        let index2 = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index2.search("tourmaline_upgrade_token", None).unwrap();
        assert_eq!(res.hits.len(), 1);
        assert!(
            res.warnings.is_empty(),
            "stale cached warnings must be cleared on schema upgrade, got: {:?}",
            res.warnings
        );
        index2
            .with_conn(|conn| {
                let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
                assert_eq!(version, SEARCH_SCHEMA_VERSION);
                let trigger_sql: String = conn.query_row(
                    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'search_messages_au'",
                    [],
                    |r| r.get(0),
                )?;
                assert!(
                    trigger_sql.contains("AFTER UPDATE OF content ON search_messages"),
                    "expected column-scoped trigger, got: {trigger_sql}"
                );
                Ok(())
            })
            .unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_index_bounds_warning_payload_to_max_returned_warnings() {
        let (root, state_dir, data_dir) = temp_dirs("bounded-warnings");
        let mut lines = Vec::new();
        for i in 0..75u64 {
            lines.push(envelope_present(
                i,
                "p-warn",
                json!({
                    "type": format!("future_variant_{i}"),
                    "payload": i
                }),
            ));
        }
        lines.push(user_record(75, "p-ok", "Searchable opal_bounded_token"));
        write_session(
            &data_dir,
            "sess-many-warns",
            "Many warnings",
            "/tmp/warns",
            Some(r#"{"format_version":1}"#),
            &lines,
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("opal_bounded_token", None).unwrap();
        assert_eq!(res.hits.len(), 1);
        assert_eq!(
            res.warnings.len(),
            MAX_RETURNED_WARNINGS + 1,
            "expected {} warnings + overflow summary, got {}",
            MAX_RETURNED_WARNINGS,
            res.warnings.len()
        );
        assert_eq!(
            res.warnings.last().map(String::as_str),
            Some("…and 25 more")
        );

        // Warm cached search returns the same bounded warnings.
        let warm = index.search("opal_bounded_token", None).unwrap();
        assert_eq!(warm.warnings, res.warnings);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn metadata_update_does_not_rewrite_fts_and_top_n_snippets_work() {
        let (root, state_dir, data_dir) = temp_dirs("fts-trigger-and-snippets");
        let lines: Vec<Value> = (0..12u64)
            .map(|i| {
                user_record(
                    i,
                    &format!("p-{i}"),
                    &format!(
                        "Turn {i} discusses amethyst_snippet_target {}",
                        "amethyst_snippet_target ".repeat((i % 3) as usize)
                    ),
                )
            })
            .collect();
        write_session(
            &data_dir,
            "sess-fts",
            "Initial Title",
            "/tmp/fts",
            Some(r#"{"format_version":1}"#),
            &lines,
        );

        let index = ConversationSearchIndex::new(&state_dir, &data_dir);
        let res = index.search("amethyst_snippet_target", Some(5)).unwrap();
        assert_eq!(res.hits.len(), 5, "limit must cap results to top 5");
        for hit in &res.hits {
            assert!(
                hit.snippet.contains("amethyst_snippet_target"),
                "snippet missing target: {:?}",
                hit.snippet
            );
            assert!(
                !hit.highlight_ranges.is_empty(),
                "expected highlight_ranges for hit: {:?}",
                hit
            );
        }

        // Verify that updating title/project_cwd on search_messages does NOT fire
        // search_messages_au (which would perform 2 extra FTS5 writes per row).
        index
            .with_conn(|conn| {
                let before = conn.total_changes();
                let updated = conn.execute(
                    "UPDATE search_messages SET title = ?1, project_cwd = ?2 WHERE session_id = ?3",
                    params!["Renamed Title", "/tmp/fts-renamed", "sess-fts"],
                )?;
                let delta = conn.total_changes() - before;
                assert_eq!(updated, 12);
                assert_eq!(
                    delta, 12,
                    "title/cwd update must not fire FTS5 delete+insert trigger (expected 12 changes, got {delta})"
                );

                // Verify FTS5 integrity check passes after metadata-only update.
                conn.execute(
                    "INSERT INTO search_messages_fts(search_messages_fts) VALUES('integrity-check')",
                    [],
                )?;
                Ok(())
            })
            .unwrap();

        // Verify search results now reflect the updated title and valid snippets.
        let after = index.search("amethyst_snippet_target", Some(5)).unwrap();
        assert_eq!(after.hits.len(), 5);
        assert!(after.hits.iter().all(|h| h.title == "Renamed Title"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn visit_log_jsonl_populates_missing_emitted_at_from_outer_committed_at() {
        let missing_emitted = json!({
            "index": 1,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T12:00:05Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 1,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "attribution": {
                        "provenance": "captured",
                        "secret_coverage": "current_inventory"
                    },
                    "prompt_id": "p1",
                    "emitted_at": null,
                    "body": {
                        "type": "assistant_message",
                        "blocks": [{ "type": "text", "text": { "text": "done", "truncated": false } }]
                    }
                }
            }
        });
        let explicit_emitted = json!({
            "index": 2,
            "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
            "committed_at": "2026-12-20T12:00:10Z",
            "attribution": {
                "provenance": "captured",
                "secret_coverage": "current_inventory"
            },
            "public_payload": {
                "state": "present",
                "item": {
                    "raw_index": 2,
                    "lineage": "AAAAAAAAAAAAAAAAAAAAAA",
                    "attribution": {
                        "provenance": "captured",
                        "secret_coverage": "current_inventory"
                    },
                    "prompt_id": "p2",
                    "emitted_at": "2026-12-20T12:00:09Z",
                    "body": {
                        "type": "assistant_message",
                        "blocks": [{ "type": "text", "text": { "text": "done 2", "truncated": false } }]
                    }
                }
            }
        });
        let raw = format!(
            "{}\n{}\n",
            serde_json::to_string(&missing_emitted).unwrap(),
            serde_json::to_string(&explicit_emitted).unwrap()
        );
        let mut emitted = Vec::new();
        let warnings = visit_log_jsonl("sess-0106", &raw, |item| {
            emitted.push((item.raw_index, item.emitted_at));
        })
        .expect("visit_log_jsonl");
        assert!(warnings.is_empty(), "unexpected warnings: {warnings:?}");
        assert_eq!(
            emitted,
            vec![
                (1, Some("2026-12-20T12:00:05Z".to_string())),
                (2, Some("2026-12-20T12:00:09Z".to_string())),
            ]
        );
    }
}
