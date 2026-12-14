//! Host-owned observation, scoped to the existing synchronous command/batch.
use crate::{AdapterError, AppError, CaptureMetadata, DeliverySemantics, ErrorCode};
use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    sync::{Arc, OnceLock},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObservationBinding {
    pub observation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture: Option<CaptureMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    #[serde(skip, default)]
    topology: Arc<OnceLock<Result<(), AdapterError>>>,
}
impl ObservationBinding {
    pub fn parse(json: &str) -> Result<Self, AppError> {
        let value: Self = serde_json::from_str(json)
            .map_err(|_| AppError::invalid_input("Invalid --observation JSON"))?;
        if value.observation_id.is_empty()
            || value.observation_id.len() > 256
            || (value.capture.is_none() && value.snapshot_id.is_none())
        {
            return Err(AppError::invalid_input(
                "Observation needs an id and a capture or snapshot source",
            ));
        }
        Ok(value)
    }
    pub fn stale(&self, reason: &str) -> AdapterError {
        AdapterError::new(ErrorCode::StaleRef,"The observed desktop facts could not be confirmed before physical input")
   .with_details(serde_json::json!({"kind":"observation_stale","reason":reason,"observation_id":self.observation_id,"retryable":false}))
   .with_suggestion("Take a fresh observation before choosing the next input; this old observation was not retried")
   .with_disposition(DeliverySemantics::not_delivered())
    }
    pub fn record_topology(&self, read: impl FnOnce() -> Result<(), AdapterError>) {
        self.topology.get_or_init(read);
    }
    pub fn topology_result(&self) -> Option<&Result<(), AdapterError>> {
        self.topology.get()
    }
    pub fn verify_snapshot(&self, snapshot: &str) -> Result<(), AdapterError> {
        if self
            .snapshot_id
            .as_deref()
            .is_some_and(|expected| expected != snapshot)
        {
            Err(self.stale("snapshot_changed"))
        } else {
            Ok(())
        }
    }
}
thread_local! {
 static CURRENT:RefCell<Option<Arc<ObservationBinding>>>=const{RefCell::new(None)};
 static TARGET:RefCell<Option<String>>=const{RefCell::new(None)};
}
pub fn current_observation() -> Option<Arc<ObservationBinding>> {
    CURRENT.with(|cell| cell.borrow().clone())
}
pub fn current_target_window() -> Option<String> {
    TARGET.with(|cell| cell.borrow().clone())
}
pub struct ObservationScope {
    previous: Option<Arc<ObservationBinding>>,
    target: Option<String>,
}
impl ObservationScope {
    pub fn enter(binding: Option<Arc<ObservationBinding>>) -> Self {
        Self {
            previous: CURRENT.with(|cell| cell.replace(binding)),
            target: TARGET.with(|cell| cell.replace(None)),
        }
    }
}
impl Drop for ObservationScope {
    fn drop(&mut self) {
        CURRENT.with(|cell| cell.replace(self.previous.take()));
        TARGET.with(|cell| cell.replace(self.target.take()));
    }
}
pub struct TargetWindowScope {
    previous: Option<String>,
}
pub fn bind_target_window(id: Option<&str>) -> TargetWindowScope {
    TargetWindowScope {
        previous: TARGET.with(|cell| cell.replace(id.map(str::to_owned))),
    }
}
impl Drop for TargetWindowScope {
    fn drop(&mut self) {
        TARGET.with(|cell| cell.replace(self.previous.take()));
    }
}

#[cfg(test)]
#[path = "observation_tests.rs"]
mod tests;
