use super::facts::fake;
use super::*;
use crate::input::{
    keyboard_send_fake_sink as keyboard, mouse::mouse_send::mouse_send_fake_sink as mouse,
};
use agent_desktop_core::{
    MouseButton, MouseEvent, MouseEventKind, Rect, context::observation::ObservationScope,
};
use std::{cell::Cell, collections::HashMap, rc::Rc, sync::Arc};
fn binding() -> ObservationBinding {
    ObservationBinding::parse(r#"{"observation_id":"obs-1","capture":{"coordinate_space":"screen_physical_pixels","bounds":{"x":0,"y":0,"width":200,"height":200},"target":{"kind":"display","index":0,"id":"display"},"window":{"id":"w-1","title":"target","app_name":"test","pid":7,"bounds":{"x":0,"y":0,"width":100,"height":100},"is_focused":true,"accessible":true},"displays":[{"id":"display","bounds":{"x":0,"y":0,"width":200,"height":200},"scale":1,"is_primary":true}]}}"#).unwrap()
}
fn fixture() -> fake::Fixture {
    fake::Fixture {
        displays: binding().capture.unwrap().displays,
        windows: HashMap::from([
            (
                "w-1".into(),
                WindowFact {
                    id: "w-1".into(),
                    bounds: Rect {
                        x: 0.,
                        y: 0.,
                        width: 100.,
                        height: 100.,
                    },
                    pid: 7,
                    visible: true,
                    minimized: false,
                },
            ),
            (
                "w-2".into(),
                WindowFact {
                    id: "w-2".into(),
                    bounds: Rect {
                        x: 0.,
                        y: 0.,
                        width: 100.,
                        height: 100.,
                    },
                    pid: 7,
                    visible: true,
                    minimized: false,
                },
            ),
        ]),
        foreground: Some("w-1".into()),
        hit: Some("w-1".into()),
        display_reads: Rc::new(Cell::new(0)),
        foreground_reads: Rc::new(Cell::new(0)),
        foreground_sequence: std::collections::VecDeque::new(),
        hit_sequence: std::collections::VecDeque::new(),
    }
}
fn click() -> Result<(), AdapterError> {
    crate::input::mouse::synthesize_mouse(
        MouseEvent {
            kind: MouseEventKind::Click { count: 1 },
            point: Point { x: 10., y: 10. },
            button: MouseButton::Left,
            modifiers: Vec::new(),
        },
        Deadline::after(5000).unwrap(),
    )
}
fn assert_stale(error: AdapterError) {
    assert_eq!(error.code, agent_desktop_core::ErrorCode::StaleRef);
    assert_eq!(
        error.disposition,
        agent_desktop_core::DeliverySemantics::not_delivered()
    );
    assert_eq!(error.details.unwrap()["kind"], "observation_stale");
}
#[test]
fn moved_and_resized_target_block_before_any_send() {
    for bounds in [
        Rect {
            x: 10.,
            y: 0.,
            width: 100.,
            height: 100.,
        },
        Rect {
            x: 0.,
            y: 0.,
            width: 120.,
            height: 100.,
        },
    ] {
        mouse::reset();
        let _facts = fake::install(fixture());
        fake::update(|f| f.windows.get_mut("w-1").unwrap().bounds = bounds);
        let _scope = ObservationScope::enter(Some(Arc::new(binding())));
        assert_stale(click().unwrap_err());
        assert!(mouse::recorded().is_empty());
    }
}
#[test]
fn same_pid_other_hwnd_covering_the_point_is_not_the_target() {
    mouse::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.hit = Some("w-2".into()));
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    assert_stale(click().unwrap_err());
    assert!(mouse::recorded().is_empty());
}
#[test]
fn topology_is_read_once_and_reused_inside_the_existing_batch_scope() {
    mouse::reset();
    let f = fixture();
    let reads = f.display_reads.clone();
    let _facts = fake::install(f);
    let binding = Arc::new(binding());
    let _scope = ObservationScope::enter(Some(binding.clone()));
    prepare(&binding, Deadline::after(5000).unwrap());
    click().unwrap();
    click().unwrap();
    assert_eq!(reads.get(), 1);
    assert_eq!(mouse::recorded().len(), 6);
}
#[test]
fn changed_display_scale_is_unsent() {
    mouse::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.displays[0].scale = 1.5);
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    assert_stale(click().unwrap_err());
    assert!(mouse::recorded().is_empty());
}
#[test]
fn explicit_target_text_does_not_type_into_a_sibling_foreground_window() {
    keyboard::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.foreground = Some("w-2".into()));
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    assert_stale(
        crate::input::keyboard::synthesize_text("中文", Deadline::after(5000).unwrap(), |_| {
            Ok(())
        })
        .unwrap_err(),
    );
    assert!(keyboard::recorded().is_empty());
}
#[test]
fn newly_observed_menu_is_usable_but_an_unobserved_overlay_is_not() {
    mouse::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.hit = Some("w-2".into()));
    {
        let _scope = ObservationScope::enter(Some(Arc::new(binding())));
        assert_stale(click().unwrap_err());
    }
    let mut fresh = binding();
    fresh.capture.as_mut().unwrap().surfaces = Some(vec![agent_desktop_core::CaptureSurface {
        kind: "menu".into(),
        window_id: "w-2".into(),
        bounds: Rect {
            x: 0.,
            y: 0.,
            width: 100.,
            height: 100.,
        },
    }]);
    let _scope = ObservationScope::enter(Some(Arc::new(fresh)));
    click().unwrap();
    assert_eq!(mouse::recorded().len(), 3);
}
#[test]
fn changed_menu_bounds_cannot_reuse_its_old_observation() {
    mouse::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.hit = Some("w-2".into()));
    let mut fresh = binding();
    fresh.capture.as_mut().unwrap().surfaces = Some(vec![agent_desktop_core::CaptureSurface {
        kind: "menu".into(),
        window_id: "w-2".into(),
        bounds: Rect {
            x: 0.,
            y: 0.,
            width: 80.,
            height: 100.,
        },
    }]);
    let _scope = ObservationScope::enter(Some(Arc::new(fresh)));
    assert_stale(click().unwrap_err());
    assert!(mouse::recorded().is_empty());
}

#[test]
fn windows_adapter_configuration_and_physical_sender_share_the_same_scope() {
    use agent_desktop_core::{InputOps, InteractionLease, SystemOps};
    mouse::reset();
    let fixture = fixture();
    let reads = fixture.display_reads.clone();
    let _facts = fake::install(fixture);
    let observation = Arc::new(binding());
    let _scope = ObservationScope::enter(Some(observation.clone()));
    let adapter = crate::adapter::WindowsAdapter::new();
    let deadline = Deadline::after(5000).unwrap();
    adapter.prepare_observation(&observation, deadline);
    let event = || MouseEvent {
        kind: MouseEventKind::Click { count: 1 },
        point: Point { x: 10., y: 10. },
        button: MouseButton::Left,
        modifiers: Vec::new(),
    };
    let lease = InteractionLease::guarded(deadline, ()).unwrap();
    let result = adapter.mouse_event(event(), &lease).unwrap();
    assert_eq!(
        result.result.details.unwrap()["input"]["accepted_events"],
        3
    );
    fake::update(|facts| facts.hit = Some("w-2".into()));
    let error = adapter.mouse_event(event(), &lease).unwrap_err();
    assert_stale(error);
    assert_eq!(mouse::recorded().len(), 3);
    assert_eq!(reads.get(), 1);
}
#[test]
fn semantic_value_write_still_runs_while_the_observed_window_is_background() {
    use crate::actions::{
        chain::DeliveryOutcome,
        value_write::{SetValuePlan, set_value_judged_for},
    };
    let _facts = fake::install(fixture());
    fake::update(|facts| facts.foreground = Some("w-2".into()));
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    let mut called = false;
    let steps = set_value_judged_for(
        Deadline::after(5000).unwrap(),
        agent_desktop_core::InteractionPolicy::headless(),
        SetValuePlan {
            value: "replacement",
            value_writable: true,
            range_available: false,
        },
        || {
            called = true;
            Ok(DeliveryOutcome::DeliveredVerified)
        },
        || panic!("no unrelated physical fallback"),
    )
    .unwrap();
    assert!(called);
    assert!(!steps.is_empty());
}

#[test]
fn pointer_prefix_is_unknown_when_cover_changes_after_the_move() {
    mouse::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.hit_sequence = [Some("w-1".into()), Some("w-2".into())].into());
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    let error = click().unwrap_err();
    assert_eq!(
        error.disposition,
        agent_desktop_core::DeliverySemantics::uncertain()
    );
    assert_eq!(mouse::recorded().len(), 1);
    let details = error.details.unwrap();
    assert_eq!(details["kind"], "observation_stale");
    assert_eq!(details["input"]["accepted_events"], 1);
}
#[test]
fn typed_prefix_is_unknown_when_focus_changes_before_a_later_chunk() {
    keyboard::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.foreground_sequence = [Some("w-1".into()), Some("w-2".into())].into());
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    let error = crate::input::keyboard::synthesize_text(
        &"中".repeat(40),
        Deadline::after(5000).unwrap(),
        |_| Ok(()),
    )
    .unwrap_err();
    assert_eq!(
        error.disposition,
        agent_desktop_core::DeliverySemantics::uncertain()
    );
    assert_eq!(keyboard::recorded().len(), 64);
    assert_eq!(error.details.unwrap()["kind"], "observation_stale");
}
#[test]
fn targeted_shortcut_stops_when_a_sibling_window_has_the_focus() {
    keyboard::reset();
    let _facts = fake::install(fixture());
    fake::update(|f| f.foreground = Some("w-2".into()));
    let _scope = ObservationScope::enter(Some(Arc::new(binding())));
    let combo = agent_desktop_core::KeyCombo {
        key: "a".into(),
        modifiers: vec![agent_desktop_core::Modifier::Ctrl],
    };
    assert_stale(
        crate::input::keyboard::synthesize_key(&combo, Deadline::after(5000).unwrap()).unwrap_err(),
    );
    assert!(keyboard::recorded().is_empty());
}
#[test]
fn desktop_only_observation_does_not_invent_an_app_target() {
    mouse::reset();
    let mut desktop = binding();
    desktop.capture.as_mut().unwrap().window = None;
    let _facts = fake::install(fixture());
    fake::update(|f| f.hit = Some("w-2".into()));
    let _scope = ObservationScope::enter(Some(Arc::new(desktop)));
    click().unwrap();
    assert_eq!(mouse::recorded().len(), 3);
}

#[test]
fn focused_keyboard_input_ignores_window_geometry_and_display_layout() {
    keyboard::reset();
    let fixture = fixture();
    let reads = fixture.display_reads.clone();
    let _facts = fake::install(fixture);
    fake::update(|f| {
        f.windows.get_mut("w-1").unwrap().bounds = Rect {
            x: 300.,
            y: -200.,
            width: 150.,
            height: 120.,
        };
        f.displays[0].scale = 1.5;
    });
    let binding = Arc::new(binding());
    prepare(&binding, Deadline::after(5000).unwrap());
    let _scope = ObservationScope::enter(Some(binding));
    crate::input::keyboard::synthesize_text("中文", Deadline::after(5000).unwrap(), |_| Ok(()))
        .unwrap();
    assert_eq!(keyboard::recorded().len(), 4);
    assert_eq!(reads.get(), 1, "keyboard did not re-read topology");
}

#[test]
fn controls_only_target_must_still_exist_and_be_visible_before_typing() {
    use agent_desktop_core::context::observation::bind_target_window;
    for state in 0..3 {
        keyboard::reset();
        let _facts = fake::install(fixture());
        fake::update(|f| match state {
            0 => {
                f.windows.remove("w-1");
            }
            1 => f.windows.get_mut("w-1").unwrap().visible = false,
            _ => f.windows.get_mut("w-1").unwrap().minimized = true,
        });
        let observation = ObservationBinding::parse(
            r#"{"observation_id":"controls-1","snapshot_id":"snapshot-1"}"#,
        )
        .unwrap();
        let _scope = ObservationScope::enter(Some(Arc::new(observation)));
        let _target = bind_target_window(Some("w-1"));
        assert_stale(
            crate::input::keyboard::synthesize_text("text", Deadline::after(5000).unwrap(), |_| {
                Ok(())
            })
            .unwrap_err(),
        );
        assert!(keyboard::recorded().is_empty());
    }
}
