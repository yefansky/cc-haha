//! SendInput acceptance is reported separately from application effects.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct KeyboardInputEvent {
    pub(crate) vk: u16,
    pub(crate) scan: u16,
    pub(crate) flags: u32,
}

pub(crate) fn post_keyboard_inputs(
    events: &[KeyboardInputEvent],
) -> Result<(), agent_desktop_core::AdapterError> {
    let (accepted, error) = imp::post_keyboard_inputs(events);
    crate::input::release_ack::keyboard(events, accepted);
    crate::input::send_count::posted(events.len(), accepted, error)
}

pub(crate) fn key_is_down(vk: u16) -> bool {
    imp::key_is_down(vk)
}

#[cfg(target_os = "windows")]
mod imp {
    use super::KeyboardInputEvent;

    pub(super) fn post_keyboard_inputs(events: &[KeyboardInputEvent]) -> (usize, u32) {
        #[cfg(test)]
        {
            (super::keyboard_send_fake_sink::record(events), 0)
        }
        #[cfg(not(test))]
        {
            native::send(events)
        }
    }

    pub(super) fn key_is_down(vk: u16) -> bool {
        #[cfg(test)]
        {
            super::key_state_fake_sink::is_down(vk)
        }
        #[cfg(not(test))]
        {
            native::key_is_down(vk)
        }
    }

    #[cfg(not(test))]
    mod native {
        use super::KeyboardInputEvent;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, SendInput,
        };

        pub(super) fn send(events: &[KeyboardInputEvent]) -> (usize, u32) {
            if events.is_empty() {
                return (0, 0);
            }
            let raw: Vec<INPUT> = events.iter().copied().map(to_raw).collect();
            unsafe {
                let accepted = SendInput(
                    raw.len() as u32,
                    raw.as_ptr(),
                    core::mem::size_of::<INPUT>() as i32,
                ) as usize;
                (accepted, windows_sys::Win32::Foundation::GetLastError())
            }
        }

        pub(super) fn key_is_down(vk: u16) -> bool {
            let state = unsafe { GetAsyncKeyState(i32::from(vk)) };
            (state as u16 & 0x8000) != 0
        }

        fn to_raw(event: KeyboardInputEvent) -> INPUT {
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: event.vk,
                        wScan: event.scan,
                        dwFlags: event.flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::KeyboardInputEvent;

    pub(super) fn post_keyboard_inputs(_events: &[KeyboardInputEvent]) -> (usize, u32) {
        (0, 0)
    }

    pub(super) fn key_is_down(_vk: u16) -> bool {
        false
    }
}

crate::input::define_input_fake_sink!(
    keyboard_send_fake_sink,
    crate::input::keyboard::keyboard_send::KeyboardInputEvent
);

#[cfg(all(test, target_os = "windows"))]
pub(crate) mod key_state_fake_sink {
    use std::cell::RefCell;
    use std::collections::HashSet;

    thread_local! {
        static DOWN: RefCell<HashSet<u16>> = RefCell::new(HashSet::new());
    }

    pub(crate) fn reset() {
        DOWN.with(|cell| cell.borrow_mut().clear());
    }

    pub(crate) fn set_down(vk: u16) {
        DOWN.with(|cell| cell.borrow_mut().insert(vk));
    }

    pub(super) fn is_down(vk: u16) -> bool {
        DOWN.with(|cell| cell.borrow().contains(&vk))
    }
}
