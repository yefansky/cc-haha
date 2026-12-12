//! Real command execution with only the OS adapter replaced. No native shell,
//! UIA provider, input, protocol handler or notification service is started.
use std::sync::Mutex;

use crate::adapter::{ActionOps, InputOps, ObservationOps, SystemOps};
use crate::commands::{
    dismiss_all_notifications, dismiss_notification, list_notifications, notification_action,
};
use crate::{
    ActionResult, AdapterError, AppError, CommandContext, Deadline, DeliverySemantics,
    DismissAllNotificationsRequest, DismissNotificationRequest, ErrorCode, InteractionLease,
    InteractionPolicy, NotificationActionRequest, NotificationFilter, NotificationInfo,
};

#[derive(Debug, PartialEq)]
enum Call {
    Lease,
    List(Option<String>, Option<String>, Option<usize>, bool),
    Dismiss(usize, Option<String>, Option<String>, Option<String>),
    Bulk(Option<String>),
    Action(usize, String, Option<String>, Option<String>),
}

struct Boundary {
    calls: Mutex<Vec<Call>>,
    observed: NotificationInfo,
    failure: Option<AdapterError>,
    invokes: Mutex<usize>,
}

impl Boundary {
    fn new() -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            observed: owned(5, "Task receipt"),
            failure: None,
            invokes: Mutex::new(0),
        }
    }
    fn record(&self, call: Call) {
        self.calls.lock().unwrap().push(call);
    }
    fn check(&self) -> Result<(), AdapterError> {
        self.failure.clone().map_or(Ok(()), Err)
    }
    fn invoke(&self) {
        *self.invokes.lock().unwrap() += 1;
    }
}
impl ObservationOps for Boundary {}
impl ActionOps for Boundary {}
impl InputOps for Boundary {}
impl SystemOps for Boundary {
    fn acquire_interaction_lease(
        &self,
        deadline: Deadline,
    ) -> Result<InteractionLease, AdapterError> {
        self.record(Call::Lease);
        InteractionLease::guarded(deadline, ())
    }
    fn list_notifications(
        &self,
        filter: &NotificationFilter,
        policy: InteractionPolicy,
        deadline: Deadline,
        lease: Option<&InteractionLease>,
    ) -> Result<Vec<NotificationInfo>, AdapterError> {
        assert!(policy.allow_focus_steal);
        assert!(lease.is_some());
        assert_eq!(lease.unwrap().deadline(), deadline);
        self.record(Call::List(
            filter.app.clone(),
            filter.text.clone(),
            filter.limit,
            lease.is_some(),
        ));
        self.check()?;
        // This is the scripted UIA observation, not a second filter implementation.
        Ok(vec![self.observed.clone()])
    }
    fn dismiss_notification(
        &self,
        request: DismissNotificationRequest<'_>,
        lease: &InteractionLease,
    ) -> Result<NotificationInfo, AdapterError> {
        assert!(request.policy.allow_focus_steal);
        lease.deadline().ensure_remaining()?;
        self.record(Call::Dismiss(
            request.index,
            request.app_filter.map(String::from),
            request.identity.expected_app.clone(),
            request.identity.expected_title.clone(),
        ));
        self.check()?;
        // Reuse the production identity check against a scripted freshly observed row.
        crate::verify_notification_identity(request.index, Some(request.identity), &self.observed)?;
        self.invoke();
        Ok(self.observed.clone())
    }
    fn dismiss_all_notifications(
        &self,
        request: DismissAllNotificationsRequest<'_>,
        lease: &InteractionLease,
    ) -> Result<(Vec<NotificationInfo>, Vec<String>), AdapterError> {
        assert!(request.policy.allow_focus_steal);
        lease.deadline().ensure_remaining()?;
        self.record(Call::Bulk(request.app_filter.map(String::from)));
        self.check()?;
        self.invoke();
        Ok((
            vec![self.observed.clone()],
            vec!["#8: still present".into()],
        ))
    }
    fn notification_action(
        &self,
        request: NotificationActionRequest<'_>,
        lease: &InteractionLease,
    ) -> Result<ActionResult, AdapterError> {
        assert!(request.policy.allow_focus_steal);
        lease.deadline().ensure_remaining()?;
        self.record(Call::Action(
            request.index,
            request.action_name.into(),
            request.identity.expected_app.clone(),
            request.identity.expected_title.clone(),
        ));
        self.check()?;
        crate::verify_notification_identity(request.index, Some(request.identity), &self.observed)?;
        self.invoke();
        // Invoke alone is not an application ACK. The command must preserve this.
        Ok(ActionResult::delivered_unverified(request.action_name))
    }
}

fn owned(index: usize, title: &str) -> NotificationInfo {
    NotificationInfo {
        index,
        app_name: "Owned nonce app".into(),
        title: title.into(),
        body: Some("Task-only fixture".into()),
        actions: vec!["Confirm nonce".into()],
    }
}
fn headed() -> CommandContext {
    CommandContext::default().with_headed(true)
}
fn dismiss_args() -> dismiss_notification::DismissNotificationArgs {
    dismiss_notification::DismissNotificationArgs {
        index: 5,
        app: Some("Owned nonce app".into()),
        expected_app: Some("Owned nonce app".into()),
        expected_title: Some("Task receipt".into()),
    }
}
fn action_args() -> notification_action::NotificationActionArgs {
    notification_action::NotificationActionArgs {
        index: 5,
        action: "Confirm nonce".into(),
        expected_app: Some("Owned nonce app".into()),
        expected_title: Some("Task receipt".into()),
    }
}

#[test]
fn list_forwards_app_text_limit_and_lease_without_reindexing_the_observation() {
    let boundary = Boundary::new();
    let result = list_notifications::execute(
        list_notifications::ListNotificationsArgs {
            app: Some("Owned nonce app".into()),
            text: Some("Task receipt".into()),
            limit: Some(1),
        },
        &boundary,
        &headed(),
    )
    .unwrap();
    assert_eq!(result["count"], 1);
    assert_eq!(result["notifications"][0]["index"], 5);
    assert_eq!(result["notifications"][0]["title"], "Task receipt");
    assert_eq!(
        *boundary.calls.lock().unwrap(),
        vec![
            Call::Lease,
            Call::List(
                Some("Owned nonce app".into()),
                Some("Task receipt".into()),
                Some(1),
                true
            )
        ]
    );
    assert_eq!(*boundary.invokes.lock().unwrap(), 0);
}

#[test]
fn listed_identity_and_global_index_reach_one_dismiss_unchanged() {
    let boundary = Boundary::new();
    let result = dismiss_notification::execute(dismiss_args(), &boundary, &headed()).unwrap();
    assert_eq!(result["dismissed"]["index"], 5);
    assert_eq!(result["dismissed"]["app_name"], "Owned nonce app");
    assert_eq!(
        *boundary.calls.lock().unwrap(),
        vec![
            Call::Lease,
            Call::Dismiss(
                5,
                Some("Owned nonce app".into()),
                Some("Owned nonce app".into()),
                Some("Task receipt".into())
            )
        ]
    );
    assert_eq!(*boundary.invokes.lock().unwrap(), 1);
}

#[test]
fn reordered_notification_is_refused_before_dismiss_or_action_invocation() {
    let boundary = Boundary {
        observed: owned(5, "Different arrival"),
        ..Boundary::new()
    };
    let error = dismiss_notification::execute(dismiss_args(), &boundary, &headed()).unwrap_err();
    assert_eq!(error.code(), "NOTIFICATION_NOT_FOUND");
    let error = notification_action::execute(action_args(), &boundary, &headed()).unwrap_err();
    assert_eq!(error.code(), "NOTIFICATION_NOT_FOUND");
    assert_eq!(*boundary.invokes.lock().unwrap(), 0);
    assert!(!error.to_string().contains("Different arrival"));
    assert_eq!(
        boundary.calls.lock().unwrap().len(),
        4,
        "one lease and one OS call per command, no retry"
    );
}

#[test]
fn app_scoped_bulk_dispatches_once_and_preserves_partial_failure_counts() {
    let boundary = Boundary::new();
    let result = dismiss_all_notifications::execute(
        dismiss_all_notifications::DismissAllNotificationsArgs {
            app: Some("Owned nonce app".into()),
        },
        &boundary,
        &headed(),
    )
    .unwrap();
    assert_eq!(result["dismissed_count"], 1);
    assert_eq!(result["failed_count"], 1);
    assert_eq!(result["failures"][0], "#8: still present");
    assert_eq!(
        *boundary.calls.lock().unwrap(),
        vec![Call::Lease, Call::Bulk(Some("Owned nonce app".into()))]
    );
    assert_eq!(*boundary.invokes.lock().unwrap(), 1);
}

#[test]
fn action_forwards_the_exact_offered_name_and_does_not_invent_an_application_ack() {
    let boundary = Boundary::new();
    let result = notification_action::execute(action_args(), &boundary, &headed()).unwrap();
    assert_eq!(
        result,
        serde_json::to_value(ActionResult::delivered_unverified("Confirm nonce")).unwrap()
    );
    assert_eq!(
        *boundary.calls.lock().unwrap(),
        vec![
            Call::Lease,
            Call::Action(
                5,
                "Confirm nonce".into(),
                Some("Owned nonce app".into()),
                Some("Task receipt".into())
            )
        ]
    );
    assert_eq!(*boundary.invokes.lock().unwrap(), 1);
}

#[test]
fn timed_out_read_preserves_deadline_evidence_and_never_retries_or_mutates() {
    let boundary = Boundary {
        failure: Some(
            AdapterError::timeout("UIA read timed out")
                .with_details(serde_json::json!({"kind":"deadline","timeout_ms":5000}))
                .with_disposition(DeliverySemantics::not_delivered()),
        ),
        ..Boundary::new()
    };
    let error = list_notifications::execute(
        list_notifications::ListNotificationsArgs {
            app: Some("Owned nonce app".into()),
            text: None,
            limit: None,
        },
        &boundary,
        &headed(),
    )
    .unwrap_err();
    let AppError::Adapter(error) = error else {
        panic!("adapter error preserved")
    };
    assert_eq!(error.code, ErrorCode::Timeout);
    assert_eq!(error.details.unwrap()["kind"], "deadline");
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
    assert_eq!(boundary.calls.lock().unwrap().len(), 2);
    assert_eq!(*boundary.invokes.lock().unwrap(), 0);
}

#[test]
fn failed_action_preserves_delivery_evidence_and_is_not_replayed() {
    let boundary = Boundary {
        failure: Some(
            AdapterError::new(ErrorCode::ActionFailed, "invoke accepted, effect unknown")
                .with_disposition(DeliverySemantics::delivered_unverified()),
        ),
        ..Boundary::new()
    };
    let error = notification_action::execute(action_args(), &boundary, &headed()).unwrap_err();
    let AppError::Adapter(error) = error else {
        panic!("adapter error preserved")
    };
    assert_eq!(error.code, ErrorCode::ActionFailed);
    assert_eq!(error.disposition, DeliverySemantics::delivered_unverified());
    assert_eq!(boundary.calls.lock().unwrap().len(), 2);
    assert_eq!(*boundary.invokes.lock().unwrap(), 0);
}
