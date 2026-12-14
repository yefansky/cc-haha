use super::*;
use crate::{
    ActionResult, Deadline, InteractionLease, WindowInfo,
    adapter::{ActionOps, InputOps, ObservationOps, SystemOps},
};
use std::sync::Mutex;
#[derive(Default)]
struct Recording {
    calls: Mutex<Vec<String>>,
}
impl ObservationOps for Recording {}
impl ActionOps for Recording {}
impl SystemOps for Recording {
    fn acquire_interaction_lease(
        &self,
        deadline: Deadline,
    ) -> Result<InteractionLease, AdapterError> {
        InteractionLease::guarded(deadline, ())
    }
    fn focus_window(&self, _: &WindowInfo, _: &InteractionLease) -> Result<(), AdapterError> {
        panic!("text input must never focus a window")
    }
}
impl InputOps for Recording {
    fn text_input(
        &self,
        text: &str,
        window: Option<&WindowInfo>,
        _: &InteractionLease,
    ) -> Result<ActionResult, AdapterError> {
        assert!(window.is_none());
        self.calls.lock().unwrap().push(text.into());
        Ok(ActionResult::delivered_unverified("text-input"))
    }
}
#[test]
fn current_focus_input_does_not_require_a_control_ref_or_app_inventory() {
    let adapter = Recording::default();
    let result = execute(
        TextInputArgs {
            text: "中文😀".into(),
            window_id: None,
        },
        &adapter,
        &CommandContext::default().with_headed(true),
    )
    .unwrap();
    assert_eq!(*adapter.calls.lock().unwrap(), vec!["中文😀"]);
    assert_eq!(result["disposition"]["delivery"], "delivered_unverified");
}
#[test]
fn headless_text_input_refuses_before_dispatch() {
    let adapter = Recording::default();
    let error = execute(
        TextInputArgs {
            text: "text".into(),
            window_id: None,
        },
        &adapter,
        &CommandContext::default(),
    )
    .unwrap_err();
    assert_eq!(error.code(), "POLICY_DENIED");
    assert!(adapter.calls.lock().unwrap().is_empty());
}
