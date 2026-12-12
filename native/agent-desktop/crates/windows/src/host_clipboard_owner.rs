//! A cleanup-only child owns a session's private clipboard stash. It cannot
//! dispatch desktop actions and ignores per-command permission expiry; only
//! resource ownership and host generation determine its cleanup lifetime.
use crate::host_clipboard::{isolation, resource_path};
use crate::host_policy::CleanupScope;
use agent_desktop_core::{AdapterError, Deadline, PrivateFileOps, ProcessId};
use std::{
    path::Path,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, WAIT_OBJECT_0},
    System::Threading::{
        CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DETACHED_PROCESS,
        PROCESS_INFORMATION, STARTUPINFOW, TerminateProcess, WaitForSingleObject,
    },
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
pub(crate) fn require_alive(scope: &CleanupScope) -> Result<(), AdapterError> {
    let r = owned_receipt(scope)?.ok_or_else(|| {
        isolation(
            "Clipboard cleanup owner has not acknowledged startup",
            scope,
        )
    })?;
    if r["session_id"].as_str() != Some(scope.native_session.as_str())
        || r["product_session"].as_str() != Some(scope.product_session.as_str())
        || r["host_pid"].as_u64() != Some(u64::from(scope.host_pid))
        || r["host_instance"].as_str() != Some(scope.host_instance.as_str())
    {
        return Err(isolation(
            "Clipboard cleanup owner belongs to another host generation",
            scope,
        ));
    }
    let pid = r["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .ok_or_else(|| isolation("Clipboard cleanup owner pid is invalid", scope))?;
    let instance = r["instance"]
        .as_str()
        .ok_or_else(|| isolation("Clipboard cleanup owner generation is invalid", scope))?;
    if !crate::system::process_identity::matches_instance(ProcessId::new(pid), instance)?
        || !crate::system::process_identity::process_is_running(ProcessId::new(pid))
    {
        return Err(isolation(
            "Clipboard cleanup owner exited; the private stash must be recovered before more input",
            scope,
        ));
    }
    Ok(())
}
pub(crate) fn ensure(scope: &CleanupScope, deadline: Deadline) -> Result<(), AdapterError> {
    if owned_receipt(scope)?.is_some() {
        if require_alive(scope).is_ok() {
            return Ok(());
        }
        if crate::host_clipboard::has_stash(scope)? {
            return Err(isolation(
                "Clipboard cleanup owner failed while a private stash remains",
                scope,
            ));
        }
        std::fs::remove_file(resource_path(scope, "cc-haha-clipboard-owner.json")?)
            .map_err(|_| isolation("Cannot retire stale clipboard owner receipt", scope))?;
    }
    spawn(scope, deadline)?;
    require_alive(scope)
}
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}
fn environment(scope: &CleanupScope) -> Result<Vec<u16>, AdapterError> {
    let policy = crate::host_policy::cleanup_owner_policy(&scope.native_session)?;
    let mut rows: Vec<(String, String)> = std::env::vars()
        .filter(|(k, _)| {
            !k.eq_ignore_ascii_case(MARKER)
                && !k.eq_ignore_ascii_case(crate::host_policy::POLICY_ENV)
                && !k.eq_ignore_ascii_case("AGENT_DESKTOP_CURSOR_OVERLAY_CHILD")
        })
        .collect();
    rows.push((MARKER.into(), scope.native_session.clone()));
    rows.push((crate::host_policy::POLICY_ENV.into(), policy));
    rows.sort_by_key(|(k, _)| k.to_ascii_uppercase());
    let mut block = Vec::new();
    for (k, v) in rows {
        block.extend(format!("{k}={v}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    Ok(block)
}
fn spawn(scope: &CleanupScope, deadline: Deadline) -> Result<(), AdapterError> {
    let image = std::env::current_exe()
        .map_err(|_| isolation("Cannot locate owned clipboard helper image", scope))?;
    if !image
        .file_stem()
        .is_some_and(|s| s.eq_ignore_ascii_case("agent-desktop"))
    {
        return Err(isolation(
            "Clipboard cleanup owners can only be created by the native CLI image",
            scope,
        ));
    }
    let mut cmd = wide(&format!(
        "\"{}\" {ARG} {}",
        image.display(),
        scope.native_session
    ));
    let mut env = environment(scope)?;
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let created = unsafe {
        CreateProcessW(
            std::ptr::null(),
            cmd.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            DETACHED_PROCESS | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            env.as_mut_ptr().cast(),
            std::ptr::null(),
            &startup,
            &mut info,
        )
    };
    if created == 0 {
        return Err(isolation(
            "Could not create owned clipboard cleanup process",
            scope,
        ));
    }
    let registered = crate::system::cursor_overlay::host_resources::record_owned_process(
        &scope.native_session,
        info.dwProcessId,
        "clipboard_cleanup_owner",
    );
    if registered.is_err() {
        unsafe {
            TerminateProcess(info.hProcess, 1);
        }
        let confirmed = unsafe { WaitForSingleObject(info.hProcess, 4000) } == WAIT_OBJECT_0;
        unsafe {
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
        }
        if !confirmed {
            return Err(isolation(
                "Clipboard owner registration failed and its exit is unconfirmed",
                scope,
            ));
        }
        return registered;
    }
    let end = Instant::now() + deadline.remaining().min(Duration::from_secs(2));
    let mut ready = false;
    while Instant::now() < end {
        if require_alive(scope).is_ok() {
            ready = true;
            break;
        }
        if unsafe { WaitForSingleObject(info.hProcess, 0) } == WAIT_OBJECT_0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    if !ready {
        unsafe {
            TerminateProcess(info.hProcess, 1);
        }
        let confirmed = unsafe { WaitForSingleObject(info.hProcess, 4000) } == WAIT_OBJECT_0;
        unsafe {
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
        }
        return Err(isolation(
            if confirmed {
                "Clipboard cleanup owner did not acknowledge startup"
            } else {
                "Clipboard cleanup owner startup failed and exit is unconfirmed"
            },
            scope,
        ));
    }
    unsafe {
        CloseHandle(info.hThread);
        CloseHandle(info.hProcess);
    }
    Ok(())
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
