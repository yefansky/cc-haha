//! Per-operation SendInput acceptance accounting; not application-effect evidence.
use agent_desktop_core::{ActionResult, AdapterError, DeliverySemantics, ErrorCode};
use serde_json::{Value, json};
use std::cell::Cell;

#[derive(Clone, Copy, Default)]
pub(crate) struct InputCounts {
    pub requested_events: usize,
    pub accepted_events: usize,
}
thread_local! { static TOTAL: Cell<InputCounts> = Cell::new(InputCounts::default()); }

pub(crate) fn posted(
    requested: usize,
    accepted: usize,
    win32_error: u32,
) -> Result<(), AdapterError> {
    TOTAL.with(|cell| {
        let mut count = cell.get();
        count.requested_events = count.requested_events.saturating_add(requested);
        count.accepted_events = count.accepted_events.saturating_add(accepted);
        cell.set(count);
    });
    if accepted == requested {
        return Ok(());
    }
    let disposition = if accepted == 0 {
        DeliverySemantics::not_delivered()
    } else {
        DeliverySemantics::uncertain()
    };
    Err(AdapterError::new(
        ErrorCode::ActionFailed,
        "SendInput did not accept all requested input events",
    )
    .with_details(json!({"input": {"requested_events":requested,"accepted_events":accepted}}))
    .with_platform_detail(format!("SendInput Win32 error {}", win32_error))
    .with_disposition(disposition))
}

pub(crate) fn capture<T>(
    operation: impl FnOnce() -> Result<T, AdapterError>,
) -> Result<(T, InputCounts), AdapterError> {
    let before = TOTAL.with(Cell::get);
    let result = operation();
    let after = TOTAL.with(Cell::get);
    let count = InputCounts {
        requested_events: after
            .requested_events
            .saturating_sub(before.requested_events),
        accepted_events: after.accepted_events.saturating_sub(before.accepted_events),
    };
    result.map(|value| (value, count)).map_err(|mut error| {
        if count.requested_events > 0 {
            merge(&mut error.details, count);
            error.disposition = if count.accepted_events == 0 {
                DeliverySemantics::not_delivered()
            } else {
                DeliverySemantics::uncertain()
            };
        }
        error
    })
}

pub(crate) fn action(
    operation: impl FnOnce() -> Result<ActionResult, AdapterError>,
) -> Result<ActionResult, AdapterError> {
    capture(operation).map(|(mut result, count)| {
        if count.requested_events > 0 {
            merge(&mut result.details, count);
        }
        result
    })
}

pub(crate) fn merge(details: &mut Option<Value>, count: InputCounts) {
    let value = details.get_or_insert_with(|| json!({}));
    if let Some(map) = value.as_object_mut() {
        map.insert("input".into(), json!({"requested_events":count.requested_events,"accepted_events":count.accepted_events}));
    }
}
