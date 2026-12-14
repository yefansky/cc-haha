//! CLI/context/batch half of the wire proof. This adapter never calls Win32.
use super::*;
use crate::cli::Cli;
use agent_desktop_core::{
    ActionOps, AdapterError, Deadline, InputOps, InteractionLease, MouseEvent, ObservationOps,
    OperationReport, OperationTarget, SystemOps,
};
use clap::Parser;
use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering},
};
#[derive(Default)]
struct Recorder {
    seen: Mutex<Vec<String>>,
    reads: AtomicUsize,
}
impl ObservationOps for Recorder {}
impl ActionOps for Recorder {}
impl InputOps for Recorder {
    fn mouse_event(
        &self,
        event: MouseEvent,
        _: &InteractionLease,
    ) -> Result<OperationReport, AdapterError> {
        let observation = agent_desktop_core::context::observation::current_observation()
            .expect("same source reached input boundary");
        let mut seen = self.seen.lock().unwrap();
        seen.push(observation.observation_id.clone());
        if seen.len() == 2 {
            return Err(observation.stale("point_occluded"));
        }
        Ok(OperationReport::delivered_unverified(
            "mouse-click",
            OperationTarget::Pointer { point: event.point },
        ))
    }
}
impl SystemOps for Recorder {
    fn acquire_interaction_lease(&self, d: Deadline) -> Result<InteractionLease, AdapterError> {
        InteractionLease::guarded(d, ())
    }
    fn prepare_observation(
        &self,
        o: &agent_desktop_core::context::observation::ObservationBinding,
        _: Deadline,
    ) {
        o.record_topology(|| {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
    }
}
#[test]
fn cli_context_and_native_batch_keep_one_observation_and_stop_the_tail() {
    let json = r#"{"observation_id":"host-observation","snapshot_id":"source"}"#;
    let batch = r#"[{"command":"mouse-click","args":{"xy":"10,10"}},{"command":"mouse-click","args":{"xy":"10,10"}},{"command":"mouse-click","args":{"xy":"10,10"}}]"#;
    let cli = Cli::try_parse_from([
        "agent-desktop",
        "--headed",
        "--observation",
        json,
        "batch",
        batch,
        "--stop-on-error",
    ])
    .unwrap();
    let context = CommandContext::default()
        .with_observation_json(cli.observation.as_deref())
        .unwrap()
        .with_headed(cli.interaction.headed);
    let adapter = Recorder::default();
    let result = dispatch(
        cli.command.unwrap(),
        &adapter,
        &PermissionReport::default(),
        &context,
    )
    .unwrap();
    assert_eq!(
        *adapter.seen.lock().unwrap(),
        vec!["host-observation", "host-observation"]
    );
    assert_eq!(adapter.reads.load(Ordering::SeqCst), 1);
    assert_eq!(result["completed_entries"], 2);
    assert_eq!(result["not_started_entries"], 1);
    assert_eq!(
        result["results"][1]["error"]["details"]["kind"],
        "observation_stale"
    );
    assert!(
        agent_desktop_core::context::observation::current_observation().is_none(),
        "scope restores after the command"
    );
}
