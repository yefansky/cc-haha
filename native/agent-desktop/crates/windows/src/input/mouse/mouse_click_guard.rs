//! Click delivery/release-guard state.
//!
//! Arms only after an accepted mouse-down. Explicit finalization records the
//! corrective up acceptance; Drop remains a fallback without ACK authority.

use crate::input::mouse::mouse_send::{button_input, post_mouse_inputs};
use crate::input::release_state::ReleaseState;

pub(crate) const CLICK_SUGGESTION: &str = "Inspect whether a mouse button may still be held before retrying; the emergency release was posted without an OS acknowledgement";

pub(crate) struct ClickReleaseGuard {
    up_flag: u32,
    state: ReleaseState,
    ticket: crate::input::release_ack::Ticket,
    finalized: bool,
}

impl ClickReleaseGuard {
    pub(crate) fn new(up_flag: u32) -> Self {
        Self {
            up_flag,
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

    pub(crate) fn should_release(&self) -> bool {
        self.state.should_release()
    }

    pub(crate) fn finalize(&mut self) -> Result<(), agent_desktop_core::AdapterError> {
        if self.finalized {
            return Ok(());
        }
        let release = if self.should_release() {
            crate::input::release_ack::cleanup(|| post_mouse_inputs(&[button_input(self.up_flag)]))
        } else {
            Ok(())
        };
        if release.is_ok() {
            self.disarm();
        }
        if release.is_err() {
            self.ticket.failed();
        }
        self.ticket.finish();
        self.finalized = true;
        release
    }
}

impl Drop for ClickReleaseGuard {
    fn drop(&mut self) {
        if self.finalized || !self.should_release() {
            return;
        }
        let _ = post_mouse_inputs(&[button_input(self.up_flag)]);
    }
}

#[cfg(all(test, target_os = "windows"))]
#[path = "mouse_click_guard_tests.rs"]
mod tests;
