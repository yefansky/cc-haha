//! Invocation-local evidence, separate from application-effect delivery.
//! Nothing persists across processes; an empty new invocation proves nothing
//! about a previous child. Drop cleanup is deliberately insufficient evidence.
use super::{keyboard::keyboard_send::KeyboardInputEvent, mouse::mouse_send::*};
use serde_json::{Value, json};
use std::{cell::RefCell, rc::Rc};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Edge {
    Keyboard(u16, u16, u32),
    Button(u32),
}
#[derive(Debug)]
struct Invocation {
    session: String,
    physical: bool,
    covered: bool,
    failed: bool,
    open: usize,
    owned: Vec<Edge>,
    cleanup_depth: usize,
    cleanup_requested: usize,
    cleanup_accepted: usize,
}
thread_local! { static CURRENT: RefCell<Option<Rc<RefCell<Invocation>>>> = const { RefCell::new(None) }; }
pub fn begin(session: &str) {
    CURRENT.with(|cell| {
        cell.replace(Some(Rc::new(RefCell::new(Invocation {
            session: session.into(),
            physical: false,
            covered: true,
            failed: false,
            open: 0,
            owned: Vec::new(),
            cleanup_depth: 0,
            cleanup_requested: 0,
            cleanup_accepted: 0,
        }))))
    });
}
pub fn take() -> Option<Value> {
    let state = CURRENT.with(|cell| cell.take())?;
    let state = state.borrow();
    if !state.physical || !state.covered {
        return None;
    }
    Some(
        json!({"scope":"invocation_owned","native_session_id":state.session,
        "status":if state.open == 0 && state.owned.is_empty() && !state.failed {"confirmed"} else {"unconfirmed"},
        "owned_remaining":state.owned.len(),"cleanup_requested_events":state.cleanup_requested,
        "cleanup_accepted_events":state.cleanup_accepted}),
    )
}
/// A batch may override a per-item session. Such a context cannot inherit
/// the outer session's acknowledgement attribution.
pub fn check_session(session: Option<&str>) {
    CURRENT.with(|cell| {
        if let Some(state) = cell.borrow().as_ref() {
            let mut state = state.borrow_mut();
            if session != Some(state.session.as_str()) {
                state.covered = false;
            }
        }
    });
}
/// A registered guard/route must explicitly finish, including on error.
#[derive(Debug)]
pub(crate) struct Ticket {
    state: Option<Rc<RefCell<Invocation>>>,
    finished: bool,
}
impl Ticket {
    pub(crate) fn new() -> Self {
        let state = CURRENT.with(|cell| cell.borrow().clone());
        if let Some(state) = &state {
            let mut state = state.borrow_mut();
            state.physical = true;
            state.open += 1;
        }
        Self {
            state,
            finished: false,
        }
    }
    pub(crate) fn finish(&mut self) {
        if self.finished {
            return;
        }
        if let Some(state) = &self.state {
            state.borrow_mut().open -= 1;
        }
        self.finished = true;
    }
    pub(crate) fn failed(&mut self) {
        if let Some(state) = &self.state {
            state.borrow_mut().failed = true;
        }
    }
}
pub(crate) fn route<T>(operation: impl FnOnce() -> T) -> T {
    let mut ticket = Ticket::new();
    let result = operation();
    ticket.finish();
    result
}
/// A sender bypassing the covered guards cannot contribute a whole-call ACK.
pub(crate) fn uncovered() {
    CURRENT.with(|cell| {
        if let Some(state) = cell.borrow().as_ref() {
            state.borrow_mut().covered = false;
        }
    });
}
pub(crate) fn finalization_failed() {
    CURRENT.with(|cell| {
        if let Some(state) = cell.borrow().as_ref() {
            state.borrow_mut().failed = true;
        }
    });
}
pub(crate) fn cleanup<T>(operation: impl FnOnce() -> T) -> T {
    struct Scope(Option<Rc<RefCell<Invocation>>>);
    impl Drop for Scope {
        fn drop(&mut self) {
            if let Some(state) = &self.0 {
                state.borrow_mut().cleanup_depth -= 1;
            }
        }
    }
    let state = CURRENT.with(|cell| cell.borrow().clone());
    if let Some(state) = &state {
        state.borrow_mut().cleanup_depth += 1;
    }
    let _scope = Scope(state);
    operation()
}
fn record(edges: impl Iterator<Item = (Option<Edge>, bool, bool)>, accepted: usize) {
    CURRENT.with(|cell| {
        let state = cell.borrow().clone();
        let Some(state) = state else {
            return;
        };
        let mut state = state.borrow_mut();
        state.physical = true;
        if state.open == 0 {
            state.covered = false;
        }
        for (index, (edge, up, supported)) in edges.enumerate() {
            if !supported {
                state.covered = false;
            }
            if state.cleanup_depth > 0 && up {
                state.cleanup_requested += 1;
                if index < accepted {
                    state.cleanup_accepted += 1;
                }
            }
            if index >= accepted {
                continue;
            }
            if let Some(edge) = edge {
                if up {
                    state.owned.retain(|held| *held != edge);
                } else if !state.owned.contains(&edge) {
                    state.owned.push(edge);
                }
            }
        }
    });
}
pub(crate) fn keyboard(events: &[KeyboardInputEvent], accepted: usize) {
    record(
        events.iter().map(|event| {
            let up = event.flags & 2 != 0;
            (
                Some(Edge::Keyboard(event.vk, event.scan, event.flags & !2)),
                up,
                event.flags & !6 == 0,
            )
        }),
        accepted,
    );
}
pub(crate) fn mouse(events: &[MouseInputEvent], accepted: usize) {
    const BUTTONS: [(u32, u32); 3] = [
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
    ];
    // Current primitives emit at most one button edge per INPUT. Unknown or
    // compound button events fail closed instead of inventing ownership.
    record(
        events.iter().map(|event| {
            let mut button = None;
            let mut up = false;
            let mut count = 0;
            for (down, release) in BUTTONS {
                if event.flags & (down | release) != 0 {
                    button = Some(Edge::Button(down));
                    up = event.flags & release != 0;
                    count += (event.flags & (down | release)).count_ones();
                }
            }
            let known = 0x0001
                | 0x0002
                | 0x0004
                | 0x0008
                | 0x0010
                | 0x0020
                | 0x0040
                | 0x0800
                | 0x1000
                | 0x4000
                | 0x8000;
            (button, up, count <= 1 && event.flags & !known == 0)
        }),
        accepted,
    );
}

#[cfg(all(test, target_os = "windows"))]
#[path = "release_ack_tests.rs"]
mod tests;
