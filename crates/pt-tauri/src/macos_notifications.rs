use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, ProtocolObject};
use objc2::{define_class, msg_send, AnyThread, DefinedClass};
use objc2_foundation::{
    NSArray, NSBundle, NSDictionary, NSError, NSObject, NSObjectProtocol, NSString,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification,
    UNNotificationDismissActionIdentifier, UNNotificationPresentationOptions, UNNotificationRequest,
    UNNotificationResponse, UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use pt_core::DesktopNotificationRequest;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

const SESSION_KEY_FIELD: &str = "session_key";
const DEFAULT_PREVIEW_SOUND: &str = "Glass";
const AUTH_QUERY_TIMEOUT: Duration = Duration::from_millis(500);
const AUTH_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const SCHEDULE_TIMEOUT: Duration = Duration::from_secs(2);
const SOUND_PLAY_TIMEOUT: Duration = Duration::from_secs(3);

pub(crate) type ActivationCallback = Arc<dyn Fn(String) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AuthorizationStatus {
    Authorized,
    Provisional,
    Ephemeral,
    NotDetermined,
    Denied,
}

impl AuthorizationStatus {
    fn is_allowed(self) -> bool {
        matches!(
            self,
            Self::Authorized | Self::Provisional | Self::Ephemeral
        )
    }
}

pub(crate) trait NotificationCenterBackend: Send + Sync {
    fn authorization_status(&self) -> AuthorizationStatus;
    fn request_authorization(&self) -> bool;
    fn schedule(
        &self,
        req_id: &str,
        req: &DesktopNotificationRequest,
        custom_sound: Option<&str>,
    ) -> bool;
    fn clear_delivered_for_session(&self, session_key: &str);
    fn play_sound(&self, sound_name: &str);
}

struct SystemNotificationBackend;

impl NotificationCenterBackend for SystemNotificationBackend {
    fn authorization_status(&self) -> AuthorizationStatus {
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let (tx, rx) = mpsc::sync_channel(1);
        let settings_block = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
            // SAFETY: UserNotifications guarantees `settings` is a valid non-null object.
            let status = unsafe { settings.as_ref().authorizationStatus() };
            let _ = tx.send(map_un_authorization_status(status));
        });
        center.getNotificationSettingsWithCompletionHandler(&settings_block);
        rx.recv_timeout(AUTH_QUERY_TIMEOUT)
            .unwrap_or(AuthorizationStatus::Denied)
    }

    fn request_authorization(&self) -> bool {
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let (tx, rx) = mpsc::sync_channel(1);
        let auth_block = RcBlock::new(move |granted: Bool, _err: *mut NSError| {
            let _ = tx.send(granted.as_bool());
        });
        let options = UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Sound
            | UNAuthorizationOptions::Badge;
        center.requestAuthorizationWithOptions_completionHandler(options, &auth_block);
        rx.recv_timeout(AUTH_REQUEST_TIMEOUT).unwrap_or(false)
    }

    fn schedule(
        &self,
        req_id: &str,
        req: &DesktopNotificationRequest,
        custom_sound: Option<&str>,
    ) -> bool {
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&req.title));
        if let Some(subtitle) = req.subtitle.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            content.setSubtitle(&NSString::from_str(subtitle));
        }
        content.setBody(&NSString::from_str(&req.body));

        if let Some(session_key) = req.session_key.as_deref() {
            let trimmed = session_key.trim();
            if !trimmed.is_empty() {
                content.setThreadIdentifier(&NSString::from_str(trimmed));
                let user_info = build_user_info(trimmed);
                // SAFETY: `user_info` maps NSString keys to NSString values, which are
                // valid property-list objects for UNNotificationContent.userInfo.
                unsafe {
                    content.setUserInfo(&user_info);
                }
            }
        }

        match req.sound.as_deref() {
            Some("none") => content.setSound(None),
            Some(_) if custom_sound.is_some() => {
                // Play the requested system sound via bounded-timeout afplay so
                // Notification Center doesn't double-play the default sound.
                content.setSound(None);
            }
            _ => content.setSound(Some(&UNNotificationSound::defaultSound())),
        }

        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(req_id),
            &content,
            None,
        );

        let (tx, rx) = mpsc::sync_channel(1);
        let completion = RcBlock::new(move |err: *mut NSError| {
            let _ = tx.send(err.is_null());
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&completion));
        rx.recv_timeout(SCHEDULE_TIMEOUT).unwrap_or(false)
    }

    fn clear_delivered_for_session(&self, session_key: &str) {
        let target = session_key.trim().to_string();
        if target.is_empty() {
            return;
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let block = RcBlock::new(move |notifications: NonNull<NSArray<UNNotification>>| {
            // SAFETY: UserNotifications guarantees `notifications` is a valid non-null NSArray.
            let notifications = unsafe { notifications.as_ref() };
            let mut ids: Vec<Retained<NSString>> = Vec::new();
            for notification in notifications.iter() {
                let request = notification.request();
                let content = request.content();
                let thread_match = content.threadIdentifier().to_string() == target;
                let user_info_match =
                    extract_session_key_from_user_info(&content.userInfo()).as_deref()
                        == Some(target.as_str());
                if thread_match || user_info_match {
                    ids.push(request.identifier());
                }
            }
            if !ids.is_empty() {
                let id_array = NSArray::from_retained_slice(&ids);
                UNUserNotificationCenter::currentNotificationCenter()
                    .removeDeliveredNotificationsWithIdentifiers(&id_array);
            }
        });
        center.getDeliveredNotificationsWithCompletionHandler(&block);
    }

    fn play_sound(&self, sound_name: &str) {
        play_system_sound(sound_name);
    }
}

fn map_un_authorization_status(status: UNAuthorizationStatus) -> AuthorizationStatus {
    match status {
        UNAuthorizationStatus::Authorized => AuthorizationStatus::Authorized,
        UNAuthorizationStatus::Provisional => AuthorizationStatus::Provisional,
        UNAuthorizationStatus::Ephemeral => AuthorizationStatus::Ephemeral,
        UNAuthorizationStatus::NotDetermined => AuthorizationStatus::NotDetermined,
        _ => AuthorizationStatus::Denied,
    }
}

pub(crate) struct NotificationDelegateIvars {
    on_activate: ActivationCallback,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "PtUserNotificationDelegate"]
    #[ivars = NotificationDelegateIvars]
    pub(crate) struct PtUserNotificationDelegate;

    unsafe impl NSObjectProtocol for PtUserNotificationDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for PtUserNotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present_notification(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion_handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            // Allow banner, Notification Center list entry, and sound even while the app
            // is active so background-session alerts work when turn mode is "always".
            let opts = UNNotificationPresentationOptions::Banner
                | UNNotificationPresentationOptions::List
                | UNNotificationPresentationOptions::Sound;
            completion_handler.call((opts,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive_notification_response(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion_handler: &block2::DynBlock<dyn Fn()>,
        ) {
            let action_id = response.actionIdentifier();
            // SAFETY: UNNotificationDismissActionIdentifier is an immutable Apple framework global.
            let is_dismiss = unsafe { &*action_id == UNNotificationDismissActionIdentifier };
            if !is_dismiss {
                let user_info = response.notification().request().content().userInfo();
                self.activate_from_user_info(&user_info);
            }
            completion_handler.call(());
        }
    }
);

impl PtUserNotificationDelegate {
    pub(crate) fn new(on_activate: ActivationCallback) -> Retained<Self> {
        let this = Self::alloc().set_ivars(NotificationDelegateIvars { on_activate });
        // SAFETY: NSObject::init is always safe on an allocated subclass instance.
        unsafe { msg_send![super(this), init] }
    }

    pub(crate) fn activate_from_user_info(&self, user_info: &NSDictionary) -> bool {
        if let Some(session_key) = extract_session_key_from_user_info(user_info) {
            (self.ivars().on_activate)(session_key);
            true
        } else {
            false
        }
    }
}

/// Keeps the ObjC delegate alive for the lifetime of the bridge because
/// `UNUserNotificationCenter.delegate` is a weak property.
struct RetainedDelegate(#[allow(dead_code)] Retained<PtUserNotificationDelegate>);

// SAFETY: `PtUserNotificationDelegate` has immutable `Send + Sync` ivars and is only
// retained to prevent premature deallocation while registered on `UNUserNotificationCenter`.
unsafe impl Send for RetainedDelegate {}
unsafe impl Sync for RetainedDelegate {}

pub(crate) struct MacosNotificationBridge {
    bundled: bool,
    backend: Arc<dyn NotificationCenterBackend>,
    next_request_id: AtomicU64,
    _delegate: Option<RetainedDelegate>,
}

impl MacosNotificationBridge {
    pub(crate) fn new(on_activate: ActivationCallback) -> Self {
        let backend: Arc<dyn NotificationCenterBackend> = Arc::new(SystemNotificationBackend);
        if !has_macos_app_bundle() {
            return Self {
                bundled: false,
                backend,
                next_request_id: AtomicU64::new(1),
                _delegate: None,
            };
        }

        let delegate = PtUserNotificationDelegate::new(on_activate);
        let center = UNUserNotificationCenter::currentNotificationCenter();
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));

        // Trigger the initial macOS permission prompt asynchronously when undetermined;
        // delivery always revalidates current settings rather than caching the result.
        let auth_block = RcBlock::new(|_granted: Bool, _err: *mut NSError| {});
        let options = UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Sound
            | UNAuthorizationOptions::Badge;
        center.requestAuthorizationWithOptions_completionHandler(options, &auth_block);

        Self {
            bundled: true,
            backend,
            next_request_id: AtomicU64::new(1),
            _delegate: Some(RetainedDelegate(delegate)),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_backend_for_test(
        on_activate: ActivationCallback,
        backend: Arc<dyn NotificationCenterBackend>,
    ) -> Self {
        let delegate = PtUserNotificationDelegate::new(on_activate);
        Self {
            bundled: true,
            backend,
            next_request_id: AtomicU64::new(1),
            _delegate: Some(RetainedDelegate(delegate)),
        }
    }

    #[cfg(test)]
    pub(crate) fn is_bundled(&self) -> bool {
        self.bundled
    }

    #[cfg(test)]
    pub(crate) fn has_delegate(&self) -> bool {
        self._delegate.is_some()
    }

    pub(crate) fn deliver(&self, req: DesktopNotificationRequest) -> bool {
        let custom_sound = custom_system_sound(req.sound.as_deref());
        if self.bundled && self._delegate.is_some() && self.ensure_authorized() {
            let req_id = format!(
                "pt-notification-{}",
                self.next_request_id.fetch_add(1, Ordering::Relaxed)
            );
            if self.backend.schedule(&req_id, &req, custom_sound) {
                if let Some(sound_name) = custom_sound {
                    self.backend.play_sound(sound_name);
                }
                return true;
            }
        }

        // Unbundled binary (e.g., `cargo test` / `cargo run`) or denied/unavailable
        // Notification Center authorization: play any requested custom system sound
        // and return `false` so the webview falls back to a clickable Web Notification.
        if let Some(sound_name) = custom_sound {
            self.backend.play_sound(sound_name);
        }
        false
    }

    pub(crate) fn clear_for_session(&self, session_key: &str) {
        if !self.bundled || session_key.trim().is_empty() {
            return;
        }
        self.backend.clear_delivered_for_session(session_key);
    }

    pub(crate) fn preview_sound(&self, sound: &str) -> bool {
        let trimmed = sound.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
            return false;
        }
        if let Some(name) = custom_system_sound(Some(trimmed)) {
            self.backend.play_sound(name);
            return true;
        }
        if trimmed.eq_ignore_ascii_case("default") {
            self.backend.play_sound(DEFAULT_PREVIEW_SOUND);
            return true;
        }
        false
    }

    fn ensure_authorized(&self) -> bool {
        match self.backend.authorization_status() {
            status if status.is_allowed() => true,
            AuthorizationStatus::NotDetermined => self.backend.request_authorization(),
            AuthorizationStatus::Denied => false,
            _ => false,
        }
    }
}

pub(crate) fn has_macos_app_bundle() -> bool {
    let bundle = NSBundle::mainBundle();
    bundle.bundleIdentifier().is_some() && bundle.bundlePath().to_string().ends_with(".app")
}

pub(crate) fn build_user_info(session_key: &str) -> Retained<NSDictionary> {
    let key = NSString::from_str(SESSION_KEY_FIELD);
    let val = NSString::from_str(session_key);
    let val_obj: &AnyObject = val.as_ref();
    let dict = NSDictionary::from_slices(&[&*key], &[val_obj]);
    // SAFETY: Objective-C generics on NSDictionary are type-erased at runtime, so
    // `NSDictionary<NSString, AnyObject>` is layout-identical to `NSDictionary<AnyObject, AnyObject>`.
    unsafe { Retained::cast_unchecked(dict) }
}

pub(crate) fn extract_session_key_from_user_info(user_info: &NSDictionary) -> Option<String> {
    let key = NSString::from_str(SESSION_KEY_FIELD);
    let key_obj: &AnyObject = key.as_ref();
    let value = user_info.objectForKey(key_obj)?;
    let ns_str = value.downcast::<NSString>().ok()?;
    let text = ns_str.to_string();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn custom_system_sound(sound: Option<&str>) -> Option<&'static str> {
    match sound {
        Some("Glass") => Some("Glass"),
        Some("Ping") => Some("Ping"),
        Some("Pop") => Some("Pop"),
        Some("Purr") => Some("Purr"),
        Some("Tink") => Some("Tink"),
        Some("Basso") => Some("Basso"),
        _ => None,
    }
}

fn play_system_sound(sound_name: &str) {
    let sound_path = format!("/System/Library/Sounds/{sound_name}.aiff");
    let _ = std::thread::Builder::new()
        .name("pt-afplay".to_string())
        .spawn(move || {
            let mut cmd = std::process::Command::new("/usr/bin/afplay");
            cmd.arg(sound_path);
            let _ = crate::run_command_with_timeout(cmd, SOUND_PLAY_TIMEOUT);
        });
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use objc2_foundation::NSCopying;
    use objc2_user_notifications::UNNotificationDefaultActionIdentifier;
    use std::sync::atomic::AtomicBool;

    struct MockNotificationIvars {
        request: Retained<UNNotificationRequest>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "PtTestMockUNNotification"]
        #[ivars = MockNotificationIvars]
        struct MockUNNotification;

        unsafe impl NSObjectProtocol for MockUNNotification {}

        impl MockUNNotification {
            #[unsafe(method(request))]
            fn request(&self) -> *const UNNotificationRequest {
                Retained::as_ptr(&self.ivars().request)
            }
        }
    );

    impl MockUNNotification {
        fn new(request: Retained<UNNotificationRequest>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(MockNotificationIvars { request });
            // SAFETY: NSObject::init is always safe on an allocated subclass instance.
            unsafe { msg_send![super(this), init] }
        }
    }

    struct MockResponseIvars {
        action_id: Retained<NSString>,
        notification: Retained<MockUNNotification>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "PtTestMockUNNotificationResponse"]
        #[ivars = MockResponseIvars]
        struct MockUNNotificationResponse;

        unsafe impl NSObjectProtocol for MockUNNotificationResponse {}

        impl MockUNNotificationResponse {
            #[unsafe(method(actionIdentifier))]
            fn action_identifier(&self) -> *const NSString {
                Retained::as_ptr(&self.ivars().action_id)
            }

            #[unsafe(method(notification))]
            fn notification(&self) -> *const MockUNNotification {
                Retained::as_ptr(&self.ivars().notification)
            }
        }
    );

    impl MockUNNotificationResponse {
        fn new(
            action_id: Retained<NSString>,
            notification: Retained<MockUNNotification>,
        ) -> Retained<Self> {
            let this = Self::alloc().set_ivars(MockResponseIvars {
                action_id,
                notification,
            });
            // SAFETY: NSObject::init is always safe on an allocated subclass instance.
            unsafe { msg_send![super(this), init] }
        }
    }

    pub(crate) fn default_action_identifier() -> Retained<NSString> {
        // SAFETY: UNNotificationDefaultActionIdentifier is an immutable Apple framework global.
        unsafe { UNNotificationDefaultActionIdentifier.copy() }
    }

    pub(crate) fn dismiss_action_identifier() -> Retained<NSString> {
        // SAFETY: UNNotificationDismissActionIdentifier is an immutable Apple framework global.
        unsafe { UNNotificationDismissActionIdentifier.copy() }
    }

    /// Invokes the real Objective-C `PtUserNotificationDelegate` selector
    /// `userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:`
    /// with a real `UNNotificationRequest` + `UNMutableNotificationContent` + `RcBlock`
    /// completion handler. Returns `true` iff the completion handler block ran.
    pub(crate) fn dispatch_delegate_response(
        delegate: &PtUserNotificationDelegate,
        use_real_center: bool,
        action_id: Retained<NSString>,
        session_key: Option<&str>,
    ) -> bool {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str("Turn completed"));
        content.setBody(&NSString::from_str("Done"));
        if let Some(key) = session_key {
            let user_info = build_user_info(key);
            // SAFETY: `user_info` maps NSString keys to NSString values.
            unsafe {
                content.setUserInfo(&user_info);
            }
        }
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str("pt-test-notification"),
            &content,
            None,
        );
        let notification = MockUNNotification::new(request);
        let response = MockUNNotificationResponse::new(action_id, notification);

        let completed = Arc::new(AtomicBool::new(false));
        let completed_flag = Arc::clone(&completed);
        let completion = RcBlock::new(move || {
            completed_flag.store(true, Ordering::SeqCst);
        });

        if use_real_center {
            let center = UNUserNotificationCenter::currentNotificationCenter();
            // SAFETY: `delegate` implements `userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:`;
            // `response` responds to `actionIdentifier` and `notification` -> `request` -> `content` -> `userInfo`.
            unsafe {
                let _: () = msg_send![
                    delegate,
                    userNotificationCenter: &*center,
                    didReceiveNotificationResponse: &*response,
                    withCompletionHandler: &*completion
                ];
            }
        } else {
            let dummy_center = NSObject::new();
            // SAFETY: `_center` is unused by `did_receive_notification_response`, and `dummy_center`
            // is a valid non-null ObjC object.
            unsafe {
                let _: () = msg_send![
                    delegate,
                    userNotificationCenter: &*dummy_center,
                    didReceiveNotificationResponse: &*response,
                    withCompletionHandler: &*completion
                ];
            }
        }

        completed.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::Mutex;

    struct FakeBackend {
        status: Mutex<AuthorizationStatus>,
        request_result: AtomicBool,
        auth_queries: AtomicUsize,
        auth_requests: AtomicUsize,
        schedule_calls: AtomicUsize,
        clear_calls: Mutex<Vec<String>>,
        sound_plays: Mutex<Vec<String>>,
    }

    impl FakeBackend {
        fn new(initial: AuthorizationStatus) -> Self {
            Self {
                status: Mutex::new(initial),
                request_result: AtomicBool::new(false),
                auth_queries: AtomicUsize::new(0),
                auth_requests: AtomicUsize::new(0),
                schedule_calls: AtomicUsize::new(0),
                clear_calls: Mutex::new(Vec::new()),
                sound_plays: Mutex::new(Vec::new()),
            }
        }

        fn set_status(&self, status: AuthorizationStatus) {
            *self.status.lock().expect("lock status") = status;
        }
    }

    impl NotificationCenterBackend for FakeBackend {
        fn authorization_status(&self) -> AuthorizationStatus {
            self.auth_queries.fetch_add(1, Ordering::SeqCst);
            *self.status.lock().expect("lock status")
        }

        fn request_authorization(&self) -> bool {
            self.auth_requests.fetch_add(1, Ordering::SeqCst);
            self.request_result.load(Ordering::SeqCst)
        }

        fn schedule(
            &self,
            _req_id: &str,
            _req: &DesktopNotificationRequest,
            _custom_sound: Option<&str>,
        ) -> bool {
            self.schedule_calls.fetch_add(1, Ordering::SeqCst);
            true
        }

        fn clear_delivered_for_session(&self, session_key: &str) {
            self.clear_calls
                .lock()
                .expect("lock clear_calls")
                .push(session_key.to_string());
        }

        fn play_sound(&self, sound_name: &str) {
            self.sound_plays
                .lock()
                .expect("lock sound_plays")
                .push(sound_name.to_string());
        }
    }

    fn sample_req() -> DesktopNotificationRequest {
        DesktopNotificationRequest {
            title: "Build session".to_string(),
            subtitle: Some("Completed".to_string()),
            body: "Done".to_string(),
            session_key: Some("local:session-1".to_string()),
            sound: Some("none".to_string()),
            require_interaction: false,
        }
    }

    #[test]
    fn revalidates_authorization_on_granted_to_denied_transition() {
        let backend = Arc::new(FakeBackend::new(AuthorizationStatus::Authorized));
        let bridge = MacosNotificationBridge::with_backend_for_test(
            Arc::new(|_| {}),
            Arc::clone(&backend) as Arc<dyn NotificationCenterBackend>,
        );

        // 1st delivery while Authorized -> schedules and returns delivered_native: true.
        assert!(bridge.deliver(sample_req()));
        assert_eq!(backend.auth_queries.load(Ordering::SeqCst), 1);
        assert_eq!(backend.schedule_calls.load(Ordering::SeqCst), 1);

        // Permission revoked while app is running -> must revalidate, NOT schedule, return false.
        backend.set_status(AuthorizationStatus::Denied);
        assert!(!bridge.deliver(sample_req()));
        assert_eq!(backend.auth_queries.load(Ordering::SeqCst), 2);
        assert_eq!(backend.schedule_calls.load(Ordering::SeqCst), 1);

        // NotDetermined -> requests authorization once; denied request does not schedule.
        backend.set_status(AuthorizationStatus::NotDetermined);
        backend.request_result.store(false, Ordering::SeqCst);
        assert!(!bridge.deliver(sample_req()));
        assert_eq!(backend.auth_queries.load(Ordering::SeqCst), 3);
        assert_eq!(backend.auth_requests.load(Ordering::SeqCst), 1);
        assert_eq!(backend.schedule_calls.load(Ordering::SeqCst), 1);

        // NotDetermined -> granted request proceeds to schedule.
        backend.request_result.store(true, Ordering::SeqCst);
        assert!(bridge.deliver(sample_req()));
        assert_eq!(backend.auth_queries.load(Ordering::SeqCst), 4);
        assert_eq!(backend.auth_requests.load(Ordering::SeqCst), 2);
        assert_eq!(backend.schedule_calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn objc_delegate_response_dispatch_handles_click_dismiss_and_empty_key() {
        let activated: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let activated_ref = Arc::clone(&activated);
        let delegate = PtUserNotificationDelegate::new(Arc::new(move |key| {
            activated_ref.lock().expect("lock").push(key);
        }));

        // Dismiss action invokes completion handler without activating.
        assert!(test_support::dispatch_delegate_response(
            &delegate,
            false,
            test_support::dismiss_action_identifier(),
            Some("local:session-dismiss"),
        ));
        assert!(activated.lock().expect("lock").is_empty());

        // Default click action with whitespace key invokes completion handler without activating.
        assert!(test_support::dispatch_delegate_response(
            &delegate,
            false,
            test_support::default_action_identifier(),
            Some("   "),
        ));
        assert!(activated.lock().expect("lock").is_empty());

        // Default click action with valid session_key activates and invokes completion handler.
        assert!(test_support::dispatch_delegate_response(
            &delegate,
            false,
            test_support::default_action_identifier(),
            Some("local:session-click"),
        ));
        assert_eq!(
            activated.lock().expect("lock").as_slice(),
            &["local:session-click".to_string()]
        );
    }

    #[test]
    fn clear_for_session_and_preview_sound_delegate_to_backend() {
        let backend = Arc::new(FakeBackend::new(AuthorizationStatus::Authorized));
        let bridge = MacosNotificationBridge::with_backend_for_test(
            Arc::new(|_| {}),
            Arc::clone(&backend) as Arc<dyn NotificationCenterBackend>,
        );

        bridge.clear_for_session("   ");
        assert!(backend.clear_calls.lock().expect("lock").is_empty());

        bridge.clear_for_session("local:session-42");
        assert_eq!(
            backend.clear_calls.lock().expect("lock").as_slice(),
            &["local:session-42".to_string()]
        );

        assert!(!bridge.preview_sound("none"));
        assert!(!bridge.preview_sound("unknown-sound"));
        assert!(bridge.preview_sound("Glass"));
        assert!(bridge.preview_sound("default"));
        assert_eq!(
            backend.sound_plays.lock().expect("lock").as_slice(),
            &["Glass".to_string(), DEFAULT_PREVIEW_SOUND.to_string()]
        );
    }
}
