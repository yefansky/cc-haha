use super::*;
use agent_desktop_core::system::{launch_options::LaunchOptions, launch_result::LaunchResult};
use agent_desktop_core::{
    ActionOps, AdapterError, Deadline, InputOps, InteractionLease, ObservationOps, ProcessId,
    SystemOps,
};
use clap::Parser;
use std::sync::Mutex;

#[derive(Default)]
struct Boundary {
    calls: Mutex<Vec<bool>>,
}
impl ObservationOps for Boundary {}
impl ActionOps for Boundary {}
impl InputOps for Boundary {}
impl SystemOps for Boundary {
    fn acquire_interaction_lease(
        &self,
        deadline: Deadline,
    ) -> Result<InteractionLease, AdapterError> {
        InteractionLease::guarded(deadline, ())
    }
    fn launch_app(
        &self,
        _id: &str,
        options: &LaunchOptions,
        _lease: &InteractionLease,
    ) -> Result<LaunchResult, AdapterError> {
        self.calls.lock().unwrap().push(options.activate);
        Ok(LaunchResult {
            app: "Owned.exe".into(),
            pid: ProcessId::new(4242),
            process_instance: Some("owned".into()),
            window: None,
            cdp: None,
            renderer: None,
            suggestion: None,
        })
    }
}

fn args(activate: bool) -> LaunchArgs {
    let mut args = vec!["launch", "Owned.exe"];
    if activate {
        args.push("--activate");
    }
    LaunchArgs::try_parse_from(args).unwrap()
}

#[test]
fn headless_activate_refuses_before_any_launch_or_attach() {
    let boundary = Boundary::default();
    let error = launch(
        args(true),
        &boundary,
        &agent_desktop_core::CommandContext::default(),
    )
    .unwrap_err();
    assert_eq!(error.code(), "POLICY_DENIED");
    assert!(boundary.calls.lock().unwrap().is_empty());
}

#[test]
fn explicit_headed_activate_reaches_launch_once_with_flag_intact() {
    let boundary = Boundary::default();
    launch(
        args(true),
        &boundary,
        &agent_desktop_core::CommandContext::default().with_headed(true),
    )
    .unwrap();
    assert_eq!(*boundary.calls.lock().unwrap(), vec![true]);
}

#[test]
fn default_headless_launch_still_forwards_false_without_focus_request() {
    let boundary = Boundary::default();
    launch(
        args(false),
        &boundary,
        &agent_desktop_core::CommandContext::default(),
    )
    .unwrap();
    assert_eq!(*boundary.calls.lock().unwrap(), vec![false]);
}
