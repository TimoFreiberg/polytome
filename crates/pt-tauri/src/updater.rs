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

/// Pure, runtime-independent updater state machine for unit testing and `UpdaterService`.
#[derive(Debug)]
pub struct UpdaterStateMachine {
    snapshot: UpdateStateSnapshot,
    bundle_path: Option<PathBuf>,
    check_in_flight: bool,
    install_in_flight: bool,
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
            install_in_flight: false,
            last_emitted_percent: None,
            last_emitted_bytes: 0,
        }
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

    /// Attempts to transition into `Checking`. Returns `Some(snapshot)` if the caller should
    /// perform the check, or `None` if disabled or another check/install is already in progress.
    pub fn begin_check(&mut self, quiet: bool) -> Option<UpdateStateSnapshot> {
        if !self.is_enabled() || self.check_in_flight || self.install_in_flight {
            return None;
        }
        self.check_in_flight = true;
        if !quiet {
            self.snapshot.status = UpdateStatus::Checking;
            self.snapshot.error = None;
            self.snapshot.progress_percent = None;
            self.snapshot.downloaded_bytes = None;
            self.snapshot.total_bytes = None;
        }
        Some(self.snapshot.clone())
    }

    pub fn finish_check_available(&mut self, target_version: String) -> UpdateStateSnapshot {
        self.check_in_flight = false;
        self.snapshot.status = UpdateStatus::Available;
        self.snapshot.target_version = Some(target_version);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.snapshot.clone()
    }

    pub fn finish_check_up_to_date(&mut self) -> UpdateStateSnapshot {
        self.check_in_flight = false;
        self.snapshot.status = UpdateStatus::Idle;
        self.snapshot.target_version = None;
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.snapshot.clone()
    }

    /// Completes a failed check. Quiet background checks do not surface transient network errors
    /// into the visible UI state.
    pub fn finish_check_error(
        &mut self,
        quiet: bool,
        message: String,
    ) -> Option<UpdateStateSnapshot> {
        self.check_in_flight = false;
        if quiet {
            return None;
        }
        self.snapshot.status = UpdateStatus::Error;
        self.snapshot.error = Some(message);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        Some(self.snapshot.clone())
    }

    /// Attempts to transition into `Downloading`. Returns `Err` if disabled, `Ok(None)` if an
    /// install is already in flight, or `Ok(Some(snapshot))` when the caller should start.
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
        self.install_in_flight = true;
        self.last_emitted_percent = Some(0);
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Downloading;
        self.snapshot.progress_percent = Some(0);
        self.snapshot.downloaded_bytes = Some(0);
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        Ok(Some(self.snapshot.clone()))
    }

    /// Records download progress. Returns `Some(snapshot)` when progress should be emitted.
    pub fn record_download_progress(
        &mut self,
        downloaded: u64,
        total: Option<u64>,
    ) -> Option<UpdateStateSnapshot> {
        if !self.install_in_flight {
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
            return Some(self.snapshot.clone());
        }
        None
    }

    pub fn enter_installing(&mut self) -> UpdateStateSnapshot {
        self.snapshot.status = UpdateStatus::Installing;
        self.snapshot.progress_percent = Some(100);
        self.snapshot.error = None;
        self.snapshot.clone()
    }

    pub fn fail_install(&mut self, message: String) -> UpdateStateSnapshot {
        self.install_in_flight = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Error;
        self.snapshot.error = Some(message);
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.clone()
    }

    pub fn cancel_install_no_update(&mut self) -> UpdateStateSnapshot {
        self.install_in_flight = false;
        self.last_emitted_percent = None;
        self.last_emitted_bytes = 0;
        self.snapshot.status = UpdateStatus::Idle;
        self.snapshot.target_version = None;
        self.snapshot.progress_percent = None;
        self.snapshot.downloaded_bytes = None;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.snapshot.clone()
    }
}

struct UpdaterServiceInner {
    machine: UpdaterStateMachine,
    pending_update: Option<Update>,
}

pub struct UpdaterService<R: tauri::Runtime> {
    app: tauri::AppHandle<R>,
    inner: Mutex<UpdaterServiceInner>,
    emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
    on_commit_restart: Arc<dyn Fn(PathBuf) + Send + Sync>,
}

impl<R: tauri::Runtime> UpdaterService<R> {
    pub fn new(
        app: tauri::AppHandle<R>,
        emit_state: Arc<dyn Fn(UpdateStateSnapshot) + Send + Sync>,
        on_commit_restart: Arc<dyn Fn(PathBuf) + Send + Sync>,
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
            }),
            emit_state,
            on_commit_restart,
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
                Some(snap) => Some(snap),
                None => return Ok(guard.machine.snapshot()),
            }
        };
        if let Some(snap) = started {
            (self.emit_state)(snap.clone());
            let service = Arc::clone(self);
            tauri::async_runtime::spawn(async move {
                service.finish_check_task(false).await;
            });
            return Ok(snap);
        }
        Ok(self.get_state())
    }

    async fn run_check_async(self: &Arc<Self>, quiet: bool) {
        let should_run = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            guard.machine.begin_check(quiet).is_some()
        };
        if should_run {
            self.finish_check_task(quiet).await;
        }
    }

    async fn finish_check_task(self: &Arc<Self>, quiet: bool) {
        let check_result = match self.app.updater() {
            Ok(updater) => updater.check().await.map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };

        let emit_snap = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            match check_result {
                Ok(Some(update)) => {
                    let version = update.version.clone();
                    guard.pending_update = Some(update);
                    Some(guard.machine.finish_check_available(version))
                }
                Ok(None) => {
                    guard.pending_update = None;
                    Some(guard.machine.finish_check_up_to_date())
                }
                Err(err) => guard.machine.finish_check_error(quiet, err),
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
            service.run_install_task().await;
        });
        Ok(snap)
    }

    async fn run_install_task(self: &Arc<Self>) {
        let (pending, bundle_path) = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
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

        let installing_snap = {
            let mut guard = self.inner.lock().expect("updater state lock poisoned");
            guard.machine.enter_installing()
        };
        (self.emit_state)(installing_snap);

        let install_result = tokio::task::spawn_blocking(move || update.install(bytes)).await;
        match install_result {
            Ok(Ok(())) => {
                // Only after atomic swap succeeds: commit restart (sets is_quitting + exits + relaunches).
                (self.on_commit_restart)(bundle_path);
            }
            Ok(Err(e)) => {
                let snap = {
                    let mut guard = self.inner.lock().expect("updater state lock poisoned");
                    guard.machine.fail_install(e.to_string())
                };
                (self.emit_state)(snap);
            }
            Err(e) => {
                let snap = {
                    let mut guard = self.inner.lock().expect("updater state lock poisoned");
                    guard
                        .machine
                        .fail_install(format!("Update install task failed: {e}"))
                };
                (self.emit_state)(snap);
            }
        }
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
    fn state_machine_failure_is_retryable_and_does_not_wedge() {
        let mut sm = UpdaterStateMachine::new(
            "0.1.0".to_string(),
            Some("abc1234".to_string()),
            Ok(PathBuf::from("/Applications/Polytome.app")),
        );
        assert_eq!(sm.snapshot().status, UpdateStatus::Idle);

        let checking = sm.begin_check(false).expect("starts manual check");
        assert_eq!(checking.status, UpdateStatus::Checking);
        // Coalesces duplicate check while in flight.
        assert!(sm.begin_check(false).is_none());

        let avail = sm.finish_check_available("0.1.1".to_string());
        assert_eq!(avail.status, UpdateStatus::Available);
        assert_eq!(avail.target_version.as_deref(), Some("0.1.1"));

        let dl = sm
            .begin_install()
            .expect("install allowed")
            .expect("starts install");
        assert_eq!(dl.status, UpdateStatus::Downloading);
        assert_eq!(dl.progress_percent, Some(0));

        let prog = sm
            .record_download_progress(420_000, Some(1_000_000))
            .expect("emits progress");
        assert_eq!(prog.progress_percent, Some(42));
        assert_eq!(prog.downloaded_bytes, Some(420_000));
        assert_eq!(prog.total_bytes, Some(1_000_000));

        let inst = sm.enter_installing();
        assert_eq!(inst.status, UpdateStatus::Installing);
        assert_eq!(inst.progress_percent, Some(100));

        let failed = sm.fail_install("signature mismatch".to_string());
        assert_eq!(failed.status, UpdateStatus::Error);
        assert_eq!(failed.error.as_deref(), Some("signature mismatch"));
        assert_eq!(failed.target_version.as_deref(), Some("0.1.1"));

        // Retry succeeds cleanly.
        let retry = sm
            .begin_install()
            .expect("retry allowed")
            .expect("starts retry");
        assert_eq!(retry.status, UpdateStatus::Downloading);
        assert_eq!(retry.error, None);
    }

    #[test]
    fn quiet_check_error_does_not_overwrite_idle_or_available_state() {
        let mut sm = UpdaterStateMachine::new(
            "0.1.0".to_string(),
            None,
            Ok(PathBuf::from("/Applications/Polytome.app")),
        );
        assert!(sm.begin_check(true).is_some());
        assert_eq!(sm.snapshot().status, UpdateStatus::Idle);
        assert!(sm
            .finish_check_error(true, "offline".to_string())
            .is_none());
        assert_eq!(sm.snapshot().status, UpdateStatus::Idle);
        assert_eq!(sm.snapshot().error, None);
    }
}
