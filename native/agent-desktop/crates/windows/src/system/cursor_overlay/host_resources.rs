//! Receipts for this product's own renderer children. Teardown ACK is not exit.
use agent_desktop_core::{AdapterError, ErrorCode, PrivateFileOps, ProcessId};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, GetLastError, WAIT_OBJECT_0},
    System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    },
};
fn directory(session: &str) -> Result<PathBuf, AdapterError> {
    agent_desktop_core::session::session_dir(session)
        .map(|p| p.join("cc-haha-renderers"))
        .map_err(|_| AdapterError::internal("Cannot resolve renderer resource directory"))
}
pub(crate) fn record_renderer(session: &str, pid: u32) -> Result<(), AdapterError> {
    record_owned_process(session, pid, "renderer")
}
pub(crate) fn record_owned_process(
    session: &str,
    pid: u32,
    kind: &str,
) -> Result<(), AdapterError> {
    let instance = crate::system::process_identity::token_for_pid(ProcessId::new(pid))?
        .ok_or_else(|| AdapterError::internal("Cannot record renderer process generation"))?;
    let path = directory(session)?.join(format!("renderer-{pid}.json"));
    let bytes = serde_json::to_vec(
        &serde_json::json!({"pid":pid,"instance":instance,"session":session,"kind":kind}),
    )
    .map_err(|_| AdapterError::internal("Cannot encode renderer resource receipt"))?;
    crate::system::private_file::WindowsPrivateFile
        .write_atomic(&path, &bytes)
        .map_err(|_| AdapterError::internal("Cannot persist renderer resource receipt"))
}
pub(crate) fn wait_for_session_exit(session: &str) -> Result<(), AdapterError> {
    wait_for_exit(session, false)
}
pub(crate) fn wait_for_all_session_exit(session: &str) -> Result<(), AdapterError> {
    wait_for_exit(session, true)
}
fn wait_for_exit(session: &str, include_cleanup_owner: bool) -> Result<(), AdapterError> {
    let dir = directory(session)?;
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => {
            return Err(AdapterError::internal(
                "Cannot inspect renderer resource receipts",
            ));
        }
    };
    let deadline = Instant::now() + Duration::from_secs(4);
    for entry in entries {
        let entry = entry
            .map_err(|_| AdapterError::internal("Cannot enumerate renderer resource receipts"))?;
        if !entry.file_name().to_string_lossy().starts_with("renderer-") {
            continue;
        }
        let bytes = crate::system::private_file::WindowsPrivateFile
            .read_private_bounded(&entry.path(), 4096)
            .map_err(|_| AdapterError::internal("Cannot read renderer resource receipt"))?;
        let value: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| AdapterError::internal("Invalid renderer resource receipt"))?;
        if !include_cleanup_owner && value["kind"].as_str() == Some("clipboard_cleanup_owner") {
            continue;
        }
        if value["session"].as_str() != Some(session) {
            return Err(AdapterError::internal(
                "Renderer receipt belongs to another session",
            ));
        }
        let pid = value["pid"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v != 0)
            .ok_or_else(|| AdapterError::internal("Invalid renderer process id"))?;
        let instance = value["instance"]
            .as_str()
            .ok_or_else(|| AdapterError::internal("Invalid renderer process generation"))?;
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            if unsafe { GetLastError() } != ERROR_INVALID_PARAMETER {
                return Err(AdapterError::internal(
                    "Renderer exit could not be confirmed",
                ));
            }
        } else {
            let same =
                crate::system::process_identity::matches_instance(ProcessId::new(pid), instance);
            let result = match same {
                Ok(true) => {
                    let millis = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis()
                        .min(u32::MAX as u128) as u32;
                    if unsafe { WaitForSingleObject(handle, millis) } == WAIT_OBJECT_0 {
                        Ok(())
                    } else {
                        Err(AdapterError::new(
                            ErrorCode::Timeout,
                            "Renderer process did not exit after teardown acknowledgement",
                        ))
                    }
                }
                Ok(false) => Ok(()),
                Err(error) => Err(error),
            };
            unsafe {
                CloseHandle(handle);
            }
            result?;
        }
        std::fs::remove_file(entry.path())
            .map_err(|_| AdapterError::internal("Could not retire renderer exit receipt"))?;
    }
    Ok(())
}
