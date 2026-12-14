use crate::ref_action::{
    ref_action_single::execute_single_shot, ref_action_wait_context::RefActionWaitContext,
};
use crate::{
    Action, ActionOps, ActionRequest, ActionResult, AdapterError, AppError, CommandContext,
    Deadline, InputOps, InteractionLease, ObservationOps, RefEntry, SystemOps, WindowInfo,
};
use std::sync::atomic::{AtomicUsize, Ordering};
#[derive(Default)]
struct Adapter {
    focus: AtomicUsize,
}
impl ObservationOps for Adapter {}
impl ActionOps for Adapter {}
impl InputOps for Adapter {}
impl SystemOps for Adapter {
    fn resolve_window_strict(
        &self,
        w: &WindowInfo,
        _: Deadline,
    ) -> Result<WindowInfo, AdapterError> {
        Ok(w.clone())
    }
    fn focus_window(&self, _: &WindowInfo, _: &InteractionLease) -> Result<(), AdapterError> {
        self.focus.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}
fn entry() -> RefEntry {
    serde_json::from_value(serde_json::json!({"pid":7,"process_instance":"instance","role":"textfield","name":"editor","available_actions":["SetValue"],"source_window_id":"w-1","source_surface":"window"})).unwrap()
}
fn execute(
    adapter: &Adapter,
    context: &CommandContext,
    action: Action,
) -> Result<ActionResult, AdapterError> {
    let entry = entry();
    let deadline = Deadline::after(5000).unwrap();
    let lease = InteractionLease::guarded(deadline, ()).unwrap();
    let _scope = context.enter_observation();
    execute_single_shot(
        RefActionWaitContext {
            adapter,
            entry: &entry,
            ref_id: "@source:e1",
            context,
        },
        ActionRequest::headed(action),
        deadline,
        &lease,
        |_, request, _| {
            if context.observation().is_some() {
                assert_eq!(
                    crate::context::observation::current_target_window().as_deref(),
                    Some("w-1")
                );
            }
            Ok::<_, AppError>(ActionResult::delivered_unverified(request.action.name()))
        },
    )
}
#[test]
fn guarded_semantic_ref_dispatch_does_not_raise_a_background_window() {
    let adapter = Adapter::default();
    let context = CommandContext::default()
        .with_observation_json(Some(
            r#"{"observation_id":"controls","snapshot_id":"source"}"#,
        ))
        .unwrap();
    execute(&adapter, &context, Action::SetValue("value".into())).unwrap();
    assert_eq!(adapter.focus.load(Ordering::SeqCst), 0);
}
#[test]
fn guarded_physical_ref_dispatch_leaves_focus_decision_to_the_backend() {
    let adapter = Adapter::default();
    let context = CommandContext::default()
        .with_observation_json(Some(
            r#"{"observation_id":"controls","snapshot_id":"source"}"#,
        ))
        .unwrap();
    execute(&adapter, &context, Action::TypeText("value".into())).unwrap();
    assert_eq!(adapter.focus.load(Ordering::SeqCst), 0);
}
#[test]
fn an_unguarded_existing_ref_keeps_its_previous_focus_behavior() {
    let adapter = Adapter::default();
    execute(
        &adapter,
        &CommandContext::default(),
        Action::TypeText("value".into()),
    )
    .unwrap();
    assert_eq!(adapter.focus.load(Ordering::SeqCst), 1);
}
