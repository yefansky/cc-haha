use super::*;
use crate::cli::Cli;
use agent_desktop_core::{
    ActionOps, ActionResult, AdapterError, Deadline, InputOps, InteractionLease, ObservationOps,
    SystemOps, WindowInfo,
};
use clap::Parser;
use std::sync::Mutex;
#[derive(Default)]
struct Recording {
    calls: Mutex<Vec<String>>,
}
impl ObservationOps for Recording {}
impl ActionOps for Recording {}
impl SystemOps for Recording {
    fn acquire_interaction_lease(&self, d: Deadline) -> Result<InteractionLease, AdapterError> {
        InteractionLease::guarded(d, ())
    }
}
impl InputOps for Recording {
    fn text_input(
        &self,
        t: &str,
        w: Option<&WindowInfo>,
        _: &InteractionLease,
    ) -> Result<ActionResult, AdapterError> {
        assert!(w.is_none());
        self.calls.lock().unwrap().push(t.into());
        Ok(ActionResult::delivered_unverified("text-input"))
    }
}
#[test]
fn cli_and_json_batch_reach_the_same_no_ref_text_input_dispatch() {
    let adapter = Recording::default();
    let permissions = PermissionReport::default();
    let context = CommandContext::default().with_headed(true);
    let command = Cli::try_parse_from(["agent-desktop", "--headed", "text-input", "中文😀"])
        .unwrap()
        .command
        .unwrap();
    let result = dispatch(command, &adapter, &permissions, &context).unwrap();
    assert_eq!(result["disposition"]["delivery"], "delivered_unverified");
    let command = crate::batch::parse_command(agent_desktop_core::commands::batch::BatchCommand {
        command: "text-input".into(),
        session: None,
        args: serde_json::json!({"text":"第二段"}),
    })
    .unwrap();
    dispatch(command, &adapter, &permissions, &context).unwrap();
    assert_eq!(*adapter.calls.lock().unwrap(), vec!["中文😀", "第二段"]);
}
