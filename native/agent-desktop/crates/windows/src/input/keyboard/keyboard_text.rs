//! UTF-16 `type_text` chunking and Unicode `SendInput` synthesis.
//!
//! The chunk boundary (<=32 UTF-16 units, never splitting a surrogate) is
//! ported from `crates/macos/src/input/keyboard/keyboard_event.rs` verbatim - nothing
//! about `SendInput` forces this size, but it bounds each chunk against the
//! deadline and gives per-chunk delivery accounting. Each ordinary-text span
//! uses `KEYEVENTF_UNICODE` down/up pairs, one per code unit.
//! Tab and line breaks reuse the existing physical key sender in the same
//! invocation. A CR LF pair becomes one Return; independent CR/LF each press
//! Return. Chunk budgets and surrogate boundaries are retained. No arm of
//! this module ever places the typed text itself into an error: only chunk
//! counts survive into `details`.

use std::time::Duration;

use agent_desktop_core::{AdapterError, Deadline, DeliverySemantics, ErrorCode};

use crate::input::keyboard::keyboard_send::{KeyboardInputEvent, post_keyboard_inputs};

const TEXT_CHUNK_UTF16: usize = 32;
const MAX_TEXT_UTF16: usize = 1_000_000;
const TEXT_CHUNK_BUDGET: Duration = Duration::from_millis(400);
const KEYEVENTF_UNICODE: u32 = 0x0004;
const KEYEVENTF_KEYUP: u32 = 0x0002;

#[cfg(target_os = "windows")]
const _: () = {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse as win32;
    assert!(KEYEVENTF_UNICODE == win32::KEYEVENTF_UNICODE);
    assert!(KEYEVENTF_KEYUP == win32::KEYEVENTF_KEYUP);
};

pub(crate) fn synthesize_text(
    text: &str,
    deadline: Deadline,
    mut verify_target: impl FnMut(Deadline) -> Result<(), AdapterError>,
) -> Result<(), AdapterError> {
    crate::input::send_count::capture(|| {
        crate::input::release_ack::route(|| {
            let chunk_count = preflight_text(text, deadline)?;
            let chunks = text_chunks(text, Some(chunk_count))?;
            let total = chunks.len();
            for (delivered_chunks, chunk) in chunks.into_iter().enumerate() {
                ensure_chunk_budget(deadline, total, delivered_chunks)?;
                crate::input::observation_guard::keyboard(deadline)?;
                verify_target(deadline).map_err(|error| {
                    let disposition = if delivered_chunks == 0 {
                        DeliverySemantics::not_delivered()
                    } else {
                        DeliverySemantics::delivered_unverified()
                    };
                    error
                        .with_details(serde_json::json!({
                            "delivered_chunks": delivered_chunks,
                            "total_chunks": total,
                        }))
                        .with_disposition(disposition)
                })?;
                post_text_chunk(&chunk, deadline)?;
            }
            Ok(())
        })
    })
    .map(|(value, _)| value)
}

fn control_key(unit: u16) -> Option<&'static str> {
    match unit {
        9 => Some("tab"),
        10 | 13 => Some("return"),
        _ => None,
    }
}

/// Split only inside the original bounded chunk. Ordinary text retains its
/// packet batches; control keys retain the existing key sender's settle,
/// accepted-edge ownership and explicit release behavior.
fn post_text_chunk(chunk: &[u16], deadline: Deadline) -> Result<(), AdapterError> {
    let mut index = 0;
    while index < chunk.len() {
        crate::host_policy::check()?;
        deadline.ensure_remaining()?;
        if let Some(key) = control_key(chunk[index]) {
            super::keyboard_event::synthesize_key(
                &agent_desktop_core::KeyCombo {
                    key: key.into(),
                    modifiers: Vec::new(),
                },
                deadline,
            )?;
            index += 1;
        } else {
            let end = chunk[index..]
                .iter()
                .position(|unit| control_key(*unit).is_some())
                .map_or(chunk.len(), |offset| index + offset);
            post_unicode_segment(&chunk[index..end])?;
            index = end;
        }
    }
    Ok(())
}

fn post_unicode_segment(segment: &[u16]) -> Result<(), AdapterError> {
    let events = chunk_events(segment);
    if let Err(mut error) = post_keyboard_inputs(&events) {
        let accepted = error
            .details
            .as_ref()
            .and_then(|d| d["input"]["accepted_events"].as_u64())
            .unwrap_or(0) as usize;
        if accepted % 2 == 1 && accepted < events.len() {
            let released =
                crate::input::release_ack::cleanup(|| post_keyboard_inputs(&[events[accepted]]))
                    .is_ok();
            if !released {
                crate::input::release_ack::finalization_failed();
            }
            if let Some(details) = error.details.as_mut().and_then(|d| d.as_object_mut()) {
                details.insert("partial_unicode_release_accepted".into(), released.into());
            }
        }
        return Err(error);
    }
    Ok(())
}

pub(crate) fn preflight_text(text: &str, deadline: Deadline) -> Result<usize, AdapterError> {
    let chunks = planned_chunk_count(text)?;
    let multiplier = u32::try_from(chunks).map_err(|_| text_too_large())?;
    let required = TEXT_CHUNK_BUDGET
        .checked_mul(multiplier)
        .ok_or_else(text_too_large)?;
    let remaining = deadline.remaining();
    if remaining < required {
        return Err(AdapterError::timeout(
            "Text cannot be delivered safely within the remaining deadline",
        )
        .with_details(serde_json::json!({
            "delivered_chunks": 0,
            "total_chunks": chunks,
            "required_ms": required.as_millis(),
            "remaining_ms": remaining.as_millis(),
        }))
        .with_disposition(DeliverySemantics::not_delivered()));
    }
    Ok(chunks)
}

pub(crate) fn ensure_chunk_budget(
    deadline: Deadline,
    total: usize,
    delivered_chunks: usize,
) -> Result<(), AdapterError> {
    crate::host_policy::check()
        .and_then(|()| deadline.ensure_remaining())
        .map_err(|error| {
            let disposition = if delivered_chunks == 0 {
                DeliverySemantics::not_delivered()
            } else {
                DeliverySemantics::delivered_unverified()
            };
            error
                .with_details(serde_json::json!({
                    "delivered_chunks": delivered_chunks,
                    "total_chunks": total,
                }))
                .with_disposition(disposition)
        })
}

fn chunk_events(chunk: &[u16]) -> Vec<KeyboardInputEvent> {
    let mut events = Vec::with_capacity(chunk.len() * 2);
    for &unit in chunk {
        events.push(KeyboardInputEvent {
            vk: 0,
            scan: unit,
            flags: KEYEVENTF_UNICODE,
        });
        events.push(KeyboardInputEvent {
            vk: 0,
            scan: unit,
            flags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
        });
    }
    events
}

fn text_chunks(
    text: &str,
    known_chunk_count: Option<usize>,
) -> Result<Vec<Vec<u16>>, AdapterError> {
    let _ = match known_chunk_count {
        Some(count) => count,
        None => planned_chunk_count(text)?,
    };
    let mut chunks = Vec::new();
    let mut current = Vec::with_capacity(TEXT_CHUNK_UTF16);
    for character in typed_chars(text) {
        let mut encoded = [0_u16; 2];
        let encoded = character.encode_utf16(&mut encoded);
        if !current.is_empty() && current.len() + encoded.len() > TEXT_CHUNK_UTF16 {
            chunks.push(std::mem::take(&mut current));
        }
        current.extend_from_slice(encoded);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    Ok(chunks)
}

fn planned_chunk_count(text: &str) -> Result<usize, AdapterError> {
    let mut units = 0_usize;
    let mut chunks = 0_usize;
    let mut current = 0_usize;
    for character in typed_chars(text) {
        let encoded = character.len_utf16();
        units = units.checked_add(encoded).ok_or_else(text_too_large)?;
        if units > MAX_TEXT_UTF16 {
            return Err(text_too_large());
        }
        if current > 0 && current + encoded > TEXT_CHUNK_UTF16 {
            chunks += 1;
            current = 0;
        }
        current += encoded;
    }
    Ok(chunks + usize::from(current > 0))
}

/// The characters posted for `text`: every character except the LF of a
/// CR LF pair.
fn typed_chars(text: &str) -> impl Iterator<Item = char> + '_ {
    let mut previous = None;
    text.chars().filter(move |&character| {
        let skip = character == '\n' && previous == Some('\r');
        previous = Some(character);
        !skip
    })
}

fn text_too_large() -> AdapterError {
    AdapterError::new(
        ErrorCode::InvalidArgs,
        "Text input must not exceed 1000000 UTF-16 code units",
    )
}

#[cfg(all(test, target_os = "windows"))]
#[path = "keyboard_text_tests.rs"]
mod tests;

#[cfg(all(test, target_os = "windows"))]
#[path = "keyboard_text_controls_tests.rs"]
mod controls_tests;
