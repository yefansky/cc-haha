
use super::*;
use crate::input::mouse::mouse_send::mouse_send_fake_sink as sink;
use agent_desktop_core::{MouseButton, MouseEvent, MouseEventKind};
#[test]
fn stale_window_blocks_the_real_synthesis_before_any_sendinput() {
    sink::reset();
    let binding=ObservationBinding::parse(r#"{"observation_id":"obs-1","capture":{"coordinate_space":"screen_physical_pixels","bounds":{"x":0,"y":0,"width":100,"height":100},"target":{"kind":"display","index":0,"id":"display"},"window":{"id":"w-1","title":"target","app_name":"test","pid":7,"bounds":{"x":0,"y":0,"width":100,"height":100},"is_focused":true,"accessible":true},"displays":[]}}"#).unwrap();
    // A failed topology read is a known unusable observation, never input authority.
    binding.record_topology(|| Err(binding.stale("display_topology_changed")));
    let _scope = agent_desktop_core::context::observation::ObservationScope::enter(Some(
        std::sync::Arc::new(binding),
    ));
    let result = crate::input::mouse::synthesize_mouse(
        MouseEvent {
            kind: MouseEventKind::Click { count: 1 },
            point: Point { x: 10., y: 10. },
            button: MouseButton::Left,
            modifiers: Vec::new(),
        },
        Deadline::after(5000).unwrap(),
    );
    assert!(
        result.is_err(),
        "stale observation must stop before the first physical event"
    );
    assert!(sink::recorded().is_empty());
}
