//! Integrity information used only to describe a window-activation failure.
//! Physical input is attempted through Windows without comparing target tokens;
//! the operating system owns input delivery across integrity boundaries.

use agent_desktop_core::{AdapterError, ErrorCode, ProcessId};

use crate::system::runtime::hresult::{E_ACCESSDENIED, com_hresult_detail};

/// Caller's mandatory-label RID for integrity comparison outside the input
/// crate (window activation reads the same token facts).
pub(crate) fn current_process_integrity_rid() -> Option<u32> {
    #[cfg(all(test, target_os = "windows"))]
    if token_probe::active() {
        return Some(0x2000);
    }
    imp::current_process_integrity_rid()
}

/// Target process mandatory-label RID for integrity comparison outside the
/// input crate (window activation reads the same token facts).
pub(crate) fn process_integrity_rid(pid: ProcessId) -> Option<u32> {
    #[cfg(all(test, target_os = "windows"))]
    if token_probe::active() {
        token_probe::record_target();
        return Some(0x3000);
    }
    imp::process_integrity_rid(pid)
}

/// Activation-worded `PERM_DENIED` when a strictly-higher-integrity target
/// did not become foreground after the real activation attempts.
pub(crate) fn activation_elevation_denied() -> AdapterError {
    AdapterError::new(
        ErrorCode::PermDenied,
        "The target process runs at a higher integrity level than this process; UIPI blocks window activation across that boundary",
    )
    .with_platform_detail(com_hresult_detail(E_ACCESSDENIED))
    .with_details(serde_json::json!({
        "physical_delivery_started": false,
    }))
    .with_suggestion(
        "Run agent-desktop at the target's integrity level, or activate a window that does not cross the UIPI boundary",
    )
    .with_disposition(agent_desktop_core::DeliverySemantics::not_delivered())
}

#[cfg(target_os = "windows")]
mod imp {
    use agent_desktop_core::ProcessId;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, PSID,
        TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenIntegrityLevel,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    pub(super) fn current_process_integrity_rid() -> Option<u32> {
        token_integrity_rid(unsafe { GetCurrentProcess() })
    }

    pub(super) fn process_integrity_rid(pid: ProcessId) -> Option<u32> {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, u32::from(pid)) };
        if process.is_null() {
            return None;
        }
        let rid = token_integrity_rid(process);
        unsafe { CloseHandle(process) };
        rid
    }

    fn token_integrity_rid(process: HANDLE) -> Option<u32> {
        let mut token: HANDLE = std::ptr::null_mut();
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
            return None;
        }
        let rid = read_token_integrity_rid(token);
        unsafe { CloseHandle(token) };
        rid
    }

    fn read_token_integrity_rid(token: HANDLE) -> Option<u32> {
        let mut required: u32 = 0;
        unsafe {
            GetTokenInformation(
                token,
                TokenIntegrityLevel,
                std::ptr::null_mut(),
                0,
                &mut required,
            );
        }
        if required == 0 {
            return None;
        }
        let mut buffer = vec![0_u64; (required as usize).div_ceil(size_of::<u64>())];
        let fetched = unsafe {
            GetTokenInformation(
                token,
                TokenIntegrityLevel,
                buffer.as_mut_ptr().cast(),
                required,
                &mut required,
            )
        };
        if fetched == 0 {
            return None;
        }
        let label: TOKEN_MANDATORY_LABEL = unsafe { std::ptr::read(buffer.as_ptr().cast()) };
        sid_last_sub_authority(label.Label.Sid)
    }

    /// Extracts the last sub-authority (the mandatory-label RID) from a
    /// SID, `pub(super)` so the synthetic-SID tests can drive it directly
    /// against a `CreateWellKnownSid`-built integrity SID without a
    /// process boundary.
    pub(super) fn sid_last_sub_authority(sid: PSID) -> Option<u32> {
        if sid.is_null() {
            return None;
        }
        let count = unsafe { *GetSidSubAuthorityCount(sid) };
        if count == 0 {
            return None;
        }
        let sub_authority = unsafe { GetSidSubAuthority(sid, u32::from(count - 1)) };
        if sub_authority.is_null() {
            return None;
        }
        Some(unsafe { *sub_authority })
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use agent_desktop_core::ProcessId;

    pub(super) fn current_process_integrity_rid() -> Option<u32> {
        None
    }

    pub(super) fn process_integrity_rid(_pid: ProcessId) -> Option<u32> {
        None
    }
}

#[cfg(all(test, target_os = "windows"))]
pub(crate) mod token_probe {
    use std::cell::Cell;
    thread_local! {
        static ACTIVE: Cell<bool> = const { Cell::new(false) };
        static TARGET_READS: Cell<u32> = const { Cell::new(0) };
    }
    pub(super) fn active() -> bool {
        ACTIVE.with(Cell::get)
    }
    pub(super) fn record_target() {
        TARGET_READS.with(|count| count.set(count.get() + 1));
    }
    pub(crate) fn target_reads() -> u32 {
        TARGET_READS.with(Cell::get)
    }
    pub(crate) fn with_higher_target<R>(run: impl FnOnce() -> R) -> R {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                ACTIVE.with(|flag| flag.set(false));
            }
        }
        TARGET_READS.with(|count| count.set(0));
        ACTIVE.with(|flag| flag.set(true));
        let _reset = Reset;
        run()
    }
}

#[cfg(test)]
#[path = "elevation_tests.rs"]
mod tests;
