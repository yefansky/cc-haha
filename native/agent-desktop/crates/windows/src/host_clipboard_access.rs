//! Bounded, lossless access for the host's private clipboard stash.
//!
//! Restore validates and allocates every payload before its first EmptyClipboard
//! call. Raw bytes
//! stay inside the native private stash; diagnostics never include them.

use agent_desktop_core::{AdapterError, Deadline, DeliverySemantics, ErrorCode};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::collections::HashSet;
use windows_sys::Win32::System::DataExchange::{
    EmptyClipboard, GetClipboardSequenceNumber, RegisterClipboardFormatW,
};

use crate::host_clipboard_state::FormatPayload;
use crate::input::clipboard::clipboard_guard::MoveableMemory;
use crate::input::clipboard::clipboard_session::ClipboardSession;
use crate::input::clipboard::clipboard_worker_state::ensure_no_outstanding_worker;

const MAX_FORMATS: usize = 64;
const MAX_TOTAL_BYTES: usize = 4 * 1024 * 1024;
const MAX_ENCODED_BYTES: usize = MAX_TOTAL_BYTES.div_ceil(3) * 4;
const REGISTERED_FORMAT_START: u32 = 0xc000;
const REGISTERED_FORMAT_END: u32 = 0xffff;
const BUILTIN_HGLOBAL_FORMATS: &[u32] = &[1, 7, 8, 13, 15, 16, 17];
const REGISTERED_HGLOBAL_FORMATS: &[&str] = &[
    "PNG",
    "HTML Format",
    "Rich Text Format",
    "text/html",
    "text/rtf",
];

/// The caller keeps this object alive across its sequence check, private stash
/// commit, clear, and recording of the resulting owned sequence number.
pub(crate) struct LockedClipboard {
    _session: ClipboardSession,
    deadline: Deadline,
}

impl LockedClipboard {
    pub(crate) fn open(deadline: Deadline) -> Result<Self, AdapterError> {
        ensure_no_outstanding_worker()?;
        deadline.ensure_remaining().map_err(not_delivered)?;
        let session = ClipboardSession::open_for_write(deadline)?;
        deadline.ensure_remaining().map_err(not_delivered)?;
        Ok(Self {
            _session: session,
            deadline,
        })
    }

    pub(crate) fn sequence(&self) -> u32 {
        unsafe { GetClipboardSequenceNumber() }
    }

    pub(crate) fn empty(&mut self) -> Result<(), AdapterError> {
        self.deadline.ensure_remaining().map_err(not_delivered)?;
        if unsafe { EmptyClipboard() } == 0 {
            return Err(AdapterError::new(
                ErrorCode::ActionFailed,
                "EmptyClipboard did not confirm the requested clipboard clear",
            )
            .with_disposition(DeliverySemantics::uncertain()));
        }
        Ok(())
    }

    /// Preflight is wholly complete before EmptyClipboard: unknown formats,
    /// duplicate identities, bad base64, byte limits, and allocation failures
    /// all return with the original clipboard untouched by this method.
    pub(crate) fn restore(&mut self, formats: &[FormatPayload]) -> Result<(), AdapterError> {
        let decoded = prepare_restore(formats)?;
        let mut prepared = Vec::with_capacity(decoded.len());
        for item in decoded {
            self.deadline.ensure_remaining().map_err(not_delivered)?;
            let id = match item.identity {
                FormatIdentity::Builtin(id) => id,
                FormatIdentity::Registered(name) => {
                    let name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
                    let id = unsafe { RegisterClipboardFormatW(name.as_ptr()) };
                    if id == 0 {
                        return Err(not_delivered(AdapterError::internal(
                            "Could not register a format required to restore the private clipboard stash",
                        )));
                    }
                    id
                }
            };
            let memory = MoveableMemory::from_bytes(&item.bytes).map_err(not_delivered)?;
            prepared.push((id, memory));
        }
        self.empty()?;
        for (format, memory) in prepared {
            self.deadline
                .ensure_remaining()
                .map_err(|error| error.with_disposition(DeliverySemantics::uncertain()))?;
            memory
                .set_clipboard_data(format)
                .map_err(|error| error.with_disposition(DeliverySemantics::uncertain()))?;
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum FormatIdentity {
    Builtin(u32),
    Registered(String),
}

impl FormatIdentity {
    fn key(&self) -> String {
        match self {
            Self::Builtin(id) => format!("builtin:{id}"),
            Self::Registered(name) => format!("registered:{}", name.to_ascii_lowercase()),
        }
    }
}

fn is_registered_format(format: u32) -> bool {
    (REGISTERED_FORMAT_START..=REGISTERED_FORMAT_END).contains(&format)
}

fn format_identity(format: u32, name: Option<&str>) -> Result<FormatIdentity, AdapterError> {
    if BUILTIN_HGLOBAL_FORMATS.contains(&format) && name.is_none() {
        return Ok(FormatIdentity::Builtin(format));
    }
    if is_registered_format(format) {
        if let Some(name) = name {
            if REGISTERED_HGLOBAL_FORMATS
                .iter()
                .any(|allowed| name.eq_ignore_ascii_case(allowed))
            {
                return Ok(FormatIdentity::Registered(name.to_owned()));
            }
        }
    }
    Err(unsupported_snapshot(
        "Clipboard contains a format this guard cannot restore completely; the clipboard was not cleared",
    ))
}

struct DecodedPayload {
    identity: FormatIdentity,
    bytes: Vec<u8>,
}

/// Pure preflight, also used by the tests. It does not call Win32 or allocate
/// HGLOBAL memory, and cannot read, clear, or write the real clipboard.
fn prepare_restore(formats: &[FormatPayload]) -> Result<Vec<DecodedPayload>, AdapterError> {
    if formats.len() > MAX_FORMATS {
        return Err(unsupported_snapshot(
            "Private clipboard stash has too many formats",
        ));
    }
    let mut identities = HashSet::new();
    let mut total = 0usize;
    let mut decoded = Vec::with_capacity(formats.len());
    for format in formats {
        let identity = format_identity(format.format, format.name.as_deref())?;
        if !identities.insert(identity.key()) {
            return Err(unsupported_snapshot(
                "Private clipboard stash has duplicate formats",
            ));
        }
        if format.data.len() > MAX_ENCODED_BYTES {
            return Err(unsupported_snapshot(
                "Private clipboard stash exceeds its byte budget",
            ));
        }
        let bytes = STANDARD.decode(&format.data).map_err(|_| {
            unsupported_snapshot("Private clipboard stash contains invalid encoded data")
        })?;
        if bytes.is_empty() {
            return Err(unsupported_snapshot(
                "Private clipboard stash contains an empty payload",
            ));
        }
        total = total.checked_add(bytes.len()).ok_or_else(|| {
            unsupported_snapshot("Private clipboard stash exceeds its byte budget")
        })?;
        if total > MAX_TOTAL_BYTES {
            return Err(unsupported_snapshot(
                "Private clipboard stash exceeds its byte budget",
            ));
        }
        decoded.push(DecodedPayload { identity, bytes });
    }
    Ok(decoded)
}

fn unsupported_snapshot(message: &'static str) -> AdapterError {
    AdapterError::new(ErrorCode::PolicyDenied, message)
        .with_disposition(DeliverySemantics::not_delivered())
}

fn not_delivered(error: AdapterError) -> AdapterError {
    error.with_disposition(DeliverySemantics::not_delivered())
}

#[cfg(test)]
mod pure_tests {
    use super::*;

    fn payload(format: u32, name: Option<&str>, bytes: &[u8]) -> FormatPayload {
        FormatPayload {
            format,
            name: name.map(str::to_owned),
            data: STANDARD.encode(bytes),
        }
    }

    #[test]
    fn supported_text_and_rich_bytes_preflight_without_normalization() {
        let formats = [
            payload(13, None, &[0x2d, 0x4e, 0x00, 0x00]),
            payload(
                0xc001,
                Some("HTML Format"),
                b"Version:1.0\r\n<html>owned</html>\0",
            ),
            payload(0xc002, Some("Rich Text Format"), br"{\rtf1 owned}"),
        ];
        let decoded = prepare_restore(&formats).unwrap();
        assert_eq!(decoded.len(), 3);
        assert_eq!(decoded[0].bytes, [0x2d, 0x4e, 0x00, 0x00]);
        assert_eq!(decoded[1].bytes, b"Version:1.0\r\n<html>owned</html>\0");
        assert_eq!(decoded[2].bytes, br"{\rtf1 owned}");
    }

    #[test]
    fn unsupported_or_unidentified_format_fails_before_restore() {
        for (id, name) in [
            (2, None),
            (14, None),
            (0xc010, None),
            (0xc010, Some("Unrecognized application object")),
            (13, Some("HTML Format")),
            (0x10000, Some("PNG")),
        ] {
            let error = prepare_restore(&[payload(id, name, b"owned")])
                .err()
                .expect("unknown format must be rejected");
            assert_eq!(error.disposition, DeliverySemantics::not_delivered());
        }
    }

    #[test]
    fn duplicate_registered_names_are_case_insensitive() {
        let formats = [
            payload(0xc001, Some("HTML Format"), b"one"),
            payload(0xc002, Some("html format"), b"two"),
        ];
        assert!(prepare_restore(&formats).is_err());
        assert!(prepare_restore(&[payload(13, None, b"one"), payload(13, None, b"two")]).is_err());
    }

    #[test]
    fn invalid_encoded_data_and_empty_payload_are_rejected() {
        let malformed = FormatPayload {
            format: 13,
            name: None,
            data: "!invalid-base64!".into(),
        };
        assert!(prepare_restore(&[malformed]).is_err());
        assert!(prepare_restore(&[payload(13, None, b"")]).is_err());
    }

    #[test]
    fn count_and_combined_byte_budgets_are_enforced() {
        let many: Vec<_> = (0..MAX_FORMATS + 1)
            .map(|_| payload(13, None, b"owned"))
            .collect();
        assert!(prepare_restore(&many).is_err());
        let formats = [
            payload(13, None, &vec![1; MAX_TOTAL_BYTES / 2 + 1]),
            payload(0xc001, Some("HTML Format"), &vec![2; MAX_TOTAL_BYTES / 2]),
        ];
        assert!(prepare_restore(&formats).is_err());
        assert!(prepare_restore(&[payload(13, None, &vec![1; MAX_TOTAL_BYTES + 1])]).is_err());
    }

    #[test]
    fn empty_original_clipboard_has_a_valid_empty_restore_plan() {
        assert!(prepare_restore(&[]).unwrap().is_empty());
    }
}
