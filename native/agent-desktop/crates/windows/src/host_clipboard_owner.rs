//! A cleanup-only child owns a session's private clipboard stash. It cannot
//! dispatch desktop actions and ignores per-command permission expiry; only
//! resource ownership and host generation determine its cleanup lifetime.
use crate::host_clipboard::{isolation, resource_path};
use crate::host_policy::CleanupScope;
use agent_desktop_core::{AdapterError, Deadline, PrivateFileOps, ProcessId};
use std::{
    path::Path,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, WAIT_OBJECT_0},
    System::Threading::WaitForSingleObject,
};
pub(crate) const MARKER: &str = "CC_HAHA_DESKTOP_CLIPBOARD_OWNER";
const ARG: &str = "--cc-haha-clipboard-owner";
fn owned_receipt(scope: &CleanupScope) -> Result<Option<serde_json::Value>, AdapterError> {
    let path = resource_path(scope, "cc-haha-clipboard-owner.json")?;
    match crate::system::private_file::WindowsPrivateFile.read_private_bounded(&path, 8192) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| isolation("Clipboard cleanup owner receipt is invalid", scope)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(isolation(
            "Clipboard cleanup owner receipt cannot be read",
            scope,
        )),
    }
}
pub(crate) fn entry_from_env() -> Option<Result<(), AdapterError>> {
    let session = std::env::var(MARKER).ok()?;
    let args: Vec<String> = std::env::args().collect();
    Some((|| {
        if args.len() != 3 || args[1] != ARG || args[2] != session {
            return Err(AdapterError::internal("Invalid cleanup-only child entry"));
        }
        let scope = crate::host_policy::cleanup_scope()?
            .ok_or_else(|| AdapterError::internal("Cleanup-only child requires an owned policy"))?;
        if scope.native_session != session {
            return Err(isolation(
                "Cleanup-only child namespace does not match",
                &scope,
            ));
        }
        run(&scope)
    })())
}
fn host_alive(scope: &CleanupScope) -> bool {
    crate::system::process_identity::matches_instance(
        ProcessId::new(scope.host_pid),
        &scope.host_instance,
    )
    .unwrap_or(false)
        && crate::system::process_identity::process_is_running(ProcessId::new(scope.host_pid))
}
fn run(scope: &CleanupScope) -> Result<(), AdapterError> {
    let instance =
        crate::system::process_identity::token_for_pid(ProcessId::new(std::process::id()))?
            .ok_or_else(|| {
                isolation("Cannot identify clipboard cleanup owner generation", scope)
            })?;
    let bytes=serde_json::to_vec(&serde_json::json!({"session_id":scope.native_session,"product_session":scope.product_session,"host_pid":scope.host_pid,"host_instance":scope.host_instance,"pid":std::process::id(),"instance":instance})).map_err(|_|isolation("Cannot encode cleanup owner receipt",scope))?;
    crate::system::private_file::WindowsPrivateFile
        .write_atomic(
            &resource_path(scope, "cc-haha-clipboard-owner.json")?,
            &bytes,
        )
        .map_err(|_| isolation("Cannot publish clipboard cleanup owner readiness", scope))?;
    loop {
        let ended = agent_desktop_core::session::read_manifest(&scope.native_session)
            .ok()
            .flatten()
            .is_none_or(|m| m.ended_at.is_some());
        let cancelled = crate::host_clipboard::active_cancel_file(scope)?
            .is_some_and(|p| Path::new(&p).exists());
        if !host_alive(scope)
            || ended
            || cancelled
            || resource_path(scope, "cc-haha-clipboard-cleanup-request.json")?.exists()
        {
            let restored = crate::host_clipboard::restore_with_lease(scope, Deadline::after(4000)?);
            if restored.is_err() {
                let _ = crate::system::private_file::WindowsPrivateFile.write_atomic(
                    &resource_path(scope, "cc-haha-clipboard-owner-failure.json")?,
                    b"{\"requires_isolation\":true,\"restore_confirmed\":false}",
                );
            }
            return restored;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

pub(crate) fn wait_for_exit(scope: &CleanupScope) -> Result<(), AdapterError> {
    let Some(r) = owned_receipt(scope)? else {
        return Ok(());
    };
    if r["session_id"].as_str() != Some(scope.native_session.as_str())
        || r["product_session"].as_str() != Some(scope.product_session.as_str())
    {
        return Err(isolation(
            "Cannot wait for a foreign clipboard cleanup owner",
            scope,
        ));
    }
    let pid = r["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .ok_or_else(|| isolation("Invalid clipboard cleanup owner pid", scope))?;
    let instance = r["instance"]
        .as_str()
        .ok_or_else(|| isolation("Invalid clipboard cleanup owner generation", scope))?;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if handle.is_null() {
        if unsafe { windows_sys::Win32::Foundation::GetLastError() }
            == windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER
        {
            return Ok(());
        }
        return Err(isolation(
            "Clipboard cleanup owner exit cannot be verified",
            scope,
        ));
    }
    let result =
        match crate::system::process_identity::matches_instance(ProcessId::new(pid), instance) {
            Ok(false) => Ok(()),
            Ok(true) if unsafe { WaitForSingleObject(handle, 4000) } == WAIT_OBJECT_0 => Ok(()),
            _ => Err(isolation(
                "Clipboard cleanup owner did not confirm process exit",
                scope,
            )),
        };
    unsafe {
        CloseHandle(handle);
    }
    result
}
