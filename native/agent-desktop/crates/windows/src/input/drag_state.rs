//! Drag delivery/release-guard state.
//!
//! A `MouseInputEvent` batch is plain data - unlike macOS's `CGEvent`-backed
//! guard, constructing the corrective batch here cannot fail. The guard
//! arms immediately before the first committed injection (mouse-down) and
//! disarms only after the final release is accepted. Explicit finalization
//! corrects at the origin and records acceptance; Drop is a final fallback
//! and never establishes an ACK. OS acceptance is not application delivery.

use agent_desktop_core::AdapterError;

use crate::input::mouse::mouse_coord::NormalizedPoint;
use crate::input::mouse::mouse_send::{
    MOUSEEVENTF_LEFTUP, button_input, move_input, post_mouse_inputs,
};
use crate::input::release_state::ReleaseState;

const SUGGESTION: &str = "Inspect the source and destination before retrying; the emergency release was posted without an OS acknowledgement";

pub(crate) struct DragReleaseGuard {
    origin: NormalizedPoint,
    state: ReleaseState,
    ticket: crate::input::release_ack::Ticket,
    finalized: bool,
}

impl DragReleaseGuard {
    pub(crate) fn new(origin: NormalizedPoint) -> Self {
        Self {
            origin,
            state: ReleaseState::default(),
            ticket: crate::input::release_ack::Ticket::new(),
            finalized: false,
        }
    }

    pub(crate) fn arm(&mut self) {
        self.state.arm();
    }

    pub(crate) fn disarm(&mut self) {
        self.state.disarm();
    }

    pub(crate) fn mark_delivered(&mut self) {
        self.state.mark_delivered();
    }

    pub(crate) fn should_release(&self) -> bool {
        self.state.should_release()
    }

    pub(crate) fn enrich_error(&self, error: AdapterError) -> AdapterError {
        self.state.enrich_error(error, SUGGESTION)
    }
    pub(crate) fn finalize(&mut self) -> Result<(), AdapterError> {
        if self.finalized {
            return Ok(());
        }
        let result = if self.should_release() {
            crate::input::release_ack::cleanup(|| {
                post_mouse_inputs(&[move_input(self.origin), button_input(MOUSEEVENTF_LEFTUP)])
            })
        } else {
            Ok(())
        };
        if result.is_ok() {
            self.disarm();
        }
        if result.is_err() {
            self.ticket.failed();
        }
        self.ticket.finish();
        self.finalized = true;
        result
    }
}

impl Drop for DragReleaseGuard {
    fn drop(&mut self) {
        if self.finalized || !self.should_release() {
            return;
        }
        let _ = post_mouse_inputs(&[move_input(self.origin), button_input(MOUSEEVENTF_LEFTUP)]);
    }
}

#[cfg(all(test, target_os = "windows"))]
#[path = "drag_state_tests.rs"]
mod tests;
