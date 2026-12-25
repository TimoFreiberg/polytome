use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pt_core::{RpcError, UpdateStateSnapshot, UpdateStatus};
use tauri_plugin_updater::{Update, UpdaterExt};

const INITIAL_BACKGROUND_CHECK_DELAY: Duration = Duration::from_secs(10);
const PERIODIC_BACKGROUND_CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const PROGRESS_EMIT_BYTE_STEP: u64 = 128 * 1024;

pub fn embedded_commit_sha() -> Option<String> {
    option_env!("POLYTOME_GIT_SHA")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn is_truthy_env(val: &str) -> bool {
    matches!(
        val.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

pub fn updater_disabled_by_env() -> bool {
    if option_env!("POLYTOME_DISABLE_UPDATER").is_some_and(is_truthy_env) {
        return true;
    }
    std::env::var("POLYTOME_DISABLE_UPDATER")
        .ok()
        .is_some_and(|v| is_truthy_env(&v))
}

/// Extracts the enclosing `.app` bundle path when `exe` is inside `<bundle>.app/Contents/MacOS/<bin>`.
pub fn detect_bundle_path_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let bundle_name = bundle_dir.file_name()?.to_str()?;
    if !bundle_name.ends_with(".app") {
        return None;
    }
    Some(bundle_dir.to_path_buf())
}

pub fn evaluate_updater_availability(
    is_debug: bool,
    disable_flag: bool,
    exe_path: Option<&Path>,
) -> Result<PathBuf, String> {
    if is_debug || disable_flag {
        return Err("development build".to_string());
    }
    let Some(exe) = exe_path else {
        return Err("not running from an app bundle".to_string());
    };
    detect_bundle_path_from_exe(exe).ok_or_else(|| "not running from an app bundle".to_string())
}

pub fn compute_progress_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    let pct = downloaded.saturating_mul(100) / total;
    Some(pct.min(100) as u8)
}

/// Arguments for `open` on macOS to launch the updated bundle in the foreground (no `-g`).
pub fn relaunch_command_args(bundle_path: &Path) -> Vec<OsString> {
    vec![OsString::from("-n"), bundle_path.as_os_str().to_os_string()]
}

#[cfg(target_os = "macos")]
pub fn spawn_relaunch_app(bundle_path: &Path) -> std::io::Result<std::process::Child> {
    Command::new("open")
        .args(relaunch_command_args(bundle_path))
        .spawn()
}

#[cfg(not(target_os = "macos"))]
pub fn spawn_relaunch_app(_bundle_path: &Path) -> std::io::Result<std::process::Child> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "relaunch is only supported on macOS",
    ))
}

fn updater_rpc_error(code: &str, message: impl Into<String>) -> RpcError {
    RpcError {
        code: code.to_string(),
        message: message.into(),
        http_status: None,
        retryable: Some(true),
        raw: None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallExitAction {
    /// No bundle swap is in progress; proceed with normal quit/exit handling.
    ProceedNormalExit,
    /// Bundle swap is in progress; defer ordinary exit until installation completes.
    DeferUntilInstallFinishes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallFinishAction {
    /// Installation succeeded; execute one coordinated exit and relaunch the updated bundle.
    Relaunch(PathBuf),
    /// Installation failed and an ordinary quit was deferred while installing; exit normally now.
    CompleteDeferredExit,
    /// Installation failed and no quit was requested; stay running with the error state visible.
    StayRunning,
}

#[derive(Debug, Default)]
struct CriticalSectionState {
    install_in_progress: bool,
    deferred_exit_requested: bool,
    exit_committed: bool,
}

/// Coordinates the bundle-swap critical section so ordinary quit/exit requests never interrupt
/// `update.install(bytes)` mid-swap.
#[derive(Debug, Default)]
pub struct InstallCriticalSection {
    state: Mutex<CriticalSectionState>,
}

impl InstallCriticalSection {
    pub fn new() -> Self {
        Self::default()
    }

    /// Attempts to enter the bundle-swap critical section. Returns `false` if a quit/exit has
    /// already been committed, preventing a late install from racing a queued shutdown.
    pub fn enter_install(&self) -> bool {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.exit_committed {
            return false;
        }
        guard.install_in_progress = true;
        guard.deferred_exit_requested = false;
        true
    }

    pub fn is_install_in_progress(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .install_in_progress
    }

    pub fn is_exit_committed(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .exit_committed
    }

    /// Checks whether an incoming quit request must be deferred because a bundle swap is active,
    /// without committing exit (used before user confirmation completes).
    pub fn try_defer_exit(&self) -> InstallExitAction {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.install_in_progress {
            guard.deferred_exit_requested = true;
            InstallExitAction::DeferUntilInstallFinishes
        } else {
            InstallExitAction::ProceedNormalExit
        }
    }

    /// Atomically commits normal exit if no bundle swap is in progress, or defers exit until the
    /// active installation finishes. Once committed, `enter_install` will reject new swaps.
    pub fn try_commit_exit(&self) -> InstallExitAction {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.install_in_progress {
            guard.deferred_exit_requested = true;
            InstallExitAction::DeferUntilInstallFinishes
        } else {
            guard.exit_committed = true;
            InstallExitAction::ProceedNormalExit
        }
    }

    pub fn finish_install_success(&self, bundle_path: PathBuf) -> InstallFinishAction {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.install_in_progress = false;
        guard.deferred_exit_requested = false;
        guard.exit_committed = true;
        InstallFinishAction::Relaunch(bundle_path)
    }

    pub fn finish_install_failure(&self) -> InstallFinishAction {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.install_in_progress = false;
        let deferred = std::mem::take(&mut guard.deferred_exit_requested);
        if deferred {
            guard.exit_committed = true;
            InstallFinishAction::CompleteDeferredExit
        } else {
            InstallFinishAction::StayRunning
        }
    }
}

/// Pure, runtime-independent updater state machine for unit testing and `UpdaterService`.
#[derive(Debug)]
pub struct UpdaterStateMachine {
    snapshot: UpdateStateSnapshot,
    bundle_path: Option<PathBuf>,
    check_in_flight: bool,
    check_generation: u64,
    active_check_gen: Option<u64>,
    install_in_flight: bool,
    ready_to_install: bool,
    last_emitted_percent: Option<u8>,
    last_emitted_bytes: u64,
}

impl UpdaterStateMachine {
    pub fn new(
        current_version: String,
        commit_sha: Option<String>,
        availability: Result<PathBuf, String>,
    ) -> Self {
        let (status, disabled_reason, bundle_path) = match availability {
            Ok(bundle) => (UpdateStatus::Idle, None, Some(bundle)),
            Err(reason) => (UpdateStatus::Disabled, Some(reason), None),
        };
        Self {
            snapshot: UpdateStateSnapshot {
                state_revision: 1,
                current_version,
                commit_sha,
                status,
                disabled_reason,
                target_version: None,
                progress_percent: None,
                downloaded_bytes: None,
                total_bytes: None,
                error: None,
            },
            bundle_path,
            check_in_flight: false,
            check_generation: 0,
            active_check_gen: None,
            install_in_flight: false,
            ready_to_install: false,
            last_emitted_percent: None,
            last_emitted_bytes: 0,
        }
    }

    fn bump_revision(&mut self) {
        self.snapshot.state_revision = self.snapshot.state_revision.saturating_add(1);
    }

    pub fn snapshot(&self) -> UpdateStateSnapshot {
        self.snapshot.clone()
    }

    pub fn is_enabled(&self) -> bool {
        self.bundle_path.is_some()
    }

    pub fn bundle_path(&self) -> Option<PathBuf> {
        self.bundle_path.clone()
    }

    /// Attempts to transition into `Checking`. Returns `Some((check_gen, snapshot))` if the caller
    /// should perform the check, or `None` if disabled or another check/install is already in progress.
    pub fn begin_check(&mut self, quiet: bool) -> Option<(u64, UpdateStateSnapshot)> {
        if !self.is_enabled() || self.check_in_flight || self.install_in_flight {
            return None;
        }
        self.check_in_flight = true;
        self.check_generation = self.check_generation.saturating_add(1);
        let check_gen = self.check_generation;
        self.active_check_gen = Some(check_gen);
        if !quiet {
            self.snapshot.status = UpdateStatus::Checking;
            self.snapshot.error = None;
            self.snapshot.progress_percent = None;
            self.snapshot.downloaded_bytes = None;
            self.snapshot.total_bytes = None;
            self.bump_revision();
        }
        Some((check_gen, self.snapshot.clone()))
    }

    /// Completes a check that found an update. Returns `None` if the check was superseded by an
    /// active installation or a newer operation.
    pub fn finish_check_available(
        &mut self,
        check_gen: u64,
        target_version: String,
    ) -> Option<UpdateStateSnapshot> {
        if self.install_in_flight || self.active_check_gen != Some(check_gen) {
            return None;
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        self.snapshot.status = UpdateStatus::Available;
        self.snapshot.target_version = Some(target_version);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    /// Completes a check that found no update. Returns `None` if the check was superseded by an
    /// active installation or a newer operation.
    pub fn finish_check_up_to_date(&mut self, check_gen: u64) -> Option<UpdateStateSnapshot> {
        if self.install_in_flight || self.active_check_gen != Some(check_gen) {
            return None;
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        self.snapshot.status = UpdateStatus::Idle;
        self.snapshot.target_version = None;
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    /// Completes a failed check. Quiet background checks do not surface transient network errors
    /// into the visible UI state. Superseded checks are discarded.
    pub fn finish_check_error(
        &mut self,
        check_gen: u64,
        quiet: bool,
        message: String,
    ) -> Option<UpdateStateSnapshot> {
        if self.install_in_flight || self.active_check_gen != Some(check_gen) {
            return None;
        }
        self.check_in_flight = false;
        self.active_check_gen = None;
        if quiet {
            return None;
        }
        self.snapshot.status = UpdateStatus::Error;
        self.snapshot.error = Some(message);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    /// Attempts to transition into `Downloading`. Invalidates any in-flight check so its late
    /// completion cannot overwrite active installation state.
    pub fn begin_install(&mut self) -> Result<Option<UpdateStateSnapshot>, RpcError> {
        if !self.is_enabled() {
            return Err(updater_rpc_error(
                "updater_disabled",
                "Updates are disabled in this build.",
            ));
        }
        if self.install_in_flight {
            return Ok(None);
        }
        // Invalidate any in-flight check so its completion is discarded.
        self.check_in_flight = false;
        self.active_check_gen = None;
        self.check_generation = self.check_generation.saturating_add(1);

        self.install_in_flight = true;
        self.ready_to_install = false;
        self.last_emitted_percent = Some(0);
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Downloading;
        self.snapshot.progress_percent = Some(0);
        self.snapshot.downloaded_bytes = Some(0);
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Ok(Some(self.snapshot.clone()))
    }

    /// Records download progress. Returns `Some(snapshot)` when progress should be emitted.
    pub fn record_download_progress(
        &mut self,
        downloaded: u64,
        total: Option<u64>,
    ) -> Option<UpdateStateSnapshot> {
        if !self.install_in_flight
            || self.ready_to_install
            || self.snapshot.status != UpdateStatus::Downloading
        {
            return None;
        }
        let pct = compute_progress_percent(downloaded, total);
        self.snapshot.downloaded_bytes = Some(downloaded);
        self.snapshot.total_bytes = total;
        self.snapshot.progress_percent = pct;

        let percent_changed = pct != self.last_emitted_percent;
        let bytes_stepped =
            downloaded.saturating_sub(self.last_emitted_bytes) >= PROGRESS_EMIT_BYTE_STEP;
        if percent_changed || bytes_stepped {
            self.last_emitted_percent = pct;
            self.last_emitted_bytes = downloaded;
            self.bump_revision();
            return Some(self.snapshot.clone());
        }
        None
    }

    /// Transitions from `Downloading` into `ReadyToInstall`, awaiting the renderer's final
    /// persistence drain before committing the bundle swap.
    pub fn enter_ready_to_install(&mut self) -> Option<UpdateStateSnapshot> {
        if !self.install_in_flight || self.snapshot.status != UpdateStatus::Downloading {
            return None;
        }
        self.ready_to_install = true;
        self.snapshot.status = UpdateStatus::ReadyToInstall;
        self.snapshot.progress_percent = Some(100);
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    /// Transitions from `ReadyToInstall` into `Installing` once the renderer has drained
    /// persistence and blocked further edits.
    pub fn begin_commit_install(&mut self) -> Result<Option<UpdateStateSnapshot>, RpcError> {
        if !self.is_enabled() {
            return Err(updater_rpc_error(
                "updater_disabled",
                "Updates are disabled in this build.",
            ));
        }
        if self.snapshot.status == UpdateStatus::Installing {
            return Ok(None);
        }
        if !self.ready_to_install || self.snapshot.status != UpdateStatus::ReadyToInstall {
            return Err(updater_rpc_error(
                "update_not_ready",
                "No downloaded update is ready to install.",
            ));
        }
        self.ready_to_install = false;
        self.snapshot.status = UpdateStatus::Installing;
        self.snapshot.progress_percent = Some(100);
        self.snapshot.error = None;
        self.bump_revision();
        Ok(Some(self.snapshot.clone()))
    }

    /// Aborts a staged `ReadyToInstall` update (for example when the final persistence drain fails)
    /// and returns cleanly to a retryable `Available` (or `Idle`) state.
    pub fn abort_ready_install(&mut self) -> Option<UpdateStateSnapshot> {
        if !self.ready_to_install || self.snapshot.status != UpdateStatus::ReadyToInstall {
            return None;
        }
        self.install_in_flight = false;
        self.ready_to_install = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = if self.snapshot.target_version.is_some() {
            UpdateStatus::Available
        } else {
            UpdateStatus::Idle
        };
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        Some(self.snapshot.clone())
    }

    pub fn fail_install(&mut self, message: String) -> UpdateStateSnapshot {
        self.install_in_flight = false;
        self.ready_to_install = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Error;
        self.snapshot.error = Some(message);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.bump_revision();
        self.snapshot.clone()
    }

    pub fn cancel_install_no_update(&mut self) -> UpdateStateSnapshot {
        self.install_in_flight = false;
        self.ready_to_install = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Idle;
        self.snapshot.target_version = None;
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.bump_revision();
        self.snapshot.clone()
    }
}

struct StagedInstall {
    update: Update,
    bytes: Vec<u8>,
    bundle_path: PathBuf,
}

struct UpdaterServiceInner {
    machine: UpdaterStateMachine,
    pending_update: Option<Update>,
    staged_install: Option<StagedInstall>,
}

pub struct UpdaterService<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    inner: Mutex<UpdaterServiceInner>,
    install_critical_section: Arc<InstallCriticalSection>,
    emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
    on_commit_restart: Arc<dyn Fn(PathBuf) + Send + Sync>,
    on_deferred_exit: Arc<dyn Fn() + Send + Sync>,
}

impl<R: tauri::Runtime> UpdaterService<R> {
    pub fn new(
        app: tauri::AppHandle<R>,
        install_critical_section: Arc<InstallCriticalSection>,
        emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
        on_commit_restart: Arc<dyn Fn(PathBuf) + Send + Sync>,
        on_deferred_exit: Arc<dyn Fn() + Send + Sync>,
    ) -> Arc<Self> {
        let current_version = app.package_info().version.to_string();
        let commit_sha = embedded_commit_sha();
        let exe_path = std::env::current_exe().ok();
        let availability = evaluate_updater_availability(
            cfg!(debug_assertions),
            updater_disabled_by_env(),
            exe_path.as_deref(),
        );
        Arc::new(Self {
            app,
            inner: Mutex::new(UpdaterServiceInner {
                machine: UpdaterStateMachine::new(current_version, commit_sha, availability),
                pending_update: None,
                staged_install: None,
            }),
            install_critical_section,
            emit_state,
            on_commit_restart,
            on_deferred_exit,
        })
    }

    pub fn is_enabled(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.machine.is_enabled())
            .unwrap_or(false)
    }

    pub fn get_state(&self) -> UpdateStateSnapshot {
        self.inner
            .lock()
            .expect("updater state lock poisoned")
            .machine
            .snapshot()
    }

    pub fn start_background_checks(self: &Arc<Self>) {
        if !self.is_enabled() {
            return;
        }
        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(INITIAL_BACKGROUND_CHECK_DELAY).await;
            service.run_check_async(true).await;
            let mut interval = tokio::time::interval(PERIODIC_BACKGROUND_CHECK_INTERVAL);
            interval.tick().await; // consume immediate first tick
            loop {
                interval.tick().await;
                service.run_check_async(true).await;
            }
        });
    }

    pub fn check_for_update(self: &Arc<Self>) -> Result<UpdateStateSnapshot, RpcError> {
        let started = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            if !guard.machine.is_enabled() {
                return Ok(guard.machine.snapshot());
            }
            match guard.machine.begin_check(false) {
                Some(pair) => Some(pair),
                None => return Ok(guard.machine.snapshot()),
            }
        };
        if let Some((check_gen, snap)) = started {
            (self.emit_state)(snap.clone());
            let service = Arc::clone(self);
            tauri::async_runtime::spawn(async move {
                service.finish_check_task(check_gen, false).await;
            });
            return Ok(snap);
        }
        Ok(self.get_state())
    }

    async fn run_check_async(self: &Arc<Self>, quiet: bool) {
        let started = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            guard.machine.begin_check(quiet).map(|(gen, _)| gen)
        };
        if let Some(check_gen) = started {
            self.finish_check_task(check_gen, quiet).await;
        }
    }

    async fn finish_check_task(self: &Arc<Self>, check_gen: u64, quiet: bool) {
        let check_result = match self.app.updater() {
            Ok(updater) => updater.check().await.map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };

        let emit_snap = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            match check_result {
                Ok(Some(update)) => {
                    let version = update.version.clone();
                    if let Some(snap) = guard.machine.finish_check_available(check_gen, version) {
                        guard.pending_update = Some(update);
                        Some(snap)
                    } else {
                        None
                    }
                }
                Ok(None) => {
                    if let Some(snap) = guard.machine.finish_check_up_to_date(check_gen) {
                        guard.pending_update = None;
                        Some(snap)
                    } else {
                        None
                    }
                }
                Err(err) => guard.machine.finish_check_error(check_gen, quiet, err),
            }
        };

        if let Some(snap) = emit_snap {
            (self.emit_state)(snap);
        }
    }

    pub fn install_update(self: &Arc<Self>) -> Result<UpdateStateSnapshot, RpcError> {
        let started = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            guard.machine.begin_install()?
        };
        let Some(snap) = started else {
            return Ok(self.get_state());
        };
        (self.emit_state)(snap.clone());
        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            service.run_download_task().await;
        });
        Ok(snap)
    }

    async fn run_download_task(self: &Arc<Self>) {
        let (pending, bundle_path) = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            guard.staged_install = None;
            (guard.pending_update.take(), guard.machine.bundle_path())
        };

        let Some(bundle_path) = bundle_path else {
            let snap = {
                let mut guard = self.inner.lock().expect("updater state lock poisoned");
                guard
                    .machine
                    .fail_install("Updates are disabled in this build.".to_string())
            };
            (self.emit_state)(snap);
            return;
        };

        let update = match pending {
            Some(u) => u,
            None => match self.app.updater() {
                Ok(updater) => match updater.check().await {
                    Ok(Some(u)) => u,
                    Ok(None) => {
                        let snap = {
                            let mut guard = self.inner.lock().expect("updater state lock poisoned");
                            guard.machine.cancel_install_no_update()
                        };
                        (self.emit_state)(snap);
                        return;
                    }
                    Err(e) => {
                        let snap = {
                            let mut guard = self.inner.lock().expect("updater state lock poisoned");
                            guard.machine.fail_install(e.to_string())
                        };
                        (self.emit_state)(snap);
                        return;
                    }
                },
                Err(e) => {
                    let snap = {
                        let mut guard = self.inner.lock().expect("updater state lock poisoned");
                        guard.machine.fail_install(e.to_string())
                    };
                    (self.emit_state)(snap);
                    return;
                }
            },
        };

        let mut downloaded_total: u64 = 0;
        let service_for_chunk = Arc::clone(self);
        let service_for_finish = Arc::clone(self);
        let download_result = update
            .download(
                move |chunk_len, content_len| {
                    downloaded_total = downloaded_total.saturating_add(chunk_len as u64);
                    let emit_snap = {
                        let mut guard = service_for_chunk
                            .inner
                            .lock()
                            .expect("updater state lock poisoned");
                        guard
                            .machine
                            .record_download_progress(downloaded_total, content_len)
                    };
                    if let Some(snap) = emit_snap {
                        (service_for_chunk.emit_state)(snap);
                    }
                },
                move || {
                    let emit_snap = {
                        let mut guard = service_for_finish
                            .inner
                            .lock()
                            .expect("updater state lock poisoned");
                        let total = guard.machine.snapshot().total_bytes;
                        let bytes = total.unwrap_or_else(|| {
                            guard.machine.snapshot().downloaded_bytes.unwrap_or(0)
                        });
                        guard.machine.record_download_progress(bytes, total)
                    };
                    if let Some(snap) = emit_snap {
                        (service_for_finish.emit_state)(snap);
                    }
                },
            )
            .await;

        let bytes = match download_result {
            Ok(bytes) => bytes,
            Err(e) => {
                let snap = {
                    let mut guard = self.inner.lock().expect("updater state lock poisoned");
                    guard.pending_update = Some(update);
                    guard.machine.fail_install(e.to_string())
                };
                (self.emit_state)(snap);
                return;
            }
        };

        // Defense-in-depth post-quantum co-signature check (FIPS 204 ML-DSA-65) over the
        // exact version and downloaded archive bytes before staging or installing.
        if let Err(err) = crate::mldsa::verify_update_manifest_and_bytes(
            crate::mldsa::embedded_mldsa_pubkey_b64(),
            &update.raw_json,
            &update.target,
            &update.version,
            &bytes,
        ) {
            let snap = {
                let mut guard = self.inner.lock().expect("updater state lock poisoned");
                guard.pending_update = Some(update);
                guard
                    .machine
                    .fail_install(format!("ML-DSA-65 signature verification failed: {err}"))
            };
            (self.emit_state)(snap);
            return;
        }

        // Stage the downloaded update and notify the renderer so it can block further edits and
        // run a final persistence drain before committing the bundle swap + restart.
        let ready_snap = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            let snap = guard.machine.enter_ready_to_install();
            if snap.is_some() {
                guard.staged_install = Some(StagedInstall {
                    update,
                    bytes,
                    bundle_path,
                });
            }
            snap
        };
        if let Some(snap) = ready_snap {
            (self.emit_state)(snap);
        }
    }

    pub fn commit_update_install(self: &Arc<Self>) -> Result<UpdateStateSnapshot, RpcError> {
        let (installing_snap, staged) = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            if guard.machine.snapshot().status != UpdateStatus::ReadyToInstall {
                let _ = guard.machine.begin_commit_install()?;
                return Ok(guard.machine.snapshot());
            }
            if guard.staged_install.is_none() {
                let err_snap = guard
                    .machine
                    .fail_install("Downloaded update payload is no longer staged.".to_string());
                drop(guard);
                (self.emit_state)(err_snap.clone());
                return Ok(err_snap);
            }
            // Serialize installation admission with quit commitment so a committed exit can never
            // overlap with the bundle swap.
            if !self.install_critical_section.enter_install() {
                return Err(updater_rpc_error(
                    "app_quitting",
                    "Cannot install update while Polytome is quitting.",
                ));
            }
            let snap = guard
                .machine
                .begin_commit_install()?
                .expect("ready_to_install always transitions to installing");
            let staged = guard
                .staged_install
                .take()
                .expect("staged_install verified present");
            (snap, staged)
        };

        (self.emit_state)(installing_snap.clone());

        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let StagedInstall {
                update,
                bytes,
                bundle_path,
            } = staged;
            let install_result = tokio::task::spawn_blocking(move || update.install(bytes)).await;
            match install_result {
                Ok(Ok(())) => {
                    if let InstallFinishAction::Relaunch(bundle_path) =
                        service.install_critical_section.finish_install_success(bundle_path)
                    {
                        // Only after atomic swap succeeds: commit restart (sets is_quitting + exits + relaunches).
                        (service.on_commit_restart)(bundle_path);
                    }
                }
                Ok(Err(e)) => {
                    let snap = {
                        let mut guard = service.inner.lock().expect("updater state lock poisoned");
                        guard.machine.fail_install(e.to_string())
                    };
                    (service.emit_state)(snap);
                    if service.install_critical_section.finish_install_failure()
                        == InstallFinishAction::CompleteDeferredExit
                    {
                        (service.on_deferred_exit)();
                    }
                }
                Err(e) => {
                    let snap = {
                        let mut guard = service.inner.lock().expect("updater state lock poisoned");
                        guard
                            .machine
                            .fail_install(format!("Update install task failed: {e}"))
                    };
                    (service.emit_state)(snap);
                    if service.install_critical_section.finish_install_failure()
                        == InstallFinishAction::CompleteDeferredExit
                    {
                        (service.on_deferred_exit)();
                    }
                }
            }
        });

        Ok(installing_snap)
    }

    pub fn abort_update_install(
        self: &Arc<Self>,
        _reason: Option<String>,
    ) -> Result<UpdateStateSnapshot, RpcError> {
        let emitted = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            if let Some(snap) = guard.machine.abort_ready_install() {
                if let Some(staged) = guard.staged_install.take() {
                    // Retain the update metadata for immediate retry while dropping downloaded bytes.
                    guard.pending_update = Some(staged.update);
                }
                Some(snap)
            } else {
                None
            }
        };
        if let Some(snap) = emitted {
            (self.emit_state)(snap.clone());
            return Ok(snap);
        }
        Ok(self.get_state())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_bundle_path_only_matches_app_bundle_macos_exe() {
        assert_eq!(
            detect_bundle_path_from_exe(Path::new(
                "/Applications/Polytome.app/Contents/MacOS/pt-tauri"
            )),
            Some(PathBuf::from("/Applications/Polytome.app"))
        );
        assert_eq!(
            detect_bundle_path_from_exe(Path::new("/Users/timo/src/polytome/target/release/pt-tauri")),
            None
        );
        assert_eq!(
            detect_bundle_path_from_exe(Path::new("/Applications/Polytome/Contents/MacOS/pt-tauri")),
            None
        );
    }

    #[test]
    fn updater_disabled_in_debug_or_env_or_non_bundle() {
        let app_exe = Path::new("/Applications/Polytome.app/Contents/MacOS/pt-tauri");
        assert!(evaluate_updater_availability(true, false, Some(app_exe)).is_err());
        assert!(evaluate_updater_availability(false, true, Some(app_exe)).is_err());
        assert!(evaluate_updater_availability(
            false,
            false,
            Some(Path::new("/tmp/pt-tauri"))
        )
        .is_err());
        assert_eq!(
            evaluate_updater_availability(false, false, Some(app_exe)),
            Ok(PathBuf::from("/Applications/Polytome.app"))
        );
    }

    #[test]
    fn progress_percent_clamps_and_handles_unknown_total() {
        assert_eq!(compute_progress_percent(0, None), None);
        assert_eq!(compute_progress_percent(500, Some(0)), None);
        assert_eq!(compute_progress_percent(0, Some(1000)), Some(0));
        assert_eq!(compute_progress_percent(420, Some(1000)), Some(42));
        assert_eq!(compute_progress_percent(1500, Some(1000)), Some(100));
    }

    #[test]
    fn relaunch_args_launch_in_foreground_without_g_flag() {
        let args = relaunch_command_args(Path::new("/Applications/Polytome.app"));
        assert_eq!(
            args,
            vec![
                OsString::from("-n"),
                OsString::from("/Applications/Polytome.app")
            ]
        );
        assert!(!args.iter().any(|a| a == "-g"));
    }

    #[test]
    fn state_machine_ready_to_install_commit_abort_and_revisions_are_monotonic() {
        let mut sm = UpdaterStateMachine::new(
            "0.1.0".to_string(),
            Some("abc1234".to_string()),
            Ok(PathBuf::from("/Applications/Polytome.app")),
        );
        let r0 = sm.snapshot().state_revision;
        assert_eq!(sm.snapshot().status, UpdateStatus::Idle);

        let (check_gen, checking) = sm.begin_check(false).expect("starts manual check");
        assert_eq!(checking.status, UpdateStatus::Checking);
        assert!(checking.state_revision > r0);
        // Coalesces duplicate check while in flight.
        assert!(sm.begin_check(false).is_none());

        let avail = sm
            .finish_check_available(check_gen, "0.1.1".to_string())
            .expect("completes check");
        assert_eq!(avail.status, UpdateStatus::Available);
        assert_eq!(avail.target_version.as_deref(), Some("0.1.1"));
        assert!(avail.state_revision > checking.state_revision);

        let dl = sm
            .begin_install()
            .expect("install allowed")
            .expect("starts install");
        assert_eq!(dl.status, UpdateStatus::Downloading);
        assert_eq!(dl.progress_percent, Some(0));
        assert!(dl.state_revision > avail.state_revision);

        let prog = sm
            .record_download_progress(420_000, Some(1_000_000))
            .expect("emits progress");
        assert_eq!(prog.progress_percent, Some(42));
        assert!(prog.state_revision > dl.state_revision);

        let ready = sm
            .enter_ready_to_install()
            .expect("enters ready_to_install");
        assert_eq!(ready.status, UpdateStatus::ReadyToInstall);
        assert_eq!(ready.progress_percent, Some(100));
        assert!(ready.state_revision > prog.state_revision);

        // Aborting ReadyToInstall (e.g. final persistence drain failed) returns cleanly to Available.
        let aborted = sm.abort_ready_install().expect("aborts ready_to_install");
        assert_eq!(aborted.status, UpdateStatus::Available);
        assert_eq!(aborted.target_version.as_deref(), Some("0.1.1"));
        assert!(aborted.state_revision > ready.state_revision);

        // Retry -> Downloading -> ReadyToInstall -> Installing -> Error -> Retry.
        let retry_dl = sm
            .begin_install()
            .expect("retry allowed")
            .expect("starts retry");
        assert_eq!(retry_dl.status, UpdateStatus::Downloading);
        assert!(retry_dl.state_revision > aborted.state_revision);

        let ready2 = sm
            .enter_ready_to_install()
            .expect("re-enters ready_to_install");
        let inst = sm
            .begin_commit_install()
            .expect("commit allowed")
            .expect("enters installing");
        assert_eq!(inst.status, UpdateStatus::Installing);
        assert_eq!(inst.progress_percent, Some(100));
        assert!(inst.state_revision > ready2.state_revision);

        // Duplicate commit while already Installing is a no-op.
        assert!(sm.begin_commit_install().expect("idempotent").is_none());

        let failed = sm.fail_install("signature mismatch".to_string());
        assert_eq!(failed.status, UpdateStatus::Error);
        assert_eq!(failed.error.as_deref(), Some("signature mismatch"));
        assert_eq!(failed.target_version.as_deref(), Some("0.1.1"));
        assert!(failed.state_revision > inst.state_revision);

        let retry2 = sm
            .begin_install()
            .expect("retry after error allowed")
            .expect("starts retry after error");
        assert_eq!(retry2.status, UpdateStatus::Downloading);
        assert_eq!(retry2.error, None);
        assert!(retry2.state_revision > failed.state_revision);
    }

    #[test]
    fn in_flight_background_check_cannot_overwrite_active_install() {
        let mut sm = UpdaterStateMachine::new(
            "0.1.0".to_string(),
            None,
            Ok(PathBuf::from("/Applications/Polytome.app")),
        );
        // First find an available update.
        let (gen0, _) = sm.begin_check(true).expect("initial check");
        let avail = sm
            .finish_check_available(gen0, "0.1.2".to_string())
            .expect("available");
        assert_eq!(avail.status, UpdateStatus::Available);

        // Start a quiet background check, then start install while that check is still in flight.
        let (bg_gen, _) = sm.begin_check(true).expect("bg check starts");
        let dl = sm
            .begin_install()
            .expect("install allowed")
            .expect("install starts");
        assert_eq!(dl.status, UpdateStatus::Downloading);

        // A new check cannot start while installing.
        assert!(sm.begin_check(true).is_none());
        assert!(sm.begin_check(false).is_none());

        // Late completions from the superseded background check are completely discarded.
        assert!(sm.finish_check_up_to_date(bg_gen).is_none());
        assert!(sm
            .finish_check_available(bg_gen, "0.1.3".to_string())
            .is_none());
        assert!(sm
            .finish_check_error(bg_gen, false, "offline".to_string())
            .is_none());

        // State remained untouched in Downloading at the exact same revision.
        assert_eq!(sm.snapshot().status, UpdateStatus::Downloading);
        assert_eq!(sm.snapshot().target_version.as_deref(), Some("0.1.2"));
        assert_eq!(sm.snapshot().state_revision, dl.state_revision);
    }

    #[test]
    fn quiet_check_error_does_not_overwrite_idle_or_available_state() {
        let mut sm = UpdaterStateMachine::new(
            "0.1.0".to_string(),
            None,
            Ok(PathBuf::from("/Applications/Polytome.app")),
        );
        let (check_gen, _) = sm.begin_check(true).expect("quiet check starts");
        assert_eq!(sm.snapshot().status, UpdateStatus::Idle);
        assert!(sm
            .finish_check_error(check_gen, true, "offline".to_string())
            .is_none());
        assert_eq!(sm.snapshot().status, UpdateStatus::Idle);
        assert_eq!(sm.snapshot().error, None);
    }

    #[test]
    fn install_critical_section_defers_quit_and_coordinates_exit() {
        let cs = InstallCriticalSection::new();
        assert_eq!(cs.try_defer_exit(), InstallExitAction::ProceedNormalExit);

        // Enter critical section: ordinary quit is deferred.
        assert!(cs.enter_install());
        assert!(cs.is_install_in_progress());
        assert_eq!(
            cs.try_defer_exit(),
            InstallExitAction::DeferUntilInstallFinishes
        );

        // If install succeeds, coordinated action is Relaunch (single exit + relaunch) and exit is committed.
        let bundle = PathBuf::from("/Applications/Polytome.app");
        assert_eq!(
            cs.finish_install_success(bundle.clone()),
            InstallFinishAction::Relaunch(bundle)
        );
        assert!(!cs.is_install_in_progress());
        assert!(cs.is_exit_committed());
        assert!(!cs.enter_install());

        // Fresh critical section: if install fails with a deferred quit pending, complete the deferred normal exit.
        let cs_fail_deferred = InstallCriticalSection::new();
        assert!(cs_fail_deferred.enter_install());
        assert_eq!(
            cs_fail_deferred.try_commit_exit(),
            InstallExitAction::DeferUntilInstallFinishes
        );
        assert!(!cs_fail_deferred.is_exit_committed());
        assert_eq!(
            cs_fail_deferred.finish_install_failure(),
            InstallFinishAction::CompleteDeferredExit
        );
        assert!(!cs_fail_deferred.is_install_in_progress());
        assert!(cs_fail_deferred.is_exit_committed());
        assert!(!cs_fail_deferred.enter_install());

        // If install fails with no deferred quit, stay running and allow retry.
        let cs_retry = InstallCriticalSection::new();
        assert!(cs_retry.enter_install());
        assert_eq!(
            cs_retry.finish_install_failure(),
            InstallFinishAction::StayRunning
        );
        assert!(!cs_retry.is_install_in_progress());
        assert!(!cs_retry.is_exit_committed());
        assert!(cs_retry.enter_install());
    }

    #[test]
    fn install_critical_section_serializes_quit_commitment_and_install_admission_both_orderings() {
        // Ordering 1: Quit commits first -> late enter_install must be rejected.
        let cs_quit_first = InstallCriticalSection::new();
        assert_eq!(
            cs_quit_first.try_commit_exit(),
            InstallExitAction::ProceedNormalExit
        );
        assert!(cs_quit_first.is_exit_committed());
        assert!(!cs_quit_first.is_install_in_progress());
        assert!(!cs_quit_first.enter_install());
        assert!(!cs_quit_first.is_install_in_progress());

        // Ordering 2: Install enters first -> try_commit_exit is deferred until install finishes.
        let cs_install_first = InstallCriticalSection::new();
        assert!(cs_install_first.enter_install());
        assert!(cs_install_first.is_install_in_progress());
        assert!(!cs_install_first.is_exit_committed());
        assert_eq!(
            cs_install_first.try_commit_exit(),
            InstallExitAction::DeferUntilInstallFinishes
        );
        assert!(!cs_install_first.is_exit_committed());
        assert!(cs_install_first.is_install_in_progress());

        // Once the install fails, the deferred exit is committed and no new install can sneak in.
        assert_eq!(
            cs_install_first.finish_install_failure(),
            InstallFinishAction::CompleteDeferredExit
        );
        assert!(!cs_install_first.is_install_in_progress());
        assert!(cs_install_first.is_exit_committed());
        assert!(!cs_install_first.enter_install());
    }
}
