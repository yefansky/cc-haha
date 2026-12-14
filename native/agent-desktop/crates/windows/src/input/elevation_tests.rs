use super::*;

#[test]
fn activation_elevation_denied_is_activation_worded_not_input_worded() {
    let error = activation_elevation_denied();
    assert_eq!(error.code, ErrorCode::PermDenied);
    assert!(
        error.message.contains("window activation"),
        "got {}",
        error.message
    );
    assert!(!error.message.contains("blocks input"));
    assert_eq!(
        error.platform_detail.as_deref(),
        Some("COM HRESULT 0x80070005 (E_ACCESSDENIED: Access is denied)")
    );
    assert_eq!(
        error.details.expect("denial carries details")["physical_delivery_started"],
        false
    );
}

#[cfg(target_os = "windows")]
mod windows_only {
    use super::*;
    use windows_sys::Win32::Security::{
        CreateWellKnownSid, SECURITY_MAX_SID_SIZE, WinHighLabelSid, WinLowLabelSid,
        WinMediumLabelSid,
    };

    #[test]
    fn local_self_token_read_is_available_for_failure_diagnostics() {
        assert!(imp::current_process_integrity_rid().is_some());
    }

    #[test]
    fn synthetic_integrity_sids_extract_the_documented_rid() {
        assert_eq!(synthetic_integrity_rid(WinLowLabelSid), 0x1000);
        assert_eq!(synthetic_integrity_rid(WinMediumLabelSid), 0x2000);
        assert_eq!(synthetic_integrity_rid(WinHighLabelSid), 0x3000);
    }

    fn synthetic_integrity_rid(well_known: i32) -> u32 {
        let mut storage = [0_u64; 9];
        let mut size: u32 = SECURITY_MAX_SID_SIZE;
        let created = unsafe {
            CreateWellKnownSid(
                well_known,
                std::ptr::null_mut(),
                storage.as_mut_ptr().cast(),
                &mut size,
            )
        };
        assert_ne!(
            created, 0,
            "CreateWellKnownSid must build a synthetic integrity SID"
        );
        imp::sid_last_sub_authority(storage.as_mut_ptr().cast())
            .expect("a freshly built well-known SID must expose its RID")
    }
}
