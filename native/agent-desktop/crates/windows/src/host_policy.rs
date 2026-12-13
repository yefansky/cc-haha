//! Host lifecycle for cancellation, the shared input lock and clipboard recovery.
use agent_desktop_core::{AdapterError, DeliverySemantics, ErrorCode, ProcessId};
use serde::Deserialize;
use std::{
    fs::File,
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

pub const POLICY_ENV: &str = "CC_HAHA_DESKTOP_POLICY_JSON";
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Flags {
    clipboard_read: bool,
    clipboard_write: bool,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    version: u32,
    session_id: String,
    lock_owner_id: Option<String>,
    native_session_id: Option<String>,
    host_pid: u32,
    lock_path: String,
    grant_flags: Flags,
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
    let raw = std::env::var(POLICY_ENV).map_err(|_| denied("Renderer host policy disappeared"))?;
    let mut value: serde_json::Value =
        serde_json::from_str(&raw).map_err(|_| denied("Invalid renderer host policy"))?;
    value["nativeSessionId"] = serde_json::Value::String(session.to_owned());
    Ok(Some(value.to_string()))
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
        .ok_or_else(|| denied("Clipboard recovery requires a host-owned native session"))?;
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
#[cfg(all(test, target_os = "windows"))]
#[path = "host_policy_process_tests.rs"]
mod process_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_app_metadata_is_ignored_by_the_lifecycle_protocol() {
        let p = parse(r#"{"version":1,"sessionId":"owned","hostPid":1,"lockPath":"owned-lock","grantFlags":{"clipboardRead":false,"clipboardWrite":true,"systemKeyCombos":false},"expiresAt":9999999999999,"allowedApps":[{"bundleId":"","tier":"obsolete"}],"globalDesktop":false}"#).expect("legacy app metadata does not define input permission");
        assert!(!p.grant_flags.clipboard_read);
        assert!(p.grant_flags.clipboard_write);
    }
    #[test]
    fn malformed_lifecycle_envelopes_still_report_their_error() {
        assert!(parse("{}").is_err());
        assert!(parse(r#"{"version":2}"#).is_err());
    }
}
