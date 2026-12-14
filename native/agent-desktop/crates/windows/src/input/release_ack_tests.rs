use super::*;
use crate::input::{keyboard, keyboard_send_fake_sink as sink};
use crate::input::{
    keyboard::keyboard_event::{KeyReleaseGuard, key_input},
    keyboard::keyboard_send::post_keyboard_inputs,
    mouse::mouse_click_guard::ClickReleaseGuard,
    mouse::mouse_send::{self, mouse_send_fake_sink as mouse_sink},
};
use agent_desktop_core::{AdapterError, DeliverySemantics, ErrorCode};
use agent_desktop_core::{Deadline, KeyCombo, Modifier};

fn deadline() -> Deadline {
    Deadline::after(5000).unwrap()
}
fn chord() -> KeyCombo {
    KeyCombo {
        key: "a".into(),
        modifiers: vec![Modifier::Ctrl],
    }
}
fn assert_ack(status: &str, owned: usize, requested: usize, accepted: usize) {
    let ack = take().expect("tracked invocation");
    assert_eq!(
        ack,
        serde_json::json!({"scope":"invocation_owned","native_session_id":"session-ack","status":status,"owned_remaining":owned,"cleanup_requested_events":requested,"cleanup_accepted_events":accepted})
    );
}

#[test]
fn completed_chord_has_same_invocation_release_evidence() {
    sink::reset();
    begin("session-ack");
    keyboard::synthesize_key(
        &KeyCombo {
            key: "a".into(),
            modifiers: vec![Modifier::Ctrl],
        },
        Deadline::after(5000).unwrap(),
    )
    .unwrap();
    let ack = take().expect("completed physical invocation needs an explicit release ACK");
    assert_eq!(ack["native_session_id"], "session-ack");
    assert_eq!(ack["status"], "confirmed");
    assert_eq!(ack["owned_remaining"], 0);
}

#[test]
fn no_physical_route_including_new_session_end_has_no_ack() {
    begin("session-ack");
    assert!(take().is_none());
    assert!(
        take().is_none(),
        "ACK is consumed once for the originating response"
    );
}
#[test]
fn preflight_zero_send_and_zero_accepted_down_are_confirmed_for_this_call_only() {
    sink::reset();
    begin("session-ack");
    let error = keyboard::synthesize_key(&chord(), Deadline::after(0).unwrap()).unwrap_err();
    assert_eq!(error.code, ErrorCode::Timeout);
    assert!(sink::recorded().is_empty());
    assert_ack("confirmed", 0, 0, 0);
    begin("session-ack");
    sink::set_acceptance(&[0]);
    let error = keyboard::synthesize_key(&chord(), deadline()).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
    assert_ack("confirmed", 0, 0, 0);
    assert!(sink::recorded().is_empty());
}
#[test]
fn accepted_modifier_then_rejected_key_is_explicitly_released_without_global_snapshot() {
    sink::reset();
    sink::set_acceptance(&[1, 0, 1]);
    begin("session-ack");
    let error = keyboard::synthesize_key(&chord(), deadline()).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(
        sink::recorded(),
        vec![key_input(0x11, false), key_input(0x11, true)]
    );
    assert_eq!(error.details.unwrap()["input"]["accepted_events"], 2);
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn rejected_corrective_key_up_stays_unconfirmed_without_drop_retry() {
    sink::reset();
    sink::set_acceptance(&[1, 0, 0, 1]);
    begin("session-ack");
    assert!(keyboard::synthesize_key(&chord(), deadline()).is_err());
    assert_eq!(sink::recorded(), vec![key_input(0x11, false)]);
    assert_ack("unconfirmed", 1, 1, 0);
}
#[test]
fn partial_unicode_is_unknown_even_when_its_only_missing_up_is_confirmed() {
    sink::reset();
    sink::set_acceptance(&[1, 1]);
    begin("session-ack");
    let error = keyboard::synthesize_text(&"中".repeat(40), deadline(), |_| Ok(())).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(sink::recorded().len(), 2, "no text suffix was replayed");
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn rejected_unicode_correction_preserves_owned_edge_and_unknown_delivery() {
    sink::reset();
    sink::set_acceptance(&[1, 0, 1]);
    begin("session-ack");
    let error = keyboard::synthesize_text("中", deadline(), |_| Ok(())).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(sink::recorded().len(), 1);
    assert_ack("unconfirmed", 1, 1, 0);
}
#[test]
fn cooperative_cancel_after_a_text_chunk_does_not_replay_and_can_confirm_release() {
    sink::reset();
    begin("session-ack");
    let mut checks = 0;
    let error = keyboard::synthesize_text(&"中".repeat(40), deadline(), |_| {
        checks += 1;
        if checks == 2 {
            Err(AdapterError::new(
                ErrorCode::PolicyDenied,
                "pure cooperative cancel",
            ))
        } else {
            Ok(())
        }
    })
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(sink::recorded().len(), 64);
    assert_ack("confirmed", 0, 0, 0);
}
#[test]
fn cancellation_with_a_live_owned_key_finishes_before_the_cancel_error_is_returned() {
    sink::reset();
    begin("session-ack");
    let error = crate::input::send_count::capture(|| {
        route(|| {
            let mut guard = KeyReleaseGuard::new();
            post_keyboard_inputs(&[key_input(0x11, false)])?;
            guard.note_pressed(0x11);
            let cancelled: Result<(), AdapterError> = Err(AdapterError::new(
                ErrorCode::PolicyDenied,
                "pure cancellation after accepted down",
            ));
            let release = guard.finalize();
            cancelled.and(release)
        })
    })
    .map(|(value, _)| value)
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn drop_only_or_omitted_guard_finalize_is_never_confirmation_even_if_owned_is_empty() {
    sink::reset();
    begin("session-ack");
    let _unfinalized = Ticket::new();
    assert_ack("unconfirmed", 0, 0, 0);
    begin("session-ack");
    {
        let mut guard = KeyReleaseGuard::new();
        post_keyboard_inputs(&[key_input(0x11, false)]).unwrap();
        guard.note_pressed(0x11);
        crate::input::keyboard::keyboard_send::key_state_fake_sink::set_down(0x11);
    }
    assert_ack("unconfirmed", 0, 0, 0);
    crate::input::keyboard::keyboard_send::key_state_fake_sink::reset();
}
#[test]
fn later_success_cannot_cover_a_failed_guard_in_the_same_batch_envelope() {
    mouse_sink::reset();
    sink::reset();
    begin("session-ack");
    mouse_sink::set_acceptance(&[1, 0]);
    let mut guard = ClickReleaseGuard::new(mouse_send::MOUSEEVENTF_LEFTUP);
    mouse_send::post_mouse_inputs(&[mouse_send::button_input(mouse_send::MOUSEEVENTF_LEFTDOWN)])
        .unwrap();
    guard.arm();
    assert!(guard.finalize().is_err());
    drop(guard);
    keyboard::synthesize_key(&chord(), deadline()).unwrap();
    let mut response = agent_desktop_core::response::output::Response::ok(
        "batch",
        serde_json::json!({"results":[{"ok":false},{"ok":true}]}),
    );
    response.input_release = take();
    let body = serde_json::to_value(response).unwrap();
    assert_eq!(body["input_release"]["status"], "unconfirmed");
    println!("release_ack_batch_envelope={body}");
    assert_eq!(body["input_release"]["owned_remaining"], 1);
    assert!(body["data"]["input_release"].is_null());
}
#[test]
fn accepted_click_correction_and_all_other_guards_form_one_confirmed_batch_ack() {
    mouse_sink::reset();
    sink::reset();
    begin("session-ack");
    mouse_sink::set_acceptance(&[1, 1]);
    let mut guard = ClickReleaseGuard::new(mouse_send::MOUSEEVENTF_LEFTUP);
    mouse_send::post_mouse_inputs(&[mouse_send::button_input(mouse_send::MOUSEEVENTF_LEFTDOWN)])
        .unwrap();
    guard.arm();
    guard.finalize().unwrap();
    drop(guard);
    keyboard::synthesize_key(&chord(), deadline()).unwrap();
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn uncovered_sender_omits_the_entire_ack_instead_of_claiming_its_other_guards() {
    sink::reset();
    begin("session-ack");
    keyboard::synthesize_key(&chord(), deadline()).unwrap();
    uncovered();
    assert!(take().is_none());
    begin("session-ack");
    post_keyboard_inputs(&[key_input(0x11, false)]).unwrap();
    assert!(
        take().is_none(),
        "sender outside any covered guard is unproved"
    );
}
#[test]
fn an_empty_new_scope_cannot_produce_ack_for_the_prior_unknown_call() {
    sink::reset();
    begin("old-session");
    let mut unfinished = Ticket::new();
    post_keyboard_inputs(&[key_input(0x11, false)]).unwrap();
    unfinished.finish();
    let old = take().unwrap();
    assert_eq!(old["status"], "unconfirmed");
    begin("new-session");
    assert!(take().is_none());
    begin("new-session");
    keyboard::synthesize_key(&chord(), deadline()).unwrap();
    let new = take().unwrap();
    assert_eq!(new["native_session_id"], "new-session");
    assert_eq!(old["native_session_id"], "old-session");
}

#[test]
fn a_later_matching_up_does_not_erase_an_earlier_failed_finalize() {
    sink::reset();
    sink::set_acceptance(&[1, 0, 0]);
    begin("session-ack");
    assert!(keyboard::synthesize_key(&chord(), deadline()).is_err());
    keyboard::synthesize_key(&chord(), deadline()).unwrap();
    assert_ack("unconfirmed", 0, 1, 0);
}

#[test]
fn partial_drag_cleanup_counts_only_the_up_and_does_not_retry_after_failed_finalize() {
    use crate::input::{DragReleaseGuard, NormalizedPoint};
    mouse_sink::reset();
    mouse_sink::set_acceptance(&[1, 1, 2]);
    begin("session-ack");
    let mut guard = DragReleaseGuard::new(NormalizedPoint {
        x: 1,
        y: 2,
        virtual_desktop: false,
    });
    mouse_send::post_mouse_inputs(&[mouse_send::button_input(mouse_send::MOUSEEVENTF_LEFTDOWN)])
        .unwrap();
    guard.arm();
    assert!(guard.finalize().is_err());
    drop(guard);
    assert_eq!(
        mouse_sink::recorded().len(),
        2,
        "only accepted down and corrective origin move"
    );
    assert_ack("unconfirmed", 1, 1, 0);
}

fn click_event(modifiers: Vec<Modifier>) -> agent_desktop_core::MouseEvent {
    agent_desktop_core::MouseEvent {
        kind: agent_desktop_core::MouseEventKind::Click { count: 1 },
        point: agent_desktop_core::Point { x: 10., y: 10. },
        button: agent_desktop_core::MouseButton::Left,
        modifiers,
    }
}
#[test]
fn actual_windows_adapter_click_reports_corrective_acceptance_before_its_error_envelope() {
    use agent_desktop_core::{
        InputOps, InteractionLease,
        response::output::{ErrorPayload, Response},
    };
    mouse_sink::reset();
    sink::reset();
    mouse_sink::set_acceptance(&[1, 1, 0, 1]);
    begin("session-ack");
    let lease = InteractionLease::guarded(deadline(), ()).unwrap();
    let error = crate::WindowsAdapter::new()
        .mouse_event(click_event(vec![]), &lease)
        .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    let mut response = Response::err("mouse-click", ErrorPayload::from_app_error(&error.into()));
    response.input_release = take();
    let body = serde_json::to_value(response).unwrap();
    assert_eq!(body["ok"], false);
    println!("release_ack_error_envelope={body}");
    assert_eq!(body["input_release"]["status"], "confirmed");
    assert_eq!(body["input_release"]["cleanup_requested_events"], 1);
    assert_eq!(body["input_release"]["cleanup_accepted_events"], 1);
    assert_eq!(body["error"]["details"]["input"]["accepted_events"], 3);
    assert_eq!(
        body["error"]["disposition"]["delivery"],
        "delivery_uncertain"
    );
    assert_eq!(
        body["error"]["details"]["emergency_release_acknowledged"], false,
        "legacy field is not new ACK authority"
    );
}
#[test]
fn partial_modifier_setup_explicitly_finalizes_before_pointer_delivery() {
    mouse_sink::reset();
    sink::reset();
    sink::set_acceptance(&[1, 0, 1]);
    begin("session-ack");
    assert!(
        crate::input::mouse::synthesize_mouse(
            click_event(vec![Modifier::Ctrl, Modifier::Shift]),
            deadline()
        )
        .is_err()
    );
    assert!(mouse_sink::recorded().is_empty());
    assert_eq!(
        sink::recorded(),
        vec![key_input(0x11, false), key_input(0x11, true)]
    );
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn normal_modifier_up_failure_receives_only_one_corrective_up() {
    mouse_sink::reset();
    sink::reset();
    sink::set_acceptance(&[1, 0, 1]);
    begin("session-ack");
    let error =
        crate::input::mouse::synthesize_mouse(click_event(vec![Modifier::Ctrl]), deadline())
            .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_ack("confirmed", 0, 1, 1);
}

#[test]
fn later_same_unicode_success_cannot_cover_a_failed_correction() {
    sink::reset();
    sink::set_acceptance(&[1, 0]);
    begin("session-ack");
    assert!(keyboard::synthesize_text("中", deadline(), |_| Ok(())).is_err());
    keyboard::synthesize_text("中", deadline(), |_| Ok(())).unwrap();
    assert_ack("unconfirmed", 0, 1, 0);
}

#[test]
fn per_item_session_switch_omits_ack_without_changing_the_action_route() {
    for session in [None, Some("different-native-session")] {
        sink::reset();
        begin("session-ack");
        check_session(Some("session-ack"));
        keyboard::synthesize_key(&chord(), deadline()).unwrap();
        check_session(session);
        assert!(take().is_none());
        assert_eq!(sink::recorded().len(), 4);
    }
}

#[test]
fn mixed_unicode_tab_and_crlf_return_share_one_confirmed_owned_ack() {
    sink::reset();
    begin("session-ack");
    keyboard::synthesize_text("中\t🙂\r\n尾", deadline(), |_| Ok(())).unwrap();
    assert_eq!(sink::recorded().len(), 12);
    assert_ack("confirmed", 0, 0, 0);
}
#[test]
fn zero_tab_down_after_unicode_keeps_partial_delivery_without_a_tab_up_or_suffix() {
    sink::reset();
    sink::set_acceptance(&[2, 0]);
    begin("session-ack");
    let error = keyboard::synthesize_text("甲\t乙", deadline(), |_| Ok(())).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(
        error.details.unwrap()["input"],
        serde_json::json!({"requested_events":3,"accepted_events":2})
    );
    assert_eq!(sink::recorded().len(), 2);
    assert_ack("confirmed", 0, 0, 0);
}
#[test]
fn tab_up_failure_corrects_the_real_key_once_without_replaying_text_suffix() {
    sink::reset();
    sink::set_acceptance(&[2, 1, 0, 1]);
    begin("session-ack");
    let error = keyboard::synthesize_text("甲\t乙", deadline(), |_| Ok(())).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(
        error.details.unwrap()["input"],
        serde_json::json!({"requested_events":5,"accepted_events":4})
    );
    assert_eq!(
        sink::recorded(),
        vec![
            super::super::keyboard::keyboard_send::KeyboardInputEvent {
                vk: 0,
                scan: 30002,
                flags: 4
            },
            super::super::keyboard::keyboard_send::KeyboardInputEvent {
                vk: 0,
                scan: 30002,
                flags: 6
            },
            key_input(0x09, false),
            key_input(0x09, true)
        ]
    );
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn return_correction_rejected_preserves_real_owned_key_and_stops_the_suffix() {
    sink::reset();
    sink::set_acceptance(&[2, 1, 0, 0]);
    begin("session-ack");
    let error = keyboard::synthesize_text("甲\r\n乙", deadline(), |_| Ok(())).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(sink::recorded().len(), 3);
    assert_eq!(sink::recorded()[2], key_input(0x0D, false));
    assert_ack("unconfirmed", 1, 1, 0);
}
#[test]
fn partial_unicode_prefix_is_released_without_starting_the_following_tab() {
    sink::reset();
    sink::set_acceptance(&[1, 1]);
    begin("session-ack");
    let error = keyboard::synthesize_text("甲\t乙", deadline(), |_| Ok(())).unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(sink::recorded().len(), 2);
    assert!(sink::recorded().iter().all(|event| event.vk == 0));
    assert_ack("confirmed", 0, 1, 1);
}
#[test]
fn cancellation_after_a_completed_return_preserves_prefix_and_confirmed_release() {
    sink::reset();
    begin("session-ack");
    let text = format!("{}\r\n尾", "中".repeat(31));
    let mut checks = 0;
    let error = keyboard::synthesize_text(&text, deadline(), |_| {
        checks += 1;
        if checks == 2 {
            Err(AdapterError::new(
                ErrorCode::PolicyDenied,
                "pure cancellation after Return",
            ))
        } else {
            Ok(())
        }
    })
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::uncertain());
    assert_eq!(sink::recorded().len(), 64);
    assert_ack("confirmed", 0, 0, 0);
}
