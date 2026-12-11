//! Per-command permissions supplied by the trusted cc-haha host.
//!
//! A missing policy preserves the upstream standalone CLI. A present policy is
//! strict and fail-closed, holds the legacy host lock without delete/write
//! sharing, and is checked at the native adapter boundary on every operation.
use agent_desktop_core::{AdapterError, DeliverySemantics, ErrorCode, ProcessId, WindowInfo};
use serde::Deserialize;
use std::{
    fs::File,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

pub const POLICY_ENV: &str = "CC_HAHA_DESKTOP_POLICY_JSON";
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppGrant {
    bundle_id: String,
    #[serde(default = "full")]
    tier: Tier,
}
fn full() -> Tier {
    Tier::Full
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Tier {
    Read,
    Click,
    Full,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Flags {
    clipboard_read: bool,
    clipboard_write: bool,
    system_key_combos: bool,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    version: u32,
    session_id: String,
    lock_owner_id: Option<String>,
    native_session_id: Option<String>,
    host_pid: u32,
    lock_path: String,
    allowed_apps: Vec<AppGrant>,
    grant_flags: Flags,
    global_desktop: bool,
    expires_at: u64,
    cancel_file: Option<String>,
}
struct Guard {
    policy: Policy,
    _lock: File,
    host_instance: String,
}
static POLICY: OnceLock<Result<Option<Guard>, String>> = OnceLock::new();

fn denied(message: impl Into<String>) -> AdapterError {
    AdapterError::new(ErrorCode::PolicyDenied, message)
        .with_disposition(DeliverySemantics::not_delivered())
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(u64::MAX, |d| {
            u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
        })
}
fn parse(raw: &str) -> Result<Policy, String> {
    if raw.len() > 131_072 {
        return Err("Host policy exceeds 128 KiB".into());
    }
    let policy: Policy = serde_json::from_str(raw).map_err(|_| "Invalid host desktop policy")?;
    if policy.version != 1
        || policy.session_id.is_empty()
        || policy.session_id.len() > 256
        || policy.host_pid == 0
        || policy.lock_path.is_empty()
        || policy.allowed_apps.len() > 512
        || policy
            .allowed_apps
            .iter()
            .any(|a| a.bundle_id.trim().is_empty() || a.bundle_id.len() > 32768)
    {
        return Err("Invalid host desktop policy fields".into());
    }
    Ok(policy)
}
#[cfg(target_os = "windows")]
fn initialize() -> Result<Option<Guard>, String> {
    use std::{fs::OpenOptions, io::Read, os::windows::fs::OpenOptionsExt};
    let raw = match std::env::var(POLICY_ENV) {
        Ok(raw) => raw,
        Err(std::env::VarError::NotPresent) => return Ok(None),
        Err(_) => return Err("Host policy is not valid Unicode".into()),
    };
    let policy = parse(&raw)?;
    if !std::path::Path::new(&policy.lock_path).is_absolute() {
        return Err("Host lock path must be absolute".into());
    }
    let mut lock = OpenOptions::new()
        .read(true)
        .share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ)
        .open(&policy.lock_path)
        .map_err(|_| "Cannot retain the host desktop lock")?;
    if lock
        .metadata()
        .map_err(|_| "Cannot inspect the host desktop lock")?
        .len()
        > 65_536
    {
        return Err("Host desktop lock is too large".into());
    }
    let mut text = String::new();
    lock.read_to_string(&mut text)
        .map_err(|_| "Cannot read the host desktop lock")?;
    let value: serde_json::Value =
        serde_json::from_str(&text).map_err(|_| "Invalid host desktop lock")?;
    if value["sessionId"].as_str()
        != Some(
            policy
                .lock_owner_id
                .as_deref()
                .unwrap_or(policy.session_id.as_str()),
        )
        || value["pid"].as_u64() != Some(u64::from(policy.host_pid))
    {
        return Err("Host desktop lock owner does not match this request".into());
    }
    let host_instance =
        crate::system::process_identity::token_for_pid(ProcessId::new(policy.host_pid))
            .map_err(|_| "Cannot verify host process")?
            .ok_or("Cannot verify host process")?;
    Ok(Some(Guard {
        policy,
        _lock: lock,
        host_instance,
    }))
}
#[cfg(not(target_os = "windows"))]
fn initialize() -> Result<Option<Guard>, String> {
    if std::env::var_os(POLICY_ENV).is_some() {
        Err("Host desktop policy is Windows-only".into())
    } else {
        Ok(None)
    }
}
fn policy() -> Result<Option<&'static Policy>, AdapterError> {
    if let Some(error) = resource_failure() {
        return Err(error);
    }
    let guard = POLICY
        .get_or_init(initialize)
        .as_ref()
        .map_err(|message| denied(message.clone()))?;
    let Some(guard) = guard else {
        return Ok(None);
    };
    let p = &guard.policy;
    if now_ms() >= p.expires_at
        || p.cancel_file
            .as_ref()
            .is_some_and(|path| std::path::Path::new(path).exists())
    {
        return Err(denied("Host desktop request expired or was cancelled"));
    }
    if !crate::system::process_identity::matches_instance(
        ProcessId::new(p.host_pid),
        &guard.host_instance,
    )? || !crate::system::process_identity::process_is_running(ProcessId::new(p.host_pid))
    {
        return Err(denied("Host desktop process is no longer running"));
    }
    Ok(Some(p))
}
/// Called before the CLI creates state or dispatches a desktop operation.
pub fn validate_context(session: Option<&str>) -> Result<(), AdapterError> {
    if let Some(p) = policy()? {
        if session != p.native_session_id.as_deref() {
            return Err(denied("Host desktop session does not match"));
        }
    }
    Ok(())
}
pub(crate) fn check() -> Result<(), AdapterError> {
    policy().map(|_| ())
}
pub fn prepare() -> Result<(), AdapterError> {
    check()
}
pub(crate) fn active() -> bool {
    std::env::var_os(POLICY_ENV).is_some()
}
pub(crate) fn global() -> Result<(), AdapterError> {
    if policy()?.is_some_and(|p| !p.global_desktop) {
        return Err(denied(
            "This operation requires explicit full-desktop permission",
        ));
    }
    Ok(())
}
pub(crate) fn clipboard(write: bool) -> Result<(), AdapterError> {
    if policy()?.is_some_and(|p| {
        if write {
            !p.grant_flags.clipboard_write
        } else {
            !p.grant_flags.clipboard_read
        }
    }) {
        return Err(denied(if write {
            "Clipboard write permission is required"
        } else {
            "Clipboard read permission is required"
        }));
    }
    Ok(())
}
fn normalized(path: &str) -> String {
    let path = path.replace('/', r"\");
    let without_prefix = path.strip_prefix(r"\\?\").unwrap_or(&path);
    if without_prefix
        .get(..4)
        .is_some_and(|s| s.eq_ignore_ascii_case(r"UNC\"))
    {
        format!(r"\\{}", &without_prefix[4..]).to_lowercase()
    } else {
        without_prefix.to_lowercase()
    }
}
fn grant_matches(id: &str, path: &str) -> bool {
    let id = normalized(id);
    let path = normalized(path);
    if id.contains('\\') {
        return id == path;
    }
    let name = path.rsplit('\\').next().unwrap_or(&path);
    id == name || name.strip_suffix(".exe") == Some(id.as_str())
}
#[cfg(target_os = "windows")]
fn image_path(pid: ProcessId) -> Option<String> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
        },
    };
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, u32::from(pid)) };
    if handle.is_null() {
        return None;
    }
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length) };
    unsafe {
        CloseHandle(handle);
    }
    (ok != 0).then(|| String::from_utf16_lossy(&buffer[..length as usize]))
}
#[cfg(not(target_os = "windows"))]
fn image_path(_pid: ProcessId) -> Option<String> {
    None
}
pub(crate) fn process(pid: ProcessId, token: Option<&str>, tier: Tier) -> Result<(), AdapterError> {
    let Some(p) = policy()? else {
        return Ok(());
    };
    let command_minimum = match COMMAND_TIER.load(std::sync::atomic::Ordering::SeqCst) {
        1 => Tier::Click,
        2 => Tier::Full,
        _ => Tier::Read,
    };
    let tier = tier.max(command_minimum);
    let captured = crate::system::process_identity::token_for_pid(pid)?
        .ok_or_else(|| denied("Cannot verify target process generation"))?;
    if token.is_some_and(|expected| expected != captured) {
        return Err(denied("Target process generation changed"));
    }
    let path = image_path(pid).ok_or_else(|| denied("Cannot verify target executable path"))?;
    let mut granted = p.global_desktop;
    for grant in &p.allowed_apps {
        if grant.tier < tier {
            continue;
        }
        let Some(approved) = approved_path(&grant.bundle_id)? else {
            continue;
        };
        if normalized(&approved) != normalized(&path) {
            continue;
        }
        granted = true;
    }
    if !granted {
        return Err(denied(
            "Target application or operation tier has not been approved",
        ));
    }
    if !crate::system::process_identity::matches_instance(pid, &captured)?
        || !crate::system::process_identity::process_is_running(pid)
    {
        return Err(denied(
            "Target process changed during permission validation",
        ));
    }
    Ok(())
}
pub(crate) fn window(win: &WindowInfo, tier: Tier) -> Result<(), AdapterError> {
    if active() && win.process_instance.is_none() {
        return Err(denied("Target window has no process-generation evidence"));
    }
    process(win.pid, win.process_instance.as_deref(), tier)
}
fn approved_path(id: &str) -> Result<Option<String>, AdapterError> {
    use std::{collections::HashMap, sync::Mutex};
    static PATHS: OnceLock<Mutex<HashMap<String, Result<Option<String>, String>>>> =
        OnceLock::new();
    let mut cache = PATHS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| denied("Installed-app resolution is unavailable"))?;
    let key = normalized(id);
    if let Some(saved) = cache.get(&key) {
        return saved.clone().map_err(denied);
    }
    let resolved = if std::path::Path::new(id).is_absolute() {
        std::fs::canonicalize(id)
            .ok()
            .filter(|p| p.is_file() && p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")))
            .map(|p| p.to_string_lossy().into_owned())
    } else {
        #[cfg(target_os = "windows")]
        {
            crate::host_registry::resolve(id)
                .map_err(|e| denied(e.message))?
                .map(|p| p.to_string_lossy().into_owned())
        }
        #[cfg(not(target_os = "windows"))]
        {
            None
        }
    };
    cache.insert(key, Ok(resolved.clone()));
    Ok(resolved)
}
pub(crate) fn resolve_launch(id: &str) -> Result<String, AdapterError> {
    let Some(p) = policy()? else {
        return Ok(id.to_owned());
    };
    if p.global_desktop {
        return Ok(id.to_owned());
    }
    for grant in &p.allowed_apps {
        if grant.tier != Tier::Full {
            continue;
        }
        let Some(path) = approved_path(&grant.bundle_id)? else {
            continue;
        };
        let request_matches = id.eq_ignore_ascii_case(&grant.bundle_id) || grant_matches(id, &path);
        if request_matches {
            return Ok(path);
        }
    }
    Err(denied(
        "Launching requires an approved, uniquely registered executable or exact approved path",
    ))
}
#[cfg(target_os = "windows")]
pub(crate) fn element(
    element: &crate::tree::element::UIAElement,
    tier: Tier,
) -> Result<(), AdapterError> {
    if !active() {
        return Ok(());
    }
    let pid = element
        .0
        .get_process_id()
        .map_err(|_| denied("Cannot read target element process"))?;
    let token = element.verified_process().map(|(_, token)| token);
    if element
        .verified_process()
        .is_some_and(|(verified_pid, _)| verified_pid != pid as u32)
    {
        return Err(denied("Target element process changed"));
    }
    process(ProcessId::new(pid as u32), token, tier)
}
#[cfg(not(target_os = "windows"))]
pub(crate) fn element(
    _element: &crate::tree::element::UIAElement,
    _tier: Tier,
) -> Result<(), AdapterError> {
    check()
}
pub(crate) fn handle(
    handle: &agent_desktop_core::NativeHandle,
    tier: Tier,
) -> Result<(), AdapterError> {
    if !active() {
        return Ok(());
    }
    if handle.is_null() {
        global()
    } else {
        element(crate::tree::element::uia_element(handle)?, tier)
    }
}
pub(crate) fn key(combo: &agent_desktop_core::KeyCombo) -> Result<(), AdapterError> {
    use agent_desktop_core::Modifier;
    let Some(p) = policy()? else {
        return Ok(());
    };
    let key = combo.key.to_ascii_lowercase();
    let m = &combo.modifiers;
    let system = m.contains(&Modifier::Meta)
        || (m.contains(&Modifier::Alt) && (key == "f4" || key == "tab"))
        || (m.contains(&Modifier::Ctrl)
            && m.contains(&Modifier::Alt)
            && (key == "delete" || key == "del"));
    if system && !p.grant_flags.system_key_combos {
        return Err(denied("System key combination permission is required"));
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_and_legacy_app_names_are_distinct() {
        assert_eq!(
            normalized(r"\\?\UNC\Server\Share\Editor.exe"),
            normalized(r"\\Server\Share\Editor.exe")
        );

        assert!(grant_matches("Editor", r"G:\Apps\Editor.exe"));
        assert!(grant_matches("EDITOR.EXE", r"G:\Apps\Editor.exe"));
        assert!(grant_matches(r"g:\apps\editor.exe", r"G:\Apps\Editor.exe"));
        assert!(!grant_matches("edit", r"G:\Apps\Editor.exe"));
        assert!(!grant_matches(r"H:\Editor.exe", r"G:\Apps\Editor.exe"));
    }
    #[test]
    fn malformed_or_unknown_policy_fields_fail_closed() {
        assert!(parse("{}").is_err());
        assert!(parse(r#"{"version":2}"#).is_err());
        assert!(parse(&" ".repeat(131_073)).is_err());
    }
    #[test]
    fn tier_order_preserves_read_and_click_restrictions() {
        assert!(Tier::Read < Tier::Click);
        assert!(Tier::Click < Tier::Full);
    }
}

#[cfg(all(test, target_os = "windows"))]
#[path = "host_policy_process_tests.rs"]
mod process_tests;

pub(crate) fn renderer_environment(session: &str) -> Result<Option<String>, AdapterError> {
    let Some(p) = policy()? else {
        return Ok(None);
    };
    if p.native_session_id
        .as_deref()
        .is_some_and(|id| id != session)
    {
        return Err(denied("Renderer session does not match the host request"));
    }
    global()?;
    let raw = std::env::var(POLICY_ENV).map_err(|_| denied("Renderer host policy disappeared"))?;
    let mut value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|_| denied("Invalid renderer host policy"))?;
    value["nativeSessionId"] = serde_json::Value::String(session.to_owned());
    Ok(Some(value.to_string()))
}

/// Preserve the existing input tiers. Plain left multi-clicks and scrolling
/// are click-tier; context-menu, keyboard-equivalent and new semantic writes
/// require full. No future Action variant silently inherits click permission.
pub(crate) fn action_tier(action: &agent_desktop_core::Action) -> Tier {
    use agent_desktop_core::Action;
    match action {
        Action::Click
        | Action::DoubleClick
        | Action::TripleClick
        | Action::Scroll(_, _)
        | Action::ScrollTo => Tier::Click,
        Action::Hover => Tier::Read,
        Action::RightClick
        | Action::SetValue(_)
        | Action::SetFocus
        | Action::Expand
        | Action::Collapse
        | Action::Select(_)
        | Action::Toggle
        | Action::Check
        | Action::Uncheck
        | Action::PressKey(_)
        | Action::KeyDown(_)
        | Action::KeyUp(_)
        | Action::TypeText(_)
        | Action::Clear
        | Action::Drag(_) => Tier::Full,
    }
}

static RESOURCE_FAILURE: OnceLock<serde_json::Value> = OnceLock::new();
pub(crate) fn record_resource_failure(details: serde_json::Value) {
    let _ = RESOURCE_FAILURE.set(details);
}
pub fn resource_failure() -> Option<AdapterError> {
    RESOURCE_FAILURE.get().map(|details| {
        AdapterError::internal(
            "Native desktop resource exit is unconfirmed; the host must retain isolation",
        )
        .with_details(details.clone())
        .with_disposition(DeliverySemantics::uncertain())
    })
}

#[derive(Clone)]
pub(crate) struct CleanupScope {
    pub product_session: String,
    pub native_session: String,
    pub host_pid: u32,
    pub host_instance: String,
    pub cancel_file: Option<String>,
}
pub(crate) fn cleanup_scope() -> Result<Option<CleanupScope>, AdapterError> {
    let guard = POLICY
        .get_or_init(initialize)
        .as_ref()
        .map_err(|message| denied(message.clone()))?;
    let Some(guard) = guard else { return Ok(None) };
    let p = &guard.policy;
    let session = p
        .native_session_id
        .clone()
        .ok_or_else(|| denied("Click-tier protection requires a host-owned native session"))?;
    Ok(Some(CleanupScope {
        product_session: p.session_id.clone(),
        native_session: session,
        host_pid: p.host_pid,
        host_instance: guard.host_instance.clone(),
        cancel_file: p.cancel_file.clone(),
    }))
}
pub(crate) fn current_scope() -> Result<Option<CleanupScope>, AdapterError> {
    policy()?;
    cleanup_scope()
}
pub(crate) fn cleanup_owner_policy(session: &str) -> Result<String, AdapterError> {
    let Some(p) = policy()? else {
        return Err(denied("A cleanup owner requires a product policy"));
    };
    if p.native_session_id.as_deref() != Some(session) {
        return Err(denied("Cleanup owner session does not match"));
    }
    std::env::var(POLICY_ENV).map_err(|_| denied("Cleanup owner policy disappeared"))
}
#[cfg(target_os = "windows")]
pub(crate) fn is_click_tier(
    handle: &agent_desktop_core::NativeHandle,
) -> Result<bool, AdapterError> {
    let Some(p) = policy()? else { return Ok(false) };
    if p.global_desktop {
        return Ok(false);
    };
    let e = crate::tree::element::uia_element(handle)?;
    let pid =
        e.0.get_process_id()
            .map_err(|_| denied("Cannot identify click-tier target"))?;
    let path = image_path(ProcessId::new(pid as u32))
        .ok_or_else(|| denied("Cannot identify click-tier executable"))?;
    let mut tier = None;
    for grant in &p.allowed_apps {
        if let Some(approved) = approved_path(&grant.bundle_id)? {
            if normalized(&approved) == normalized(&path) {
                tier = Some(tier.map_or(grant.tier, |t: Tier| t.max(grant.tier)));
            }
        }
    }
    Ok(tier == Some(Tier::Click))
}

static COMMAND_TIER: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
fn command_tier(name: &str) -> Tier {
    match name {
        "click" | "double-click" | "triple-click" | "scroll" | "scroll-to" => Tier::Click,
        "type" | "press" | "right-click" | "set-value" | "clear" | "select" | "toggle"
        | "check" | "uncheck" | "expand" | "collapse" | "focus" | "drag" | "launch"
        | "close-app" | "focus-window" | "resize-window" | "move-window" | "minimize"
        | "maximize" | "restore" | "key-down" | "key-up" => Tier::Full,
        _ => Tier::Read,
    }
}
pub fn with_command_tier<T>(name: &str, action: impl FnOnce() -> T) -> T {
    use std::sync::atomic::Ordering;
    struct Reset(u8);
    impl Drop for Reset {
        fn drop(&mut self) {
            COMMAND_TIER.store(self.0, Ordering::SeqCst);
        }
    }
    let next = match command_tier(name) {
        Tier::Read => 0,
        Tier::Click => 1,
        Tier::Full => 2,
    };
    let _reset = Reset(COMMAND_TIER.swap(next, Ordering::SeqCst));
    action()
}

/// Refuse target operations with no potentially sufficient grant before any
/// inventory lookup. This deliberately does not establish target permission:
/// normal process/element checks still authorize the actual selected object.
pub fn validate_command(name: &str) -> Result<(), AdapterError> {
    validate_command_policy(policy()?, name)
}
fn target_command(name: &str) -> bool {
    matches!(
        name,
        "snapshot"
            | "find"
            | "screenshot"
            | "get"
            | "is"
            | "click"
            | "double-click"
            | "triple-click"
            | "right-click"
            | "type"
            | "set-value"
            | "clear"
            | "focus"
            | "select"
            | "toggle"
            | "check"
            | "uncheck"
            | "expand"
            | "collapse"
            | "scroll"
            | "scroll-to"
            | "press"
            | "hover"
            | "drag"
            | "launch"
            | "close-app"
            | "focus-window"
            | "resize-window"
            | "move-window"
            | "minimize"
            | "maximize"
            | "restore"
            | "list-surfaces"
    )
}
fn validate_command_policy(policy: Option<&Policy>, name: &str) -> Result<(), AdapterError> {
    if let Some(p) = policy {
        if target_command(name)
            && !p.global_desktop
            && !p
                .allowed_apps
                .iter()
                .any(|grant| grant.tier >= command_tier(name))
        {
            return Err(denied(
                "No application permission is sufficient for this desktop operation",
            ));
        }
    }
    Ok(())
}
#[cfg(test)]
mod command_scope_tests {
    use super::*;
    fn envelope(tiers: &[Tier], global: bool) -> Policy {
        Policy {
            version: 1,
            session_id: "owned".into(),
            lock_owner_id: None,
            native_session_id: None,
            host_pid: 1,
            lock_path: "owned-lock".into(),
            allowed_apps: tiers
                .iter()
                .map(|tier| AppGrant {
                    bundle_id: "approved.exe".into(),
                    tier: *tier,
                })
                .collect(),
            grant_flags: Flags {
                clipboard_read: false,
                clipboard_write: false,
                system_key_combos: false,
            },
            global_desktop: global,
            expires_at: u64::MAX,
            cancel_file: None,
        }
    }
    #[test]
    fn no_grant_refuses_targets_without_querying_or_disclosing_them() {
        let p = envelope(&[], false);
        for name in [
            "find",
            "snapshot",
            "get",
            "is",
            "click",
            "set-value",
            "launch",
            "list-surfaces",
        ] {
            let error = validate_command_policy(Some(&p), name).unwrap_err();
            assert_eq!(error.code, ErrorCode::PolicyDenied);
            assert_eq!(error.disposition, DeliverySemantics::not_delivered());
            assert!(error.details.is_none());
            assert!(!error.message.contains("approved.exe"));
        }
    }
    #[test]
    fn command_minimum_tiers_are_checked_without_grant_escalation() {
        let read = envelope(&[Tier::Read], false);
        assert!(validate_command_policy(Some(&read), "find").is_ok());
        assert!(validate_command_policy(Some(&read), "click").is_err());
        let click = envelope(&[Tier::Click], false);
        assert!(validate_command_policy(Some(&click), "click").is_ok());
        assert!(validate_command_policy(Some(&click), "set-value").is_err());
        assert!(
            validate_command_policy(Some(&envelope(&[Tier::Full], false)), "set-value").is_ok()
        );
    }
    #[test]
    fn inventory_independent_flags_and_lifecycle_keep_their_own_contracts() {
        let p = envelope(&[], false);
        for name in [
            "list-apps",
            "list-windows",
            "list-displays",
            "clipboard-get",
            "clipboard-set",
            "clipboard-clear",
            "session",
            "status",
            "version",
            "permissions",
            "batch",
            "cursor-overlay",
            "wait",
        ] {
            assert!(validate_command_policy(Some(&p), name).is_ok(), "{name}");
        }
    }
    #[test]
    fn standalone_and_explicit_global_permission_preserve_dispatch() {
        for name in ["find", "click", "set-value"] {
            assert!(validate_command_policy(None, name).is_ok());
            assert!(validate_command_policy(Some(&envelope(&[], true)), name).is_ok());
        }
    }
}
