//! Only accepted modifier edges are owned by this pointer operation.
use crate::input::keyboard::keyboard_event::{key_input, modifier_vk};
use crate::input::keyboard::keyboard_send::post_keyboard_inputs;
use agent_desktop_core::{AdapterError, Modifier};

#[derive(Debug)]
pub(crate) struct ModifierGuard {
    held: Vec<u16>,
    ticket: crate::input::release_ack::Ticket,
    finalized: bool,
}
impl ModifierGuard {
    pub(crate) fn release(&mut self) -> Result<(), AdapterError> {
        let mut first_error = None;
        for vk in std::mem::take(&mut self.held).into_iter().rev() {
            if let Err(error) = post_keyboard_inputs(&[key_input(vk, true)]) {
                self.held.push(vk);
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }
    pub(crate) fn finalize(&mut self, corrective: bool) -> Result<(), AdapterError> {
        if self.finalized {
            return Ok(());
        }
        let result = if corrective {
            crate::input::release_ack::cleanup(|| self.release())
        } else {
            let normal = self.release();
            if normal.is_err() {
                let _ = crate::input::release_ack::cleanup(|| self.release());
            }
            normal
        };
        if !self.held.is_empty() {
            self.ticket.failed();
        }
        self.ticket.finish();
        self.finalized = true;
        result
    }
}
impl Drop for ModifierGuard {
    fn drop(&mut self) {
        if !self.finalized {
            let _ = self.release();
        }
    }
}
pub(crate) fn press_modifiers(modifiers: &[Modifier]) -> Result<ModifierGuard, AdapterError> {
    let mut guard = ModifierGuard {
        held: Vec::new(),
        ticket: crate::input::release_ack::Ticket::new(),
        finalized: false,
    };
    for modifier in modifiers {
        let vk = modifier_vk(modifier);
        if let Err(error) = post_keyboard_inputs(&[key_input(vk, false)]) {
            let _ = guard.finalize(true);
            return Err(error);
        }
        if !guard.held.contains(&vk) {
            guard.held.push(vk);
        }
    }
    Ok(guard)
}
#[cfg(all(test, target_os = "windows"))]
#[path = "mouse_modifier_tests.rs"]
mod tests;
