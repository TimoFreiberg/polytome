//! HTTP + SSE client for the Polytoken 0.10.3 daemon API.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use pt_bridge::{
    Base64ImageInput, CompactContextResponse, EffectiveToolsBridgeResponse, FeedbackArtifactEntry,
    FeedbackArtifactListResponse, JobDetailResponse, JobOutputStream, JobOutputResponse,
    JobResultResponse, JobSummary, LocalShellResponse, LspStatusBridgeResponse, McpControlAction,
    McpControlResponse, ReadAttachmentResponse, ReadLocalImageResponse, ReadVfsResponse,
    ReloadDaemonResponse, SearchSessionFilesResponse, SessionSearchEntry,
    SessionSearchEntryKind, SetAutodrainResponse, SubagentHistoryResponse,
    SubmitFeedbackReportResponse, ToggleStarResponse, VfsDirectoryEntry, VfsNodeKind,
};
use pt_wire::{
    ClientOperationContextV1, DaemonCatalogV1, GoalStatusResponse, HealthResponse,
    InterrogativeResponse, PluginStatusEntry, PluginsStatusResponse, PromptAccepted,
    PromptImagePart, PublicHistoryItemV1, PublicHistoryPageV1, SessionStateSnapshot,
    SessionSyncSnapshotV1, SyncSummaryV1, TuiAttachmentSnapshotResponse, VersionResponse,
    WireStrict,
};
use reqwest::{Method, Response, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::error::ClientError;
use crate::reload::parse_reload_response;
use crate::sse::{DaemonEventStream, SyncEventStream};
use crate::token::ZeroizingToken;

/// A strict-decoded response together with any unknown-wire diagnostics collected while
/// decoding it.
#[derive(Debug, Clone, PartialEq)]
pub struct Fetched<T> {
    pub value: T,
    pub diagnostics: Vec<pt_wire::UnknownWireDiagnostic>,
}

/// Raw non-JSON response body for plugin HTTP proxy requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginHttpResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

/// Maximum number of times public history pagination restarts from `checkpoint=fresh`
/// after encountering HTTP 410 `checkpoint_expired`.
pub const MAX_HISTORY_CHECKPOINT_EXPIRED_RETRIES: usize = 3;

/// Public history pages fetched via `checkpoint=fresh` and server-signed `next_page` tokens.
#[derive(Debug, Clone)]
pub struct HistoryTail {
    /// Fetched pages in chronological forward order.
    pub pages: Vec<Fetched<PublicHistoryPageV1>>,
    /// `total_items` reported by the last fetched page, if any.
    pub total_items: Option<u64>,
    /// Continuation token remaining when `max_pages` was reached before the end of history.
    pub next_page: Option<String>,
    /// True when `fetch_history_from` encountered HTTP 410 `checkpoint_expired` and restarted
    /// pagination from `checkpoint=fresh`. Callers accumulating pages across batches must
    /// discard prior checkpoint-scoped pages and progress when this is true.
    pub restarted_from_fresh: bool,
}

impl HistoryTail {
    /// Iterate over all items across all fetched pages in chronological order.
    pub fn items(&self) -> impl Iterator<Item = &PublicHistoryItemV1> {
        self.pages.iter().flat_map(|page| page.value.items.iter())
    }

    /// Number of items across all fetched pages.
    pub fn item_count(&self) -> usize {
        self.pages.iter().map(|page| page.value.items.len()).sum()
    }

    /// True when the entire history snapshot through the current end was fetched.
    pub fn is_complete(&self) -> bool {
        self.next_page.is_none()
    }
}

/// Fetch public history starting at `start_token` (or `"fresh"` when `None`), following
/// `next_page` continuation tokens up to `max_pages` and retrying HTTP 410
/// `checkpoint_expired` from `"fresh"` with bounded retries.
pub async fn fetch_history_from(
    client: &DaemonClient,
    start_token: Option<&str>,
    max_pages: usize,
) -> Result<HistoryTail, ClientError> {
    let max_pages = max_pages.max(1);
    let mut expired_retries = 0usize;
    let mut initial_token = start_token.map(str::to_string);

    loop {
        let mut pages = Vec::new();
        let mut next_token = initial_token.clone();
        let mut total_items = None;
        let mut retry_from_fresh = false;

        for _ in 0..max_pages {
            let checkpoint = next_token.as_deref().unwrap_or("fresh");
            match client.get_history(Some(checkpoint), None, None).await {
                Ok(page) => {
                    total_items = Some(page.value.total_items);
                    let next = page.value.next_page.clone();
                    pages.push(page);
                    match next {
                        Some(token) => next_token = Some(token),
                        None => {
                            next_token = None;
                            break;
                        }
                    }
                }
                Err(ClientError::ResyncRequired { ref reason })
                    if reason == "checkpoint_expired"
                        && expired_retries < MAX_HISTORY_CHECKPOINT_EXPIRED_RETRIES =>
                {
                    expired_retries += 1;
                    initial_token = None;
                    retry_from_fresh = true;
                    break;
                }
                Err(error) => return Err(error),
            }
        }

        if retry_from_fresh {
            continue;
        }

        return Ok(HistoryTail {
            pages,
            total_items,
            next_page: next_token,
            restarted_from_fresh: expired_retries > 0,
        });
    }
}

/// Fetch public history from `checkpoint=fresh` through the current tail by following
/// `next_page` continuation tokens up to `max_pages` (retrying HTTP 410 `checkpoint_expired`
/// from `"fresh"` with bounded retries).
///
/// Note: Polytoken ignores numeric `offset`/`limit` on checkpointed `/history` requests, so
/// callers deduplicate by `raw_index`.
pub async fn fetch_history_tail(
    client: &DaemonClient,
    max_pages: usize,
) -> Result<HistoryTail, ClientError> {
    fetch_history_from(client, None, max_pages).await
}

#[derive(Debug, Default)]
struct CorrelationState {
    daemon_epoch: Option<String>,
    window: Option<String>,
}

pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
pub const DEFAULT_STREAM_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub struct DaemonClient {
    base_url: String,
    token: ZeroizingToken,
    http: reqwest::Client,
    correlation: Arc<Mutex<CorrelationState>>,
    request_timeout: Duration,
    stream_connect_timeout: Duration,
}

impl std::fmt::Debug for DaemonClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DaemonClient")
            .field("base_url", &self.base_url)
            .field("token", &self.token)
            .finish()
    }
}

type QueryPairs = Vec<(String, String)>;

fn query(pairs: Vec<(&str, String)>) -> QueryPairs {
    pairs
        .into_iter()
        .map(|(key, value)| (key.to_string(), value))
        .collect()
}

pub(crate) fn encode_segment(segment: &str) -> String {
    let mut out = String::with_capacity(segment.len());
    for byte in segment.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn encode_path(path: &str) -> String {
    path.split('/')
        .map(encode_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn normalize_vfs_path(path: &str) -> String {
    let trimmed = path.trim();
    let stripped = trimmed.strip_prefix("polytoken://").unwrap_or(trimmed);
    stripped.trim_matches('/').to_string()
}

fn looks_like_file(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .map(|name| name.contains('.'))
        .unwrap_or(false)
}

fn transport_error(error: reqwest::Error) -> ClientError {
    ClientError::Transport(error.to_string())
}

fn parse_error_body(status: u16, bytes: &[u8]) -> ClientError {
    let parsed: Option<Value> = serde_json::from_slice(bytes).ok();
    let code = parsed
        .as_ref()
        .and_then(|value| value.get("code"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("http_{status}"));
    let message = parsed
        .as_ref()
        .and_then(|value| value.get("message"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            let text = String::from_utf8_lossy(bytes).trim().to_string();
            if text.is_empty() {
                StatusCode::from_u16(status)
                    .ok()
                    .and_then(|code| code.canonical_reason())
                    .unwrap_or("request failed")
                    .to_string()
            } else {
                text
            }
        });
    match status {
        401 => ClientError::Unauthorized(message),
        410 if code == "cursor_too_old" || code == "checkpoint_expired" => {
            ClientError::ResyncRequired { reason: code }
        }
        409 if code == "epoch_mismatch" => ClientError::ResyncRequired { reason: code },
        409 | 410 => ClientError::OperationConflict {
            status,
            code,
            message,
        },
        _ => ClientError::Http {
            status,
            code,
            message,
        },
    }
}

fn decode_json_value(bytes: &[u8]) -> Result<Value, ClientError> {
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(bytes).map_err(|error| ClientError::Decode(error.to_string()))
}

fn decode_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, ClientError> {
    serde_json::from_slice(bytes).map_err(|error| ClientError::Decode(error.to_string()))
}

fn decode_strict_fetched<T: DeserializeOwned + WireStrict>(
    stream: pt_wire::WireStreamKind,
    bytes: &[u8],
) -> Result<Fetched<T>, ClientError> {
    let raw = String::from_utf8_lossy(bytes);
    match pt_wire::decode_strict::<T>(stream, raw.as_ref()) {
        Ok(decoded) => Ok(Fetched {
            value: decoded.value,
            diagnostics: decoded.diagnostics,
        }),
        Err(diagnostic) => Err(ClientError::Decode(format!(
            "{} ({})",
            diagnostic.reason.as_str(),
            diagnostic.wire_type.unwrap_or_else(|| "unknown".to_string())
        ))),
    }
}

fn decode_jobs_envelope_with_collector(
    value: Value,
    collector: &mut pt_wire::WireIssueCollector,
) -> Result<(Vec<Value>, &'static str), ClientError> {
    match value {
        Value::Array(items) => Ok((items, "")),
        Value::Object(mut map) => {
            let items = match map.remove("jobs") {
                Some(Value::Array(items)) => items,
                Some(_) => {
                    return Err(ClientError::Decode(
                        "GET /jobs: field 'jobs' must be a JSON array".to_string(),
                    ))
                }
                None => {
                    return Err(ClientError::Decode(
                        "GET /jobs: response object is missing required array field 'jobs'"
                            .to_string(),
                    ))
                }
            };
            if !map.is_empty() {
                let extra: std::collections::BTreeMap<String, Value> = map.into_iter().collect();
                collector.record_unknown_fields("", &extra);
            }
            Ok((items, "jobs"))
        }
        _ => Err(ClientError::Decode(
            "GET /jobs: expected a JSON array or an object with array field 'jobs'".to_string(),
        )),
    }
}

fn decode_jobs_envelope(value: Value) -> Result<Vec<Value>, ClientError> {
    let mut collector = pt_wire::WireIssueCollector::default();
    decode_jobs_envelope_with_collector(value, &mut collector).map(|(items, _)| items)
}

fn checked_page_end(requested: u64, offset: u64, length: usize, total: u64) -> Result<u64, ClientError> {
    offset.checked_add(length as u64)
        .filter(|&end| offset == requested && end <= total && (end > offset || end == total))
        .ok_or_else(|| ClientError::Decode("inconsistent page offset, length or total, or no progress".into()))
}

fn decode_payload<T: DeserializeOwned>(endpoint: &str, value: &Value) -> Result<T, ClientError> {
    serde_path_to_error::deserialize(value).map_err(|error| {
        // Serde type errors may quote a secret value. Only copy schema field names.
        let reason = error.inner().to_string();
        let detail = if reason.starts_with("missing field") || reason.starts_with("unknown field") {
            reason
        } else {
            "invalid response".into()
        };
        ClientError::Decode(format!("{endpoint} at {}: {detail}", error.path()))
    })
}

fn job_summary_from_snapshot(job: pt_wire::JobSnapshot) -> JobSummary {
    JobSummary {
        handle: job.handle,
        parent_handle: job.parent.map(|p| p.handle),
        job_kind: job.kind,
        status: job.status.status,
        label: job.command_line.clone().unwrap_or(job.tool_name),
        command_or_model: job.command_line.or(job.model_selection).or(job.model),
        started_at: job.started_at.or(Some(job.created_at)),
        duration_ms: None,
    }
}

fn decode_job_summary_strict_with_collector(
    index: usize,
    list_prefix: &str,
    value: &Value,
    collector: &mut pt_wire::WireIssueCollector,
) -> Result<JobSummary, ClientError> {
    let endpoint = if list_prefix.is_empty() {
        format!("GET /jobs[{index}]")
    } else {
        format!("GET /job {list_prefix}[{index}]")
    };
    let job: pt_wire::JobSnapshot = decode_payload(&endpoint, value)?;
    if job.handle.trim().is_empty() || job.status.status.trim().is_empty() {
        return Err(ClientError::Decode(format!("{endpoint}: empty handle or status")));
    }
    job.collect_issues(&pt_wire::join_index_path(list_prefix, index), collector);
    Ok(job_summary_from_snapshot(job))
}

#[cfg(test)]
fn decode_job_summary_strict(index: usize, value: &Value) -> Result<JobSummary, ClientError> {
    let mut collector = pt_wire::WireIssueCollector::default();
    decode_job_summary_strict_with_collector(index, "", value, &mut collector)
}

fn decode_jobs_fetched(bytes: &[u8]) -> Result<Fetched<Vec<JobSummary>>, ClientError> {
    let raw_json = String::from_utf8_lossy(bytes);
    let value = decode_json_value(bytes)?;
    let mut collector = pt_wire::WireIssueCollector::default();
    collector.primary_wire_type = Some("jobs".to_string());
    let (raw_items, list_prefix) = decode_jobs_envelope_with_collector(value, &mut collector)?;
    let jobs = raw_items
        .iter()
        .enumerate()
        .map(|(index, item)| {
            decode_job_summary_strict_with_collector(index, list_prefix, item, &mut collector)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut diagnostics = Vec::new();
    if !collector.unhandled_field_paths.is_empty() {
        diagnostics.push(pt_wire::UnknownWireDiagnostic::unhandled_fields(
            pt_wire::WireStreamKind::HttpResponse,
            collector.primary_wire_type,
            None,
            collector.unhandled_field_paths,
            raw_json.into_owned(),
        ));
    }
    Ok(Fetched {
        value: jobs,
        diagnostics,
    })
}

#[cfg(test)]
fn decode_jobs_list(raw: &[Value]) -> Result<Vec<JobSummary>, ClientError> {
    raw.iter()
        .enumerate()
        .map(|(index, item)| decode_job_summary_strict(index, item))
        .collect()
}

fn take_optional_string_detail_field(
    unknown_fields: &mut std::collections::BTreeMap<String, Value>,
    field: &str,
) -> Result<Option<String>, ClientError> {
    match unknown_fields.remove(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(ClientError::Decode(format!(
            "GET /job at {field}: expected string or null"
        ))),
    }
}

fn take_optional_i64_detail_field(
    unknown_fields: &mut std::collections::BTreeMap<String, Value>,
    field: &str,
) -> Result<Option<i64>, ClientError> {
    match unknown_fields.remove(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(num)) => num.as_i64().map(Some).ok_or_else(|| {
            ClientError::Decode(format!("GET /job at {field}: expected integer or null"))
        }),
        Some(_) => Err(ClientError::Decode(format!(
            "GET /job at {field}: expected integer or null"
        ))),
    }
}

fn project_job_detail_with_collector(
    value: &Value,
    collector: &mut pt_wire::WireIssueCollector,
) -> Result<JobDetailResponse, ClientError> {
    let mut snapshot: pt_wire::JobSnapshot = decode_payload("GET /job", value)?;
    if snapshot.handle.trim().is_empty() || snapshot.status.status.trim().is_empty() {
        return Err(ClientError::Decode(
            "GET /job: empty handle or status".to_string(),
        ));
    }
    let cwd = take_optional_string_detail_field(&mut snapshot.unknown_fields, "cwd")?;
    let exit_code = take_optional_i64_detail_field(&mut snapshot.unknown_fields, "exit_code")?
        .or(snapshot.status.exit_code)
        .map(|code| code as i32);
    let outcome = take_optional_string_detail_field(&mut snapshot.unknown_fields, "outcome")?
        .or_else(|| Some(snapshot.status.status.clone()));
    let error = take_optional_string_detail_field(&mut snapshot.unknown_fields, "error")?
        .or_else(|| snapshot.status.error.clone());
    let children = match snapshot.unknown_fields.remove("children") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(index, item)| {
                decode_job_summary_strict_with_collector(index, "children", item, collector)
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => {
            return Err(ClientError::Decode(
                "GET /job at children: expected array or null".to_string(),
            ));
        }
    };
    snapshot.collect_issues("", collector);
    let job = job_summary_from_snapshot(snapshot);
    Ok(JobDetailResponse {
        job,
        cwd,
        exit_code,
        outcome,
        error,
        children,
        raw: Some(value.clone()),
    })
}

fn decode_job_detail_fetched(bytes: &[u8]) -> Result<Fetched<JobDetailResponse>, ClientError> {
    let raw_json = String::from_utf8_lossy(bytes);
    let value = decode_json_value(bytes)?;
    let mut collector = pt_wire::WireIssueCollector::default();
    collector.primary_wire_type = Some("job_detail".to_string());
    let detail = project_job_detail_with_collector(&value, &mut collector)?;
    let mut diagnostics = Vec::new();
    if !collector.unhandled_field_paths.is_empty() {
        diagnostics.push(pt_wire::UnknownWireDiagnostic::unhandled_fields(
            pt_wire::WireStreamKind::HttpResponse,
            collector.primary_wire_type,
            None,
            collector.unhandled_field_paths,
            raw_json.into_owned(),
        ));
    }
    Ok(Fetched {
        value: detail,
        diagnostics,
    })
}

fn shared_http_client() -> reqwest::Client {
    static HTTP: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
    .clone()
}

impl DaemonClient {
    pub fn new(base_url: impl Into<String>, token: ZeroizingToken) -> Self {
        let base_url = base_url.into().trim_end_matches('/').to_string();
        Self {
            base_url,
            token,
            http: shared_http_client(),
            correlation: Arc::new(Mutex::new(CorrelationState::default())),
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            stream_connect_timeout: DEFAULT_STREAM_CONNECT_TIMEOUT,
        }
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn with_stream_connect_timeout(mut self, timeout: Duration) -> Self {
        self.stream_connect_timeout = timeout;
        self
    }

    pub fn request_timeout(&self) -> Duration {
        self.request_timeout
    }

    pub fn stream_connect_timeout(&self) -> Duration {
        self.stream_connect_timeout
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn token(&self) -> &ZeroizingToken {
        &self.token
    }

    pub fn set_correlation(&self, daemon_epoch: Option<String>, operation_window: Option<String>) {
        let mut state = self
            .correlation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.daemon_epoch = daemon_epoch;
        state.window = operation_window;
    }

    pub fn set_correlation_from_sync(&self, sync: &SessionSyncSnapshotV1) {
        let window = sync
            .operation_window
            .as_ref()
            .map(|window| window.token.clone());
        self.set_correlation(Some(sync.daemon_epoch.clone()), window);
    }

    pub fn next_operation_context(&self) -> Option<ClientOperationContextV1> {
        let state = self
            .correlation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let epoch = state.daemon_epoch.clone()?;
        let window = state.window.clone()?;
        if epoch.is_empty() || window.is_empty() {
            return None;
        }
        Some(ClientOperationContextV1 {
            daemon_epoch: epoch,
            window,
            operation: Uuid::new_v4().to_string(),
        })
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        query: &QueryPairs,
        body: Option<&Value>,
    ) -> Result<Response, ClientError> {
        let url = format!("{}{}", self.base_url, path);
        let mut request = self
            .http
            .request(method.clone(), url)
            .bearer_auth(self.token.expose());
        if !query.is_empty() {
            request = request.query(query);
        }
        if let Some(body) = body {
            request = request
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(
                    serde_json::to_vec(body)
                        .map_err(|error| ClientError::Decode(error.to_string()))?,
                );
        }
        tokio::time::timeout(self.request_timeout, request.send())
            .await
            .map_err(|_| {
                ClientError::Transport(format!(
                    "request timed out after {}ms: {} {}",
                    self.request_timeout.as_millis(),
                    method,
                    path
                ))
            })?
            .map_err(transport_error)
    }

    async fn check(response: Response) -> Result<Response, ClientError> {
        if response.status().is_success() {
            return Ok(response);
        }
        let status = response.status().as_u16();
        let bytes = response.bytes().await.unwrap_or_default();
        Err(parse_error_body(status, &bytes))
    }

    async fn bytes(
        &self,
        method: Method,
        path: &str,
        query: &QueryPairs,
        body: Option<&Value>,
    ) -> Result<Vec<u8>, ClientError> {
        let timeout = self.request_timeout;
        let method_label = method.clone();
        tokio::time::timeout(timeout, async {
            let response = Self::check(self.send(method, path, query, body).await?).await?;
            response
                .bytes()
                .await
                .map(|bytes| bytes.to_vec())
                .map_err(transport_error)
        })
        .await
        .map_err(|_| {
            ClientError::Transport(format!(
                "request timed out after {}ms: {} {}",
                timeout.as_millis(),
                method_label,
                path
            ))
        })?
    }

    async fn value(
        &self,
        method: Method,
        path: &str,
        query: &QueryPairs,
        body: Option<&Value>,
    ) -> Result<Value, ClientError> {
        let bytes = self.bytes(method, path, query, body).await?;
        decode_json_value(&bytes)
    }

    async fn get_value(&self, path: &str, query: &QueryPairs) -> Result<Value, ClientError> {
        self.value(Method::GET, path, query, None).await
    }

    async fn post_value(&self, path: &str, body: Option<&Value>) -> Result<Value, ClientError> {
        self.value(Method::POST, path, &Vec::new(), body).await
    }

    async fn strict_get<T: DeserializeOwned + WireStrict>(
        &self,
        path: &str,
        query: &QueryPairs,
        stream: pt_wire::WireStreamKind,
    ) -> Result<Fetched<T>, ClientError> {
        let bytes = self.bytes(Method::GET, path, query, None).await?;
        decode_strict_fetched(stream, &bytes)
    }

    // ------------------------------------------------------------------
    // Read endpoints
    // ------------------------------------------------------------------

    pub async fn get_health(&self) -> Result<HealthResponse, ClientError> {
        let bytes = self
            .bytes(Method::GET, "/health", &Vec::new(), None)
            .await?;
        if let Ok(parsed) = decode_json::<HealthResponse>(&bytes) {
            return Ok(parsed);
        }
        let value = decode_json_value(&bytes)?;
        parse_health_value(&value).ok_or_else(|| {
            ClientError::Decode("health response is missing required fields".to_string())
        })
    }

    pub async fn get_version(&self) -> Result<VersionResponse, ClientError> {
        let bytes = self
            .bytes(Method::GET, "/version", &Vec::new(), None)
            .await?;
        decode_json(&bytes)
    }

    pub async fn get_sync(&self) -> Result<Fetched<SessionSyncSnapshotV1>, ClientError> {
        self.strict_get("/sync", &Vec::new(), pt_wire::WireStreamKind::HttpResponse)
            .await
    }

    pub async fn get_sync_summary(&self) -> Result<Fetched<SyncSummaryV1>, ClientError> {
        self.strict_get(
            "/sync/summary",
            &Vec::new(),
            pt_wire::WireStreamKind::HttpResponse,
        )
        .await
    }

    pub async fn get_state(&self) -> Result<Fetched<SessionStateSnapshot>, ClientError> {
        self.strict_get("/state", &Vec::new(), pt_wire::WireStreamKind::HttpResponse)
            .await
    }

    pub async fn get_tui_attachment(
        &self,
    ) -> Result<Fetched<TuiAttachmentSnapshotResponse>, ClientError> {
        self.strict_get(
            "/tui-attachment",
            &Vec::new(),
            pt_wire::WireStreamKind::HttpResponse,
        )
        .await
    }

    pub async fn get_daemon_state(&self) -> Result<Fetched<DaemonCatalogV1>, ClientError> {
        self.strict_get(
            "/daemon-state",
            &Vec::new(),
            pt_wire::WireStreamKind::HttpResponse,
        )
        .await
    }

    pub async fn get_history(
        &self,
        checkpoint: Option<&str>,
        offset: Option<u64>,
        limit: Option<u64>,
    ) -> Result<Fetched<PublicHistoryPageV1>, ClientError> {
        let mut pairs = vec![(
            "checkpoint".to_string(),
            checkpoint.unwrap_or("fresh").to_string(),
        )];
        if let Some(offset) = offset {
            pairs.push(("offset".to_string(), offset.to_string()));
        }
        if let Some(limit) = limit {
            pairs.push(("limit".to_string(), limit.to_string()));
        }
        let bytes = self.bytes(Method::GET, "/history", &pairs, None).await?;
        decode_strict_fetched(pt_wire::WireStreamKind::History, &bytes)
    }

    pub async fn history_fresh(
        &self,
        limit: Option<u64>,
    ) -> Result<Fetched<PublicHistoryPageV1>, ClientError> {
        self.get_history(Some("fresh"), None, limit).await
    }

    /// Fetch public history from `checkpoint=fresh` through the current tail by following
    /// `next_page` continuation tokens up to `max_pages`.
    pub async fn fetch_history_tail(
        &self,
        max_pages: usize,
    ) -> Result<HistoryTail, ClientError> {
        fetch_history_tail(self, max_pages).await
    }

    /// Fetch public history starting from `start_token` (or `"fresh"` when `None`),
    /// following `next_page` continuation tokens up to `max_pages`.
    pub async fn fetch_history_from(
        &self,
        start_token: Option<&str>,
        max_pages: usize,
    ) -> Result<HistoryTail, ClientError> {
        fetch_history_from(self, start_token, max_pages).await
    }

    /// Fetch the internal projected history snapshot (`GET /history` without `checkpoint`),
    /// which in Polytoken v0.10.4+ retains `write_target` and `live_display` (`DiffPreview`)
    /// on `tool_result` items.
    pub async fn get_projected_history(
        &self,
        offset: Option<u64>,
        limit: Option<u64>,
    ) -> Result<pt_wire::SessionHistorySnapshot, ClientError> {
        let mut pairs = Vec::new();
        if let Some(offset) = offset {
            pairs.push(("offset".to_string(), offset.to_string()));
        }
        if let Some(limit) = limit {
            pairs.push(("limit".to_string(), limit.to_string()));
        }
        let bytes = self.bytes(Method::GET, "/history", &pairs, None).await?;
        serde_json::from_slice(&bytes)
            .map_err(|source| ClientError::Decode(format!("GET /history projected snapshot: {source}")))
    }

    pub async fn get_jobs_raw(&self) -> Result<Vec<Value>, ClientError> {
        let value = self.get_value("/jobs", &Vec::new()).await?;
        decode_jobs_envelope(value)
    }

    pub async fn get_jobs_fetched(&self) -> Result<Fetched<Vec<JobSummary>>, ClientError> {
        let bytes = self.bytes(Method::GET, "/jobs", &Vec::new(), None).await?;
        decode_jobs_fetched(&bytes)
    }

    pub async fn get_jobs(&self) -> Result<Vec<JobSummary>, ClientError> {
        self.get_jobs_fetched().await.map(|fetched| fetched.value)
    }

    pub async fn get_job_detail_fetched(
        &self,
        handle: &str,
    ) -> Result<Fetched<JobDetailResponse>, ClientError> {
        let path = format!("/job/{}", encode_segment(handle));
        let bytes = self.bytes(Method::GET, &path, &Vec::new(), None).await?;
        decode_job_detail_fetched(&bytes)
    }

    pub async fn get_job_detail(&self, handle: &str) -> Result<JobDetailResponse, ClientError> {
        self.get_job_detail_fetched(handle)
            .await
            .map(|fetched| fetched.value)
    }

    pub async fn get_job_output(
        &self,
        handle: &str,
        stream: JobOutputStream,
        page_token: Option<&str>,
    ) -> Result<JobOutputResponse, ClientError> {
        let channel = match stream {
            JobOutputStream::Stdout => "stdout",
            JobOutputStream::Stderr => "stderr",
        };
        let offset = page_token.unwrap_or("0").parse::<u64>()
            .map_err(|_| ClientError::Decode("invalid job output offset".into()))?;
        let mut pairs = query(vec![("channel", channel.to_string())]);
        pairs.push(("offset".to_string(), offset.to_string()));
        pairs.push(("limit".to_string(), "65536".to_string()));
        let path = format!("/job/{}/output", encode_segment(handle));
        let value = self.get_value(&path, &pairs).await?;
        let page: pt_wire::JobOutputPage = decode_payload("GET /job/output", &value)?;
        let expected = match stream {
            JobOutputStream::Stdout => pt_wire::JobOutputChannel::Stdout,
            JobOutputStream::Stderr => pt_wire::JobOutputChannel::Stderr,
        };
        let next = checked_page_end(offset, page.offset, page.content.len(), page.total)?;
        if page.handle != handle || page.channel != expected || page.limit == 0
            || page.limit > 65536 || page.content.len() as u64 > page.limit {
            return Err(ClientError::Decode("GET /job/output: inconsistent handle, channel or limit".into()));
        }
        let content = page.content;
        let is_complete = next == page.total;
        let next_page_token = (!is_complete).then(|| next.to_string());
        Ok(JobOutputResponse {
            handle: handle.to_string(),
            stream,
            content,
            next_page_token,
            prev_page_token: None,
            is_complete,
        })
    }

    pub async fn get_job_result(&self, handle: &str) -> Result<JobResultResponse, ClientError> {
        let path = format!("/job/{}/result", encode_segment(handle));
        let value = self.get_value(&path, &Vec::new()).await?;
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct JobResult {
            handle: String,
            status: pt_wire::JobStatus,
            is_error: bool,
            content: pt_wire::ToolResultContent,
        }
        let result: JobResult = decode_payload("GET /job/result", &value)?;
        if result.handle != handle || !result.status.unknown_fields.is_empty() {
            return Err(ClientError::Decode("GET /job/result: unexpected handle or status fields".into()));
        }
        let status = result.status.status;
        let (output_text, structured_result) = match result.content {
            pt_wire::ToolResultContent::Text { text } => (Some(text), None),
            pt_wire::ToolResultContent::Image { image } => (Some(image.text_fallback), Some(value["content"].clone())),
            pt_wire::ToolResultContent::Blocks { blocks } => {
                let text = blocks.into_iter().filter_map(|block| match block {
                    pt_wire::ContentBlock::Text { text, .. } => Some(text),
                    _ => None,
                }).collect::<Vec<_>>();
                ((!text.is_empty()).then(|| text.join("\n")), Some(value["content"].clone()))
            }
        };
        Ok(JobResultResponse {
            is_error: result.is_error,
            handle: handle.to_string(),
            status,
            output_text,
            structured_result,
        })
    }

    pub async fn get_subagent_history_raw(
        &self,
        handle: &str,
        offset: Option<u64>,
        limit: Option<u64>,
    ) -> Result<(Vec<Value>, bool), ClientError> {
        let mut pairs = Vec::new();
        if let Some(offset) = offset {
            pairs.push(("offset".to_string(), offset.to_string()));
        }
        if let Some(limit) = limit {
            pairs.push(("limit".to_string(), limit.to_string()));
        }
        let path = format!("/subagent/{}/history", encode_segment(handle));
        tokio::time::timeout(self.request_timeout, async {
            let response = Self::check(self.send(Method::GET, &path, &pairs, None).await?).await?;
            let truncated = response.headers().get("x-polytoken-history-truncated")
                .is_some_and(|header| header == "true");
            let bytes = response.bytes().await.map_err(transport_error)?;
            let Value::Array(items) = decode_json_value(&bytes)? else {
                return Err(ClientError::Decode("GET /subagent/history: expected message array".into()));
            };
            Ok((items, truncated))
        }).await.map_err(|_| ClientError::Transport("GET /subagent/history timed out".into()))?
    }

    pub async fn get_subagent_history(
        &self,
        handle: &str,
        offset: Option<u64>,
        limit: Option<u64>,
    ) -> Result<SubagentHistoryResponse, ClientError> {
        let (raw, truncated) = self.get_subagent_history_raw(handle, offset, limit).await?;
        Ok(crate::reducer::project_subagent_page(handle, &raw, offset.unwrap_or_default(), truncated))
    }

    pub async fn search_files(
        &self,
        query_text: &str,
        path: Option<&str>,
        include_ignored: Option<bool>,
        limit: Option<u32>,
    ) -> Result<SearchSessionFilesResponse, ClientError> {
        let mut pairs = Vec::new();
        if !query_text.is_empty() {
            pairs.push(("query".to_string(), query_text.to_string()));
        }
        if let Some(path) = path {
            pairs.push(("path".to_string(), path.to_string()));
        }
        if let Some(include_ignored) = include_ignored {
            pairs.push(("include_ignored".to_string(), include_ignored.to_string()));
        }
        if let Some(limit) = limit {
            pairs.push(("limit".to_string(), limit.to_string()));
        }
        let value = self.get_value("/files", &pairs).await?;
        let mut entries = Vec::new();
        if let Some(files) = value.get("files").and_then(Value::as_array) {
            for item in files {
                if let Some(path) = item.as_str() {
                    let is_dir = path.ends_with('/');
                    entries.push(SessionSearchEntry {
                        path: path.to_string(),
                        kind: if is_dir {
                            SessionSearchEntryKind::Dir
                        } else {
                            SessionSearchEntryKind::File
                        },
                    });
                } else if let Some(object) = item.as_object() {
                    let path = object
                        .get("path")
                        .or_else(|| object.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    if path.is_empty() {
                        continue;
                    }
                    let is_dir = object
                        .get("is_dir")
                        .and_then(Value::as_bool)
                        .or_else(|| {
                            object
                                .get("kind")
                                .and_then(Value::as_str)
                                .map(|kind| kind == "dir" || kind == "directory")
                        })
                        .unwrap_or_else(|| path.ends_with('/'));
                    entries.push(SessionSearchEntry {
                        path,
                        kind: if is_dir {
                            SessionSearchEntryKind::Dir
                        } else {
                            SessionSearchEntryKind::File
                        },
                    });
                }
            }
        }
        Ok(SearchSessionFilesResponse {
            entries,
            ..Default::default()
        })
    }

    pub async fn get_vfs(&self, path: Option<&str>) -> Result<ReadVfsResponse, ClientError> {
        let normalized = path
            .map(normalize_vfs_path)
            .filter(|value| !value.is_empty());
        let pairs = normalized
            .as_ref()
            .map(|path| vec![("path".to_string(), path.clone())])
            .unwrap_or_default();
        let value = self.get_value("/vfs", &pairs).await?;
        let index: pt_wire::VfsIndexResponse = decode_payload("GET /vfs", &value)?;
        let response_path = index.path.unwrap_or_default();
        if response_path != normalized.unwrap_or_default() {
            return Err(ClientError::Decode("GET /vfs: unexpected directory path".into()));
        }
        let entries = index.entries.into_iter().map(|entry| {
            let name = entry.name;
            let path = if response_path.is_empty() { name.clone() } else { format!("{response_path}/{name}") };
            VfsDirectoryEntry { name, path, is_dir: entry.is_dir }
        }).collect();
        Ok(ReadVfsResponse {
            path: response_path,
            kind: VfsNodeKind::Directory,
            entries: Some(entries),
            content: None,
        })
    }

    pub async fn get_vfs_content(&self, path: &str) -> Result<ReadVfsResponse, ClientError> {
        let normalized = normalize_vfs_path(path);
        let pairs = vec![("path".to_string(), normalized.clone())];
        let value = self.get_value("/vfs/content", &pairs).await?;
        let pt_wire::VfsContentResponse { path: response_path, content } = decode_payload("GET /vfs/content", &value)?;
        if response_path != normalized {
            return Err(ClientError::Decode("GET /vfs/content: unexpected file path".into()));
        }
        Ok(ReadVfsResponse {
            path: response_path,
            kind: VfsNodeKind::File,
            entries: None,
            content: Some(content),
        })
    }

    pub async fn read_vfs(&self, path: &str) -> Result<ReadVfsResponse, ClientError> {
        let normalized = normalize_vfs_path(path);
        if looks_like_file(&normalized) {
            match self.get_vfs_content(&normalized).await {
                Ok(value) => Ok(value),
                Err(error) if error.status() == Some(404) => self.get_vfs(Some(&normalized)).await,
                Err(error) => Err(error),
            }
        } else {
            match self.get_vfs(Some(&normalized)).await {
                Ok(value) => Ok(value),
                Err(error) if error.status() == Some(404) => {
                    self.get_vfs_content(&normalized).await
                }
                Err(error) => Err(error),
            }
        }
    }

    pub async fn get_local_image(&self, path: &str) -> Result<ReadLocalImageResponse, ClientError> {
        let pairs = vec![("path".to_string(), path.to_string())];
        let value = self.get_value("/local-image", &pairs).await?;
        let media_type = value
            .get("media_type")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream")
            .to_string();
        let data_base64 = value
            .get("data")
            .and_then(Value::as_str)
            .or_else(|| value.get("data_base64").and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        Ok(ReadLocalImageResponse {
            path: path.to_string(),
            media_type,
            data_base64,
        })
    }

    pub async fn get_attachment(
        &self,
        artifact_id: &str,
        offset: Option<u64>,
    ) -> Result<ReadAttachmentResponse, ClientError> {
        let mut pairs = Vec::new();
        if let Some(offset) = offset {
            pairs.push(("offset".to_string(), offset.to_string()));
        }
        let path = format!("/attachments/{}", encode_segment(artifact_id));
        let value = self.get_value(&path, &pairs).await?;
        use base64::{engine::general_purpose::STANDARD, Engine};
        let chunk: pt_wire::PublicAttachmentChunkV1 = decode_payload("GET /attachments", &value)?;
        if chunk.artifact_id != artifact_id || chunk.media_type.trim().is_empty() {
            return Err(ClientError::Decode("GET /attachments: unexpected artifact ID or missing media type".into()));
        }
        let bytes = STANDARD.decode(&chunk.data_base64)
            .map_err(|_| ClientError::Decode("GET /attachments: invalid data_base64".into()))?;
        checked_page_end(offset.unwrap_or_default(), chunk.offset, bytes.len(), chunk.total_length)?;
        let response_offset = chunk.offset;
        let total_bytes = Some(chunk.total_length);
        let media_type = Some(chunk.media_type);
        let data_base64 = chunk.data_base64;
        Ok(ReadAttachmentResponse {
            artifact_id: artifact_id.to_string(),
            offset: response_offset,
            total_bytes,
            media_type,
            data_base64,
        })
    }

    pub async fn get_lsp_status(&self) -> Result<LspStatusBridgeResponse, ClientError> {
        let value = self.get_value("/lsp/status", &Vec::new()).await?;
        let array_field = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        Ok(LspStatusBridgeResponse {
            active: array_field("active"),
            installed: array_field("installed"),
            missing: array_field("missing"),
            failure_history: value
                .get("failure_history")
                .and_then(Value::as_array)
                .cloned(),
        })
    }

    pub async fn get_tools_effective(
        &self,
        facet: Option<&str>,
    ) -> Result<EffectiveToolsBridgeResponse, ClientError> {
        let pairs = facet
            .map(|facet| vec![("facet".to_string(), facet.to_string())])
            .unwrap_or_default();
        let value = self.get_value("/tools/effective", &pairs).await?;
        let json_string = |key: &str| {
            value
                .get(key)
                .and_then(|entry| entry.as_str().map(str::to_string))
                .or_else(|| {
                    value
                        .get(key)
                        .and_then(|entry| entry.get("name"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default()
        };
        Ok(EffectiveToolsBridgeResponse {
            facet: json_string("facet"),
            model: json_string("model"),
            model_selection: value
                .get("model_selection")
                .and_then(|entry| entry.as_str().map(str::to_string)),
            plan: value.get("plan").cloned().unwrap_or(Value::Null),
        })
    }

    pub async fn get_feedback_artifacts(
        &self,
    ) -> Result<FeedbackArtifactListResponse, ClientError> {
        let value = self.get_value("/feedback/artifacts", &Vec::new()).await?;
        let catalog_version = value
            .get("catalog_version")
            .and_then(Value::as_str)
            .unwrap_or("1")
            .to_string();
        let artifacts = value
            .get("entries")
            .or_else(|| value.get("artifacts"))
            .and_then(Value::as_array)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|entry| {
                        let id = entry
                            .get("id")
                            .or_else(|| entry.get("artifact_id"))
                            .and_then(Value::as_str)?
                            .to_string();
                        let label = entry
                            .get("label")
                            .or_else(|| entry.get("display_name"))
                            .and_then(Value::as_str)
                            .unwrap_or(&id)
                            .to_string();
                        let size_bytes = entry
                            .get("size_bytes")
                            .or_else(|| entry.get("byte_length"))
                            .and_then(Value::as_u64);
                        let available = entry
                            .get("available")
                            .and_then(Value::as_bool)
                            .or_else(|| {
                                entry
                                    .get("availability")
                                    .and_then(Value::as_str)
                                    .map(|value| value == "available")
                            })
                            .unwrap_or(true);
                        Some(FeedbackArtifactEntry {
                            id,
                            label,
                            size_bytes,
                            available,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(FeedbackArtifactListResponse {
            catalog_version,
            artifacts,
        })
    }

    pub async fn get_plugins(&self) -> Result<PluginsStatusResponse, ClientError> {
        let value = self.get_value("/plugins", &Vec::new()).await?;
        let plugins: Vec<PluginStatusEntry> = value
            .get("plugins")
            .and_then(Value::as_array)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|entry| serde_json::from_value(entry.clone()).ok())
                    .collect()
            })
            .unwrap_or_default();
        let approval_path_fingerprint = value
            .get("approval_path_fingerprint")
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok(PluginsStatusResponse {
            plugins,
            approval_path_fingerprint,
        })
    }

    pub async fn plugin_http(
        &self,
        method: Method,
        plugin: &str,
        path: &str,
        query: &QueryPairs,
        body: Option<Vec<u8>>,
        content_type: Option<&str>,
    ) -> Result<PluginHttpResponse, ClientError> {
        let encoded_plugin = encode_segment(plugin);
        let encoded_path = encode_path(path.trim_start_matches('/'));
        let request_path = if encoded_path.is_empty() {
            format!("/plugins/{encoded_plugin}/http/")
        } else {
            format!("/plugins/{encoded_plugin}/http/{encoded_path}")
        };
        let url = format!("{}{}", self.base_url, request_path);
        let mut request = self
            .http
            .request(method, url)
            .bearer_auth(self.token.expose());
        if !query.is_empty() {
            request = request.query(query);
        }
        if let Some(body) = body {
            request = request.body(body);
        }
        if let Some(content_type) = content_type {
            request = request.header(reqwest::header::CONTENT_TYPE, content_type);
        }
        let timeout = self.request_timeout;
        tokio::time::timeout(timeout, async {
            let response = request.send().await.map_err(transport_error)?;
            let status = response.status().as_u16();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let body = response
                .bytes()
                .await
                .map(|bytes| bytes.to_vec())
                .map_err(transport_error)?;
            Ok(PluginHttpResponse {
                status,
                content_type,
                body,
            })
        })
        .await
        .map_err(|_| {
            ClientError::Transport(format!(
                "plugin HTTP request timed out after {}ms: {}",
                timeout.as_millis(),
                request_path
            ))
        })?
    }

    pub async fn plugin_http_get(
        &self,
        plugin: &str,
        path: &str,
    ) -> Result<PluginHttpResponse, ClientError> {
        self.plugin_http(Method::GET, plugin, path, &Vec::new(), None, None)
            .await
    }

    pub async fn plugin_http_post_json(
        &self,
        plugin: &str,
        path: &str,
        body: &Value,
    ) -> Result<PluginHttpResponse, ClientError> {
        let encoded =
            serde_json::to_vec(body).map_err(|error| ClientError::Decode(error.to_string()))?;
        self.plugin_http(
            Method::POST,
            plugin,
            path,
            &Vec::new(),
            Some(encoded),
            Some("application/json"),
        )
        .await
    }

    // ------------------------------------------------------------------
    // Mutations
    // ------------------------------------------------------------------

    pub async fn prompt(
        &self,
        content: impl Into<String>,
        images: Vec<PromptImagePart>,
    ) -> Result<PromptAccepted, ClientError> {
        let operation_context = self.next_operation_context();
        self.prompt_with_operation(content, images, operation_context)
            .await
    }

    pub async fn prompt_with_operation(
        &self,
        content: impl Into<String>,
        images: Vec<PromptImagePart>,
        operation_context: Option<ClientOperationContextV1>,
    ) -> Result<PromptAccepted, ClientError> {
        let mut body = Map::new();
        body.insert("content".to_string(), Value::String(content.into()));
        if !images.is_empty() {
            body.insert(
                "images".to_string(),
                serde_json::to_value(&images)
                    .map_err(|error| ClientError::Decode(error.to_string()))?,
            );
        }
        if let Some(context) = operation_context {
            body.insert(
                "operation_context".to_string(),
                serde_json::to_value(&context)
                    .map_err(|error| ClientError::Decode(error.to_string()))?,
            );
        }
        let value = self.post_value("/prompt", Some(&Value::Object(body))).await?;
        serde_json::from_value(value).map_err(|error| ClientError::Decode(error.to_string()))
    }

    pub async fn dequeue_newest_prompt(
        &self,
        content: &str,
        expected_queue_revision: Option<u64>,
    ) -> Result<Value, ClientError> {
        let mut body = Map::new();
        body.insert("content".to_string(), Value::String(content.to_string()));
        if let Some(revision) = expected_queue_revision {
            body.insert("expected_queue_revision".to_string(), json!(revision));
        }
        if let Some(context) = self.next_operation_context() {
            body.insert(
                "operation_context".to_string(),
                serde_json::to_value(&context)
                    .map_err(|error| ClientError::Decode(error.to_string()))?,
            );
        }
        self.value(
            Method::DELETE,
            "/turn/input/newest",
            &Vec::new(),
            Some(&Value::Object(body)),
        )
        .await
    }

    pub async fn cancel_turn(
        &self,
        generation: Option<u64>,
        prompt_id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let mut body = Map::new();
        if let Some(generation) = generation {
            body.insert("generation".to_string(), json!(generation));
        }
        if let Some(prompt_id) = prompt_id {
            body.insert(
                "prompt_id".to_string(),
                Value::String(prompt_id.to_string()),
            );
        }
        if let Some(context) = self.next_operation_context() {
            body.insert(
                "operation_context".to_string(),
                serde_json::to_value(&context)
                    .map_err(|error| ClientError::Decode(error.to_string()))?,
            );
        }
        self.post_value("/turn/cancel", Some(&Value::Object(body)))
            .await
    }

    pub async fn background_current_tool(&self) -> Result<Value, ClientError> {
        self.post_value("/turn/background-current-tool", None).await
    }

    pub async fn respond_interrogative(
        &self,
        interrogative_id: &str,
        response: &InterrogativeResponse,
    ) -> Result<Value, ClientError> {
        let value = serde_json::to_value(response)
            .map_err(|error| ClientError::Decode(error.to_string()))?;
        self.respond_interrogative_value(interrogative_id, value)
            .await
    }

    pub async fn respond_interrogative_value(
        &self,
        interrogative_id: &str,
        response: Value,
    ) -> Result<Value, ClientError> {
        let mut body = match response {
            Value::Object(map) => map,
            other => {
                let mut map = Map::new();
                map.insert("value".to_string(), other);
                map
            }
        };
        if !body.contains_key("operation_context") {
            if let Some(context) = self.next_operation_context() {
                body.insert(
                    "operation_context".to_string(),
                    serde_json::to_value(&context)
                        .map_err(|error| ClientError::Decode(error.to_string()))?,
                );
            }
        }
        let path = format!(
            "/interrogative/{}/respond",
            encode_segment(interrogative_id)
        );
        self.post_value(&path, Some(&Value::Object(body))).await
    }

    pub async fn set_facet(&self, facet: &str) -> Result<Value, ClientError> {
        self.post_value("/facet", Some(&json!({ "facet": facet })))
            .await
    }

    pub async fn set_model(
        &self,
        model: &str,
        reasoning_effort: Option<&str>,
    ) -> Result<Value, ClientError> {
        let mut body = Map::new();
        body.insert("model".to_string(), Value::String(model.to_string()));
        if let Some(effort) = reasoning_effort {
            body.insert(
                "reasoning_effort".to_string(),
                Value::String(effort.to_string()),
            );
        }
        self.post_value("/model", Some(&Value::Object(body))).await
    }

    pub async fn set_model_option(&self, key: &str, value: Value) -> Result<Value, ClientError> {
        let body = json!({ "type": "set", "key": key, "value": value });
        self.post_value("/model/options", Some(&body)).await
    }

    pub async fn set_model_options(&self, mutation: &Value) -> Result<Value, ClientError> {
        self.post_value("/model/options", Some(mutation)).await
    }

    pub async fn get_permission_monitor(&self) -> Result<String, ClientError> {
        let value = self.get_value("/permission-monitor", &Vec::new()).await?;
        Ok(permission_monitor_label(
            value.get("monitor").unwrap_or(&Value::Null),
        ))
    }

    pub async fn set_permission_monitor(&self, mode: &str) -> Result<Value, ClientError> {
        self.post_value("/permission-monitor", Some(&json!({ "mode": mode })))
            .await
    }

    pub async fn set_client_context(&self) -> Result<pt_wire::ClientContextResponse, ClientError> {
        let request = pt_wire::ClientContextRequest {
            harness_type: Some("polytome".into()),
            orchestrators: None,
        };
        let response = self
            .post_value("/client-context", Some(&json!(request)))
            .await?;
        decode_payload("/client-context", &response)
    }

    pub async fn set_title(&self, title: Option<&str>) -> Result<Value, ClientError> {
        self.post_value(
            "/title",
            Some(&json!({ "title": title.unwrap_or_default() })),
        )
        .await
    }

    pub async fn toggle_star(&self) -> Result<ToggleStarResponse, ClientError> {
        let value = self.post_value("/session/star", None).await?;
        Ok(ToggleStarResponse {
            starred: value
                .get("starred")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    pub async fn clear_context(&self) -> Result<Value, ClientError> {
        self.post_value("/clear", None).await
    }

    pub async fn compact_context(
        &self,
        instructions: Option<&str>,
    ) -> Result<CompactContextResponse, ClientError> {
        let body = match instructions {
            Some(instructions) => json!({ "guidance": instructions }),
            None => json!({}),
        };
        let value = self.post_value("/compact", Some(&body)).await?;
        decode_compact_context_response(value)
    }

    pub async fn cancel_compact(&self, compaction_id: &str) -> Result<Value, ClientError> {
        let path = format!("/compact/{}/cancel", encode_segment(compaction_id));
        self.post_value(&path, None).await
    }

    pub async fn rewind(
        &self,
        target_id: Option<&str>,
        to_message_index: Option<u32>,
        domains: Option<Vec<String>>,
        reask_question_call_id: Option<&str>,
    ) -> Result<Value, ClientError> {
        let mut effective_domains = match domains {
            Some(domains) if !domains.is_empty() => domains,
            _ => vec!["conversation".to_string(), "todos".to_string()],
        };
        if reask_question_call_id.is_some()
            && !effective_domains
                .iter()
                .any(|domain| domain == "conversation")
        {
            effective_domains.insert(0, "conversation".to_string());
        }
        let mut body = Map::new();
        body.insert(
            "domains".to_string(),
            Value::Array(effective_domains.into_iter().map(Value::String).collect()),
        );
        if let Some(target_id) = target_id {
            body.insert(
                "to_prompt_id".to_string(),
                Value::String(target_id.to_string()),
            );
        }
        if let Some(index) = to_message_index {
            body.insert("to_message_index".to_string(), json!(index));
        }
        if let Some(call_id) = reask_question_call_id {
            body.insert(
                "reask_question".to_string(),
                json!({ "call_id": call_id }),
            );
        }
        self.post_value("/rewind", Some(&Value::Object(body)))
            .await
    }

    pub async fn get_goal(&self) -> Result<GoalStatusResponse, ClientError> {
        let bytes = self.bytes(Method::GET, "/goal", &Vec::new(), None).await?;
        decode_json(&bytes)
    }

    pub async fn set_goal(&self, summary: &str) -> Result<Value, ClientError> {
        self.post_value("/goal", Some(&json!({ "summary": summary })))
            .await
    }

    pub async fn pause_goal(&self) -> Result<Value, ClientError> {
        self.post_value("/goal/pause", None).await
    }

    pub async fn resume_goal(&self) -> Result<Value, ClientError> {
        self.post_value("/goal/resume", None).await
    }

    pub async fn clear_goal(&self) -> Result<Value, ClientError> {
        self.post_value("/goal/clear", None).await
    }

    pub async fn get_notification_autodrain(&self) -> Result<SetAutodrainResponse, ClientError> {
        let value = self.get_value("/notification-autodrain", &Vec::new()).await?;
        Ok(SetAutodrainResponse {
            notification_autodrain: value
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    pub async fn set_notification_autodrain(
        &self,
        enabled: bool,
    ) -> Result<SetAutodrainResponse, ClientError> {
        let value = self
            .post_value(
                "/notification-autodrain",
                Some(&json!({ "enabled": enabled })),
            )
            .await?;
        Ok(SetAutodrainResponse {
            notification_autodrain: value
                .get("enabled")
                .and_then(Value::as_bool)
                .unwrap_or(enabled),
        })
    }

    pub async fn reload_daemon(&self) -> Result<Fetched<ReloadDaemonResponse>, ClientError> {
        let value = self.post_value("/reload", None).await?;
        parse_reload_response(
            &value,
            pt_wire::WireStreamKind::HttpResponse,
            "POST /reload",
            None,
        )
    }

    pub async fn reset_shell(&self) -> Result<Value, ClientError> {
        self.post_value("/reset-shell", None).await
    }

    pub async fn run_local_shell(
        &self,
        command: &str,
        shared_with_agent: bool,
    ) -> Result<LocalShellResponse, ClientError> {
        let value = self
            .post_value(
                "/local-shell",
                Some(&json!({
                    "command": command,
                    "shared_with_agent": shared_with_agent,
                })),
            )
            .await?;
        Ok(LocalShellResponse {
            command: value
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or(command)
                .to_string(),
            exit_code: value
                .get("exit_code")
                .and_then(Value::as_i64)
                .map(|code| code as i32),
            stdout: value
                .get("stdout")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            stderr: value
                .get("stderr")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            timed_out: value.get("timed_out").and_then(Value::as_bool),
        })
    }

    pub async fn local_shell(&self, command: &str) -> Result<LocalShellResponse, ClientError> {
        self.run_local_shell(command, true).await
    }

    pub async fn mcp_control(
        &self,
        server_name: &str,
        action: McpControlAction,
        callback_url: Option<&str>,
    ) -> Result<McpControlResponse, ClientError> {
        let server = encode_segment(server_name);
        let (path, body) = match action {
            McpControlAction::Enable => (format!("/mcp/{server}/enable"), None),
            McpControlAction::Disable => (format!("/mcp/{server}/disable"), None),
            McpControlAction::Reconnect => (format!("/mcp/{server}/reconnect"), None),
            McpControlAction::Disconnect => (format!("/mcp/{server}/disconnect"), None),
            McpControlAction::OauthStart => {
                let mut map = Map::new();
                if let Some(redirect_uri) = callback_url {
                    map.insert(
                        "redirect_uri".to_string(),
                        Value::String(redirect_uri.to_string()),
                    );
                }
                (
                    format!("/mcp/{server}/oauth/start"),
                    Some(Value::Object(map)),
                )
            }
            McpControlAction::OauthCallback => (
                format!("/mcp/{server}/oauth/callback"),
                Some(json!({ "redirect_url": callback_url.unwrap_or_default() })),
            ),
        };
        let value = self.post_value(&path, body.as_ref()).await?;
        match action {
            McpControlAction::OauthStart => {
                let local_callback = value
                    .get("local_callback")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                Ok(McpControlResponse {
                    server_name: server_name.to_string(),
                    state: "authorizing".to_string(),
                    enabled: true,
                    authorization_url: value
                        .get("authorization_url")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    requires_manual_callback_paste: Some(!local_callback),
                    catalog: None,
                })
            }
            McpControlAction::OauthCallback => {
                let available = value
                    .get("access_token_available")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                Ok(McpControlResponse {
                    server_name: server_name.to_string(),
                    state: if available {
                        "connected".to_string()
                    } else {
                        "disconnected".to_string()
                    },
                    enabled: available,
                    authorization_url: None,
                    requires_manual_callback_paste: None,
                    catalog: None,
                })
            }
            _ => {
                let fallback_state = match action {
                    McpControlAction::Enable | McpControlAction::Reconnect => "connected",
                    McpControlAction::Disable => "disabled",
                    McpControlAction::Disconnect => "disconnected",
                    _ => "unknown",
                };
                let state = value
                    .get("status")
                    .or_else(|| value.get("state"))
                    .and_then(Value::as_str)
                    .unwrap_or(fallback_state)
                    .to_string();
                let enabled = value
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(state == "connected" || state == "enabled");
                Ok(McpControlResponse {
                    server_name: server_name.to_string(),
                    state,
                    enabled,
                    authorization_url: None,
                    requires_manual_callback_paste: None,
                    catalog: None,
                })
            }
        }
    }

    pub async fn delete_todo(&self, todo_id: &str) -> Result<Value, ClientError> {
        let path = format!("/todos/{}", encode_segment(todo_id));
        self.value(Method::DELETE, &path, &Vec::new(), None).await
    }

    pub async fn cancel_job(&self, handle: &str) -> Result<Value, ClientError> {
        let path = format!("/job/{}/cancel", encode_segment(handle));
        self.post_value(&path, None).await
    }

    pub async fn submit_feedback_report(
        &self,
        message: &str,
        artifact_ids: &[String],
        images: &[Base64ImageInput],
    ) -> Result<SubmitFeedbackReportResponse, ClientError> {
        let _ = artifact_ids;
        let screenshots = images
            .iter()
            .enumerate()
            .map(|(index, image)| {
                json!({
                    "filename": format!("image-{index}.png"),
                    "content_type": image.media_type,
                    "data": image.data_base64,
                })
            })
            .collect::<Vec<_>>();
        let body = json!({
            "text": message,
            "daemon_log_selected": false,
            "diagnostics": [],
            "screenshots": screenshots,
        });
        let value = self.post_value("/feedback/report", Some(&body)).await?;
        let submitted = value
            .get("submitted")
            .and_then(Value::as_bool)
            .or_else(|| {
                value
                    .get("outcome")
                    .and_then(Value::as_str)
                    .map(|outcome| outcome == "submitted")
            })
            .unwrap_or(true);
        Ok(SubmitFeedbackReportResponse { submitted })
    }

    pub async fn terminate(&self) -> Result<Value, ClientError> {
        self.post_value("/terminate", None).await
    }

    // ------------------------------------------------------------------
    // SSE streams
    // ------------------------------------------------------------------

    async fn open_stream(&self, path: &str, query: &QueryPairs) -> Result<Response, ClientError> {
        let url = format!("{}{}", self.base_url, path);
        let mut request = self
            .http
            .request(Method::GET, url)
            .bearer_auth(self.token.expose())
            .header(reqwest::header::ACCEPT, "text/event-stream");
        if !query.is_empty() {
            request = request.query(query);
        }
        let timeout = self.stream_connect_timeout;
        tokio::time::timeout(timeout, async {
            let response = request.send().await.map_err(transport_error)?;
            Self::check(response).await
        })
        .await
        .map_err(|_| {
            ClientError::Transport(format!(
                "SSE stream connect timed out after {}ms: GET {}",
                timeout.as_millis(),
                path
            ))
        })?
    }

    pub async fn open_sync_event_stream(&self, after: &str) -> Result<SyncEventStream, ClientError> {
        let query = vec![("after".to_string(), after.to_string())];
        let response = self.open_stream("/events", &query).await?;
        Ok(SyncEventStream::new(response))
    }

    pub async fn open_daemon_event_stream(&self) -> Result<DaemonEventStream, ClientError> {
        let response = self.open_stream("/events", &Vec::new()).await?;
        Ok(DaemonEventStream::new(response))
    }
}

fn parse_health_value(value: &Value) -> Option<HealthResponse> {
    let session_id = value.get("session_id")?.as_str()?.to_string();
    let pid = value.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
    let port = value.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
    let project_path = value
        .get("project_path")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let parent_session_id = value.get("parent_session_id").and_then(|parent| {
        parent
            .as_str()
            .map(str::to_string)
            .or_else(|| {
                parent
                    .get("session_id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
    });
    let started_at = value
        .get("started_at")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let last_heartbeat_at = value
        .get("last_heartbeat_at")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| started_at.clone());
    Some(HealthResponse {
        session_id,
        pid,
        port,
        project_path,
        parent_session_id,
        process_start_token: value.get("process_start_token").and_then(Value::as_u64),
        session_title: value
            .get("session_title")
            .and_then(Value::as_str)
            .map(str::to_string),
        started_at,
        last_heartbeat_at,
    })
}

pub(crate) fn permission_monitor_label(monitor: &Value) -> String {
    if let Some(text) = monitor.as_str() {
        return text.to_string();
    }
    monitor
        .get("type")
        .and_then(Value::as_str)
        .or_else(|| monitor.get("mode").and_then(Value::as_str))
        .unwrap_or("unknown")
        .to_string()
}

fn format_wire_diagnostics(variant: &str, diagnostics: &[pt_wire::UnknownWireDiagnostic]) -> String {
    let details = diagnostics
        .iter()
        .map(|diag| {
            if !diag.unhandled_field_paths.is_empty() {
                format!(
                    "{}: {}",
                    diag.reason.as_str(),
                    diag.unhandled_field_paths.join(", ")
                )
            } else {
                diag.reason.as_str().to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    format!("strict wire violation in {variant} response: {details}")
}

fn decode_compact_context_response(value: Value) -> Result<CompactContextResponse, ClientError> {
    let Some(map) = value.as_object() else {
        return Err(ClientError::Decode(
            "invalid /compact response: expected JSON object".to_string(),
        ));
    };
    let has_compaction_id = map.contains_key("compaction_id");
    let has_queued = map.contains_key("queued");
    match (has_compaction_id, has_queued) {
        (true, true) => Err(ClientError::Decode(
            "ambiguous /compact response: contains both 'compaction_id' and 'queued'".to_string(),
        )),
        (true, false) => {
            let accepted: pt_wire::CompactAccepted =
                serde_json::from_value(value).map_err(|err| {
                    ClientError::Decode(format!("invalid CompactAccepted response: {err}"))
                })?;
            let diagnostics =
                accepted.collect_wire_diagnostics(pt_wire::WireStreamKind::HttpResponse, "", None);
            if !diagnostics.is_empty() {
                return Err(ClientError::Decode(format_wire_diagnostics(
                    "CompactAccepted",
                    &diagnostics,
                )));
            }
            Ok(CompactContextResponse {
                compaction_id: Some(accepted.compaction_id),
                queued: false,
                queued_compaction_id: None,
            })
        }
        (false, true) => {
            let queued: pt_wire::CompactQueued =
                serde_json::from_value(value).map_err(|err| {
                    ClientError::Decode(format!("invalid CompactQueued response: {err}"))
                })?;
            let diagnostics =
                queued.collect_wire_diagnostics(pt_wire::WireStreamKind::HttpResponse, "", None);
            if !diagnostics.is_empty() {
                return Err(ClientError::Decode(format_wire_diagnostics(
                    "CompactQueued",
                    &diagnostics,
                )));
            }
            Ok(CompactContextResponse {
                compaction_id: None,
                queued: queued.queued,
                queued_compaction_id: queued.queued_compaction_id,
            })
        }
        (false, false) => {
            let keys = map.keys().cloned().collect::<Vec<_>>().join(", ");
            Err(ClientError::Decode(format!(
                "unrecognized /compact response: expected CompactAccepted or CompactQueued (keys: [{keys}])"
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_compact_context_accepts_strict_accepted_variant() {
        let res = decode_compact_context_response(json!({
            "compaction_id": "cmp-123",
            "resulting_cursor": "cur-9",
            "target_revision": "rev-4",
        }))
        .expect("valid CompactAccepted should decode");
        assert_eq!(res.compaction_id.as_deref(), Some("cmp-123"));
        assert!(!res.queued);
        assert_eq!(res.queued_compaction_id, None);
    }

    #[test]
    fn decode_compact_context_accepts_strict_queued_variant() {
        let res = decode_compact_context_response(json!({
            "queued": true,
            "queued_compaction_id": "qcmp-456",
        }))
        .expect("valid CompactQueued should decode");
        assert_eq!(res.compaction_id, None);
        assert!(res.queued);
        assert_eq!(res.queued_compaction_id.as_deref(), Some("qcmp-456"));
    }

    #[test]
    fn decode_compact_context_rejects_unknown_fields_on_both_variants() {
        let err_accepted = decode_compact_context_response(json!({
            "compaction_id": "cmp-123",
            "unexpected_extra": 42,
        }))
        .expect_err("unknown fields on CompactAccepted must fail");
        assert!(
            matches!(err_accepted, ClientError::Decode(ref msg) if msg.contains("unexpected_extra")),
            "expected decode error mentioning unexpected_extra, got: {err_accepted:?}"
        );

        let err_queued = decode_compact_context_response(json!({
            "queued": true,
            "future_flag": "yes",
        }))
        .expect_err("unknown fields on CompactQueued must fail");
        assert!(
            matches!(err_queued, ClientError::Decode(ref msg) if msg.contains("future_flag")),
            "expected decode error mentioning future_flag, got: {err_queued:?}"
        );
    }

    #[test]
    fn decode_compact_context_rejects_ambiguous_payload() {
        let err = decode_compact_context_response(json!({
            "compaction_id": "cmp-123",
            "queued": true,
        }))
        .expect_err("ambiguous payload must fail");
        assert!(
            matches!(err, ClientError::Decode(ref msg) if msg.contains("ambiguous")),
            "expected ambiguous decode error, got: {err:?}"
        );
    }

    #[test]
    fn decode_compact_context_rejects_unrecognized_payloads() {
        for payload in [
            json!({}),
            json!({ "status": "ok" }),
            json!(null),
            json!(["unexpected"]),
        ] {
            let err = decode_compact_context_response(payload.clone())
                .expect_err("unrecognized payload must fail");
            assert!(
                matches!(err, ClientError::Decode(_)),
                "expected ClientError::Decode for {payload}, got: {err:?}"
            );
        }
    }

    #[test]
    fn decode_jobs_envelope_accepts_array_and_jobs_object() {
        let from_array = decode_jobs_envelope(json!([{ "handle": "j1", "status": "running" }]))
            .expect("array envelope should decode");
        assert_eq!(from_array.len(), 1);

        let from_object =
            decode_jobs_envelope(json!({ "jobs": [{ "handle": "j2", "status": "done" }] }))
                .expect("object envelope with jobs array should decode");
        assert_eq!(from_object.len(), 1);
    }

    #[test]
    fn decode_jobs_envelope_rejects_malformed_shapes() {
        for payload in [
            json!(null),
            json!(42),
            json!("jobs"),
            json!({}),
            json!({ "jobs": "not-an-array" }),
            json!({ "jobs": null }),
            json!({ "items": [] }),
        ] {
            let err = decode_jobs_envelope(payload.clone())
                .expect_err("malformed /jobs envelope must fail");
            assert!(
                matches!(err, ClientError::Decode(ref msg) if msg.contains("GET /jobs")),
                "expected ClientError::Decode mentioning GET /jobs for {payload}, got: {err:?}"
            );
        }
    }

    fn job_fixture(handle: &str, status: &str) -> Value {
        json!({"handle":handle,"status":{"status":status,"exit_code":0},"kind":"shell",
            "created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z","tool_name":"shell_exec"})
    }

    #[test]
    fn decode_jobs_list_accepts_valid_entries() {
        let jobs = decode_jobs_list(&[
            job_fixture("job-1", "running"),
            job_fixture("job-2", "starting"),
            job_fixture("job-3", "completed"),
        ])
        .expect("valid jobs should decode");
        assert_eq!(jobs.len(), 3);
        assert_eq!(jobs[0].handle, "job-1");
        assert_eq!(jobs[0].status, "running");
        assert_eq!(jobs[1].status, "starting");
        assert_eq!(jobs[2].status, "completed");
    }

    #[test]
    fn decode_jobs_list_rejects_invalid_entries_with_index() {
        let cases: Vec<(Vec<Value>, &str)> = vec![
            (vec![json!("not-an-object")], "GET /jobs[0]"),
            (
                vec![
                    job_fixture("ok-1", "running"),
                    json!({ "status": "running" }),
                ],
                "GET /jobs[1]",
            ),
            (
                vec![json!({ "handle": "   ", "status": "running" })],
                "GET /jobs[0]",
            ),
            (
                vec![json!({ "handle": "j1" })],
                "GET /jobs[0]",
            ),
            (
                vec![json!({ "handle": "j1", "status": "" })],
                "GET /jobs[0]",
            ),
            (
                vec![json!({ "handle": "j1", "status": { "exit_code": 0 } })],
                "GET /jobs[0]",
            ),
            (
                vec![json!({ "handle": "j1", "status": 123 })],
                "GET /jobs[0]",
            ),
        ];
        for (raw, expected_prefix) in cases {
            let err = decode_jobs_list(&raw).expect_err("invalid job entry must fail");
            assert!(
                matches!(err, ClientError::Decode(ref msg) if msg.contains(expected_prefix)),
                "expected decode error containing {expected_prefix}, got: {err:?}"
            );
        }
    }

    #[test]
    fn decode_jobs_fetched_collects_unknown_envelope_and_item_fields() {
        let payload = serde_json::to_vec(&json!({
            "jobs": [
                {
                    "handle": "job-1",
                    "status": {
                        "status": "running",
                        "exit_code": 0,
                        "extra_status": true
                    },
                    "kind": "shell",
                    "created_at":"2026-01-01T00:00:00Z",
                    "updated_at":"2026-01-01T00:00:00Z",
                    "tool_name":"shell_exec",
                    "parent": {
                        "type": "subagent",
                        "handle": "parent-1",
                        "extra_parent": "abc"
                    },
                    "priority": "high"
                }
            ],
            "envelope_extra": { "nested": 42 }
        }))
        .unwrap();

        let fetched = decode_jobs_fetched(&payload).expect("valid jobs with unknown fields");
        assert_eq!(fetched.value.len(), 1);
        assert_eq!(fetched.value[0].handle, "job-1");
        assert_eq!(fetched.value[0].parent_handle.as_deref(), Some("parent-1"));
        assert_eq!(fetched.diagnostics.len(), 1);
        let diag = &fetched.diagnostics[0];
        assert_eq!(diag.stream, pt_wire::WireStreamKind::HttpResponse);
        assert_eq!(diag.reason, pt_wire::UnknownWireReason::UnhandledFields);
        assert_eq!(diag.wire_type.as_deref(), Some("jobs"));
        assert!(diag.unhandled_field_paths.contains(&"envelope_extra".to_string()));
        assert!(diag.unhandled_field_paths.contains(&"envelope_extra.nested".to_string()));
        assert!(diag.unhandled_field_paths.contains(&"jobs[0].priority".to_string()));
        assert!(diag.unhandled_field_paths.contains(&"jobs[0].status.extra_status".to_string()));
        assert!(diag.unhandled_field_paths.contains(&"jobs[0].parent.extra_parent".to_string()));
    }

    #[test]
    fn m7_decode_jobs_fetched_accepts_full_0106_job_snapshot_without_unknowns() {
        let payload = serde_json::to_vec(&json!({
            "jobs": [
                {
                    "handle": "sub-job-1",
                    "tool_name": "subagent_spawn",
                    "kind": "subagent",
                    "status": { "status": "running" },
                    "created_at": "2026-12-24T00:00:00Z",
                    "updated_at": "2026-12-24T00:00:05Z",
                    "started_at": "2026-12-24T00:00:01Z",
                    "ended_at": null,
                    "first_turn_started_at": "2026-12-24T00:00:02Z",
                    "last_activity_at": "2026-12-24T00:00:05Z",
                    "first_chunk_pending": false,
                    "stalled": false,
                    "expiring": false,
                    "model": "anthropic/claude-sonnet-4-5",
                    "model_group": "coding",
                    "model_selection": "anthropic/claude-sonnet-4-5(high)",
                    "reasoning_effort": "high",
                    "provider_attempt": 1,
                    "subagent_handle": "worker:1",
                    "subagent_type": "coder",
                    "subagent_activity": "editing files",
                    "subagent_progress": "- [x] read\n- [ ] edit",
                    "subagent_progress_header": "- [ ] edit",
                    "current_tool": {
                        "tool_name": "file_edit_search_replace",
                        "started_at": "2026-12-24T00:00:04Z",
                        "brief": "crates/pt-client/src/client.rs"
                    },
                    "parent": {
                        "type": "subagent",
                        "handle": "worker:root"
                    },
                    "service_state": {
                        "type": "restarting",
                        "attempt": 1,
                        "max": 3
                    },
                    "retry_wait": {
                        "attempt": 1,
                        "max_retries": 3,
                        "delay_ms": 500,
                        "error_type": "rate_limit",
                        "error_summary": "429"
                    },
                    "output_channels": [
                        {
                            "channel": "stdout",
                            "available": true,
                            "bytes": 128,
                            "path": "/tmp/out.log",
                            "tail": "ok"
                        },
                        {
                            "channel": "stderr",
                            "available": true,
                            "bytes": 0
                        }
                    ],
                    "copy_url": "http://127.0.0.1:3000"
                }
            ]
        }))
        .unwrap();

        let fetched = decode_jobs_fetched(&payload).expect("full 0.10.6 JobSnapshot must decode");
        assert_eq!(fetched.value.len(), 1);
        assert_eq!(fetched.value[0].handle, "sub-job-1");
        assert_eq!(fetched.value[0].parent_handle.as_deref(), Some("worker:root"));
        assert!(
            fetched.diagnostics.is_empty(),
            "valid 0.10.6 JobSnapshot fields must produce zero diagnostics, got: {:?}",
            fetched.diagnostics
        );
    }

    #[test]
    fn l1_checked_page_end_rejects_inconsistent_and_non_progressing_pages() {
        assert_eq!(checked_page_end(0, 0, 10, 20).unwrap(), 10);
        assert_eq!(checked_page_end(20, 20, 0, 20).unwrap(), 20);
        assert!(checked_page_end(0, 5, 10, 20).is_err(), "offset mismatch");
        assert!(checked_page_end(0, 0, 0, 20).is_err(), "non-progressing page");
        assert!(checked_page_end(15, 15, 10, 20).is_err(), "end exceeds total");
        assert!(checked_page_end(u64::MAX, u64::MAX, 1, u64::MAX).is_err(), "overflow");
    }

    #[tokio::test]
    async fn client_context_sets_only_the_harness() {
        let sim = pt_sim::SimDaemon::start(pt_sim::SimConfig::default())
            .await
            .unwrap();
        let client = DaemonClient::new(sim.base_url(), ZeroizingToken::new(sim.token().to_owned()));
        let context = client.set_client_context().await.unwrap();
        assert_eq!(context.harness_type, "polytome");
        assert_eq!(
            sim.controller().client_context_requests(),
            vec![json!({"harness_type": "polytome"})]
        );
    }

    async fn spawn_single_response_http_server(
        status_line: &'static str,
        body: &'static str,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test listener");
        let addr = listener.local_addr().expect("listener addr");
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = stream.read(&mut buf).await;
                    let response = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn mcp_control_propagates_http_and_transport_errors_instead_of_synthesizing_success() {
        let (base_url, server) = spawn_single_response_http_server(
            "500 Internal Server Error",
            r#"{"code":"mcp_disable_failed","message":"server refused disable"}"#,
        )
        .await;
        let client = DaemonClient::new(base_url, ZeroizingToken::new("test-token".to_string()));

        for action in [
            McpControlAction::Enable,
            McpControlAction::Disable,
            McpControlAction::Reconnect,
            McpControlAction::Disconnect,
            McpControlAction::OauthStart,
            McpControlAction::OauthCallback,
        ] {
            let err = client
                .mcp_control("github", action, Some("http://127.0.0.1/callback"))
                .await
                .expect_err("HTTP 500 on MCP control must return Err, not synthesized success");
            match err {
                ClientError::Http {
                    status,
                    code,
                    message,
                    ..
                } => {
                    assert_eq!(status, 500);
                    assert_eq!(code, "mcp_disable_failed");
                    assert_eq!(message, "server refused disable");
                }
                other => panic!("expected ClientError::Http, got {other:?}"),
            }
        }
        server.abort();

        // Transport error (closed port) must also propagate as Err(ClientError::Transport(_)).
        let closed_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind closed listener");
        let closed_addr = closed_listener.local_addr().expect("closed addr");
        drop(closed_listener);
        let dead_client = DaemonClient::new(
            format!("http://{closed_addr}"),
            ZeroizingToken::new("test-token".to_string()),
        );
        let err = dead_client
            .mcp_control("github", McpControlAction::Disable, None)
            .await
            .expect_err("transport error on MCP control must return Err");
        assert!(
            matches!(err, ClientError::Transport(_)),
            "expected ClientError::Transport, got {err:?}"
        );

        // Successful 200 JSON response continues to parse normally.
        let (ok_url, ok_server) = spawn_single_response_http_server(
            "200 OK",
            r#"{"status":"disabled","enabled":false}"#,
        )
        .await;
        let ok_client = DaemonClient::new(ok_url, ZeroizingToken::new("test-token".to_string()));
        let res = ok_client
            .mcp_control("github", McpControlAction::Disable, None)
            .await
            .expect("HTTP 200 disable should succeed");
        assert_eq!(res.server_name, "github");
        assert_eq!(res.state, "disabled");
        assert!(!res.enabled);
        ok_server.abort();
    }

    #[test]
    fn r79_6_decode_job_detail_fetched_decodes_valid_root_and_children_with_diagnostics() {
        let payload = serde_json::to_vec(&json!({
            "handle": "job-root",
            "tool_name": "subagent_spawn",
            "kind": "subagent",
            "status": {
                "status": "failed",
                "exit_code": 2,
                "error": "boom",
                "extra_status": true
            },
            "created_at": "2026-12-24T00:00:00Z",
            "updated_at": "2026-12-24T00:00:05Z",
            "cwd": "/tmp/work",
            "extra_root": "unexpected",
            "children": [
                {
                    "handle": "job-child-1",
                    "tool_name": "shell_exec",
                    "kind": "shell",
                    "status": { "status": "completed", "exit_code": 0 },
                    "created_at": "2026-12-24T00:00:01Z",
                    "updated_at": "2026-12-24T00:00:03Z",
                    "command_line": "echo hi",
                    "extra_child": 42
                }
            ]
        }))
        .unwrap();

        let fetched = decode_job_detail_fetched(&payload).expect("valid job detail must decode");
        assert_eq!(fetched.value.job.handle, "job-root");
        assert_eq!(fetched.value.job.status, "failed");
        assert_eq!(fetched.value.cwd.as_deref(), Some("/tmp/work"));
        assert_eq!(fetched.value.exit_code, Some(2));
        assert_eq!(fetched.value.outcome.as_deref(), Some("failed"));
        assert_eq!(fetched.value.error.as_deref(), Some("boom"));
        assert_eq!(fetched.value.children.len(), 1);
        assert_eq!(fetched.value.children[0].handle, "job-child-1");
        assert_eq!(fetched.value.children[0].label, "echo hi");

        assert_eq!(fetched.diagnostics.len(), 1);
        let diag = &fetched.diagnostics[0];
        assert_eq!(diag.wire_type.as_deref(), Some("job_detail"));
        assert!(diag.unhandled_field_paths.contains(&"extra_root".to_string()));
        assert!(diag.unhandled_field_paths.contains(&"status.extra_status".to_string()));
        assert!(diag.unhandled_field_paths.contains(&"children[0].extra_child".to_string()));
        assert!(!diag.unhandled_field_paths.contains(&"cwd".to_string()));
        assert!(!diag.unhandled_field_paths.contains(&"children".to_string()));
    }

    #[test]
    fn r79_6_decode_job_detail_fetched_rejects_malformed_root_without_fabricating_summary() {
        let bad_payloads = [
            // Missing required fields (tool_name, created_at, updated_at)
            json!({
                "handle": "job-1",
                "kind": "shell",
                "status": { "status": "running" }
            }),
            // Empty handle
            json!({
                "handle": "   ",
                "tool_name": "shell_exec",
                "kind": "shell",
                "status": { "status": "running" },
                "created_at": "2026-12-24T00:00:00Z",
                "updated_at": "2026-12-24T00:00:00Z"
            }),
            // Legacy string status instead of typed JobStatus object
            json!({
                "handle": "job-1",
                "tool_name": "shell_exec",
                "kind": "shell",
                "status": "running",
                "created_at": "2026-12-24T00:00:00Z",
                "updated_at": "2026-12-24T00:00:00Z"
            }),
            // Empty status.status
            json!({
                "handle": "job-1",
                "tool_name": "shell_exec",
                "kind": "shell",
                "status": { "status": "" },
                "created_at": "2026-12-24T00:00:00Z",
                "updated_at": "2026-12-24T00:00:00Z"
            }),
        ];

        for payload in bad_payloads {
            let bytes = serde_json::to_vec(&payload).unwrap();
            let err = decode_job_detail_fetched(&bytes)
                .expect_err("malformed root job detail must fail instead of fabricating summary");
            assert!(
                matches!(err, ClientError::Decode(_)),
                "expected ClientError::Decode, got {err:?}"
            );
        }
    }

    #[test]
    fn r79_6_decode_job_detail_fetched_rejects_malformed_children_instead_of_dropping() {
        let non_array_children = serde_json::to_vec(&json!({
            "handle": "job-root",
            "tool_name": "subagent_spawn",
            "kind": "subagent",
            "status": { "status": "running" },
            "created_at": "2026-12-24T00:00:00Z",
            "updated_at": "2026-12-24T00:00:00Z",
            "children": "not-an-array"
        }))
        .unwrap();
        assert!(matches!(
            decode_job_detail_fetched(&non_array_children),
            Err(ClientError::Decode(_))
        ));

        let malformed_child = serde_json::to_vec(&json!({
            "handle": "job-root",
            "tool_name": "subagent_spawn",
            "kind": "subagent",
            "status": { "status": "running" },
            "created_at": "2026-12-24T00:00:00Z",
            "updated_at": "2026-12-24T00:00:00Z",
            "children": [
                {
                    "handle": "job-child-ok",
                    "tool_name": "shell_exec",
                    "kind": "shell",
                    "status": { "status": "completed" },
                    "created_at": "2026-12-24T00:00:00Z",
                    "updated_at": "2026-12-24T00:00:01Z"
                },
                {
                    "handle": "job-child-bad",
                    "kind": "shell",
                    "status": { "status": "running" }
                }
            ]
        }))
        .unwrap();
        let err = decode_job_detail_fetched(&malformed_child)
            .expect_err("malformed child must fail instead of being silently dropped");
        assert!(
            matches!(err, ClientError::Decode(ref msg) if msg.contains("children[1]")),
            "expected Decode error referencing children[1], got {err:?}"
        );
    }
}
