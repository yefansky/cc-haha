//! Unicode input to current focus, optionally constrained to an already-active HWND.
use crate::input::{keyboard::synthesize_text, send_count};
use agent_desktop_core::{
    ActionResult, AdapterError, Deadline, DeliverySemantics, ErrorCode, WindowInfo,
};

pub(crate) fn execute(
    text: &str,
    window: Option<&WindowInfo>,
    deadline: Deadline,
) -> Result<ActionResult, AdapterError> {
    type_with_focus(text, deadline, |deadline| {
        crate::host_policy::check()?;
        if let Some(expected) = window {
            let live =
                crate::system::window::window_resolve::resolve_window_strict(expected, deadline)
                    .map_err(|error| error.with_disposition(DeliverySemantics::not_delivered()))?;
            let handle = crate::system::window::window_ops::parse_handle(&live.id);
            if !crate::system::window::window_ops::is_root_foreground_window(handle) {
                return Err(AdapterError::new(
                    ErrorCode::ActionFailed,
                    "Target window is not the current keyboard focus",
                )
                .with_details(
                    serde_json::json!({"window_id":live.id,"physical_delivery_started":false}),
                )
                .with_disposition(DeliverySemantics::not_delivered()));
            }
        }
        Ok(())
    })
}

fn type_with_focus(
    text: &str,
    deadline: Deadline,
    verify: impl FnMut(Deadline) -> Result<(), AdapterError>,
) -> Result<ActionResult, AdapterError> {
    send_count::action(|| {
        synthesize_text(text, deadline, verify)?;
        Ok(if text.is_empty() {
            ActionResult::satisfied_without_delivery("text-input")
        } else {
            ActionResult::delivered_unverified("text-input")
        })
    })
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;
    use crate::input::keyboard_send_fake_sink as sink;
    #[test]
    fn no_ref_unicode_uses_current_focus_and_reports_acceptance() {
        sink::reset();
        let mut checked = 0;
        let result = type_with_focus("中文😀", Deadline::after(5000).unwrap(), |_| {
            checked += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(checked, 1);
        assert_eq!(
            result.disposition(),
            DeliverySemantics::delivered_unverified()
        );
        assert_eq!(
            result.details.unwrap()["input"],
            serde_json::json!({"requested_events":8,"accepted_events":8})
        );
        assert_eq!(sink::recorded().len(), 8);
    }
    #[test]
    fn wrong_focus_is_unsent_and_never_calls_a_focus_mutator() {
        sink::reset();
        let error = type_with_focus("中文", Deadline::after(5000).unwrap(), |_| {
            Err(AdapterError::new(ErrorCode::ActionFailed, "wrong focus")
                .with_disposition(DeliverySemantics::not_delivered()))
        })
        .unwrap_err();
        assert_eq!(error.disposition, DeliverySemantics::not_delivered());
        assert!(sink::recorded().is_empty());
    }
    #[test]
    fn changed_focus_between_chunks_keeps_the_prefix_without_replay() {
        sink::reset();
        let mut checked = 0;
        let error = type_with_focus(&"中".repeat(40), Deadline::after(5000).unwrap(), |_| {
            checked += 1;
            if checked == 1 {
                Ok(())
            } else {
                Err(AdapterError::new(ErrorCode::ActionFailed, "focus changed")
                    .with_disposition(DeliverySemantics::not_delivered()))
            }
        })
        .unwrap_err();
        assert_eq!(sink::recorded().len(), 64);
        assert_ne!(error.disposition, DeliverySemantics::not_delivered());
        assert_eq!(error.details.unwrap()["input"]["accepted_events"], 64);
    }
    #[test]
    fn focused_text_control_keys_use_the_same_action_receipt_without_extra_focus_checks() {
        sink::reset();
        let mut checked = 0;
        let result = type_with_focus("甲\t乙\r\n尾", Deadline::after(5000).unwrap(), |_| {
            checked += 1;
            Ok(())
        })
        .unwrap();
        assert_eq!(checked, 1);
        assert_eq!(
            result.disposition(),
            DeliverySemantics::delivered_unverified()
        );
        assert_eq!(
            result.details.unwrap()["input"],
            serde_json::json!({"requested_events":10,"accepted_events":10})
        );
        let events = sink::recorded();
        assert_eq!(
            events
                .iter()
                .filter(|event| event.vk == 0x09 && event.flags == 0)
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.vk == 0x0D && event.flags == 0)
                .count(),
            1
        );
    }
}
#[cfg(all(test, target_os = "windows"))]
#[test]
fn empty_focused_text_is_not_reported_as_input_delivery() {
    crate::input::keyboard_send_fake_sink::reset();
    let result = type_with_focus("", Deadline::after(5000).unwrap(), |_| {
        panic!("empty text has no focus-dependent delivery")
    })
    .unwrap();
    assert_eq!(result.disposition(), DeliverySemantics::not_delivered());
    assert!(crate::input::keyboard_send_fake_sink::recorded().is_empty());
}
