use super::*;
#[test]
fn mismatched_ref_snapshot_is_rejected_before_loading_another_source() {
    let observation =
        ObservationBinding::parse(r#"{"observation_id":"obs","snapshot_id":"source"}"#).unwrap();
    let error = observation.verify_snapshot("different").unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
    assert_eq!(error.details.unwrap()["kind"], "observation_stale");
}
#[test]
fn malformed_or_sourceless_host_observation_is_unsent() {
    for json in [
        "{}",
        r#"{"observation_id":"o"}"#,
        r#"{"observation_id":"o","snapshot_id":"s","unknown":true}"#,
    ] {
        assert!(ObservationBinding::parse(json).is_err());
    }
}
#[test]
fn guard_failure_is_not_retried_internally_against_the_same_observation() {
    let observation =
        ObservationBinding::parse(r#"{"observation_id":"obs","snapshot_id":"source"}"#).unwrap();
    let error = observation.stale("point_occluded");
    assert!(!error.permits_retry_by_default());
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
}
