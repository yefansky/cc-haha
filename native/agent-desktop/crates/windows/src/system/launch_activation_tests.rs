use super::*;
use agent_desktop_core::{WindowState, system::launch_result::LaunchResult};
use std::cell::Cell;

fn observed(window: bool) -> LaunchResult {
    LaunchResult {
        app: "Owned.exe".into(),
        pid: ProcessId::new(4242),
        process_instance: Some("owned-generation".into()),
        window: window.then(|| WindowInfo {
            id: "w-123".into(),
            title: "Owned".into(),
            app: "Owned.exe".into(),
            pid: ProcessId::new(4242),
            process_instance: Some("owned-generation".into()),
            bounds: None,
            state: WindowState::default(),
        }),
        cdp: None,
        renderer: None,
        suggestion: None,
    }
}

#[test]
fn activate_true_consumes_exact_observed_window_once_for_created_or_attached_results() {
    // Both branches of launch_app_with_lease use this same production finisher.
    for _outcome in ["created", "attached"] {
        let calls = Cell::new(0);
        let result = finish_activation(observed(true), true, |window| {
            calls.set(calls.get() + 1);
            assert_eq!(window.id, "w-123");
            assert_eq!(window.pid, 4242);
            assert_eq!(window.process_instance.as_deref(), Some("owned-generation"));
            Ok(())
        });
        assert_eq!(calls.get(), 1);
        assert!(result.window.unwrap().state.is_focused);
    }
}

#[test]
fn activate_false_never_requests_focus() {
    let result = finish_activation(observed(true), false, |_| panic!("no focus requested"));
    assert!(!result.window.unwrap().state.is_focused);
    assert!(result.suggestion.is_none());
}

#[test]
fn windowless_launch_stays_legal_and_explains_unfulfilled_activation() {
    let result = finish_activation(observed(false), true, |_| panic!("no window to focus"));
    assert_eq!(result.pid, 4242);
    assert_eq!(result.process_instance.as_deref(), Some("owned-generation"));
    assert!(result.window.is_none());
    assert!(result.suggestion.unwrap().contains("not activated"));
}

#[test]
fn activation_failure_keeps_launched_identity_and_warns_against_relaunch() {
    let calls = Cell::new(0);
    let result = finish_activation(observed(true), true, |_| {
        calls.set(calls.get() + 1);
        Err(AdapterError::new(
            ErrorCode::ActionFailed,
            "Windows refused focus",
        ))
    });
    assert_eq!(calls.get(), 1);
    assert_eq!(result.pid, 4242);
    assert_eq!(result.process_instance.as_deref(), Some("owned-generation"));
    assert!(!result.window.unwrap().state.is_focused);
    let suggestion = result.suggestion.unwrap();
    assert!(suggestion.contains("not confirmed"));
    assert!(suggestion.contains("Do not relaunch"));
}

#[test]
fn changed_window_process_identity_is_never_activated() {
    let mut result = observed(true);
    result.window.as_mut().unwrap().process_instance = Some("replacement".into());
    let result = finish_activation(result, true, |_| {
        panic!("replaced window must not be focused")
    });
    assert_eq!(result.process_instance.as_deref(), Some("owned-generation"));
    assert!(result.suggestion.unwrap().contains("not confirmed"));
}
