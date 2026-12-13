use super::*;
use crate::input::mouse::mouse_send::mouse_send_fake_sink as sink;
fn event(kind: MouseEventKind) -> MouseEvent {
    MouseEvent {
        kind,
        point: agent_desktop_core::Point { x: 10., y: 20. },
        button: MouseButton::Left,
        modifiers: Vec::new(),
    }
}
#[test]
fn mismatched_pointer_stops_click_before_the_button_edge() {
    sink::reset();
    pointer_readback::force(Some(agent_desktop_core::Point { x: 0., y: 0. }));
    let result = synthesize_mouse(
        event(MouseEventKind::Click { count: 1 }),
        Deadline::after(5000).unwrap(),
    );
    pointer_readback::force(None);
    assert!(
        result.is_err(),
        "accepted movement is not proof that the pointer arrived"
    );
    assert_eq!(sink::recorded().len(), 1);
}
#[test]
fn zero_accepted_move_reports_unsent_without_button_cleanup() {
    sink::reset();
    sink::set_acceptance(&[0]);
    let error = synthesize_mouse(
        event(MouseEventKind::Click { count: 1 }),
        Deadline::after(5000).unwrap(),
    )
    .unwrap_err();
    assert_eq!(
        error.disposition,
        agent_desktop_core::DeliverySemantics::not_delivered()
    );
    assert!(sink::recorded().is_empty());
}
#[test]
fn accepted_move_then_rejected_down_never_owns_or_releases_the_button() {
    sink::reset();
    sink::set_acceptance(&[1, 0]);
    let error = synthesize_mouse(
        event(MouseEventKind::Click { count: 1 }),
        Deadline::after(5000).unwrap(),
    )
    .unwrap_err();
    assert_eq!(
        error.disposition,
        agent_desktop_core::DeliverySemantics::uncertain()
    );
    assert_eq!(sink::recorded().len(), 1);
}

#[test]
fn rejected_modifier_down_is_never_owned_or_released() {
    use crate::input::keyboard_send_fake_sink as keys;
    sink::reset();
    keys::reset();
    keys::set_acceptance(&[0]);
    let mut e = event(MouseEventKind::Click { count: 1 });
    e.modifiers.push(agent_desktop_core::Modifier::Ctrl);
    assert!(synthesize_mouse(e, Deadline::after(5000).unwrap()).is_err());
    assert!(keys::recorded().is_empty());
    assert!(sink::recorded().is_empty());
}
#[test]
fn accepted_button_down_then_failed_up_reports_unknown_and_runs_release() {
    sink::reset();
    sink::set_acceptance(&[1, 1, 0, 1]);
    let error = synthesize_mouse(
        event(MouseEventKind::Click { count: 1 }),
        Deadline::after(5000).unwrap(),
    )
    .unwrap_err();
    assert_eq!(
        error.disposition,
        agent_desktop_core::DeliverySemantics::uncertain()
    );
    let events = sink::recorded();
    assert_eq!(events.len(), 3);
    assert_eq!(events[2].flags, MOUSEEVENTF_LEFTUP);
    let details = error.details.unwrap();
    assert_eq!(details["input"]["requested_events"], 4);
    assert_eq!(details["input"]["accepted_events"], 3);
}
