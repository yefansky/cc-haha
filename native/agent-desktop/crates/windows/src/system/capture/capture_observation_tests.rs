use super::*;
use agent_desktop_core::{ImageFormat, ProcessId, Rect, WindowState};
fn displays() -> Vec<DisplayInfo> {
    vec![
        DisplayInfo {
            id: "main".into(),
            bounds: Rect {
                x: 0.,
                y: 0.,
                width: 100.,
                height: 80.,
            },
            is_primary: true,
            scale: 1.,
        },
        DisplayInfo {
            id: "left".into(),
            bounds: Rect {
                x: -200.,
                y: 0.,
                width: 200.,
                height: 160.,
            },
            is_primary: false,
            scale: 1.5,
        },
    ]
}
fn window() -> WindowInfo {
    WindowInfo {
        id: "w-42".into(),
        title: "fixture".into(),
        app: "fixture".into(),
        pid: ProcessId::new(42),
        process_instance: Some("instance".into()),
        bounds: Some(Rect {
            x: -180.,
            y: 10.,
            width: 100.,
            height: 100.,
        }),
        state: WindowState::default(),
    }
}
fn image() -> ImageBuffer {
    ImageBuffer {
        data: vec![1],
        format: ImageFormat::Png,
        width: 200,
        height: 160,
        scale_factor: 1.5,
    }
}
#[test]
fn target_window_selects_its_display_and_keeps_capture_time_geometry() {
    let result = capture_display_observation(
        None,
        Some(&window()),
        Deadline::after(5000).unwrap(),
        || Ok(displays()),
        |w| Ok(w.clone()),
        |index| {
            assert_eq!(index, 1);
            Ok(image())
        },
    )
    .unwrap();
    let json = serde_json::to_value(result.1).unwrap();
    assert_eq!(json["bounds"]["x"], -200.);
    assert_eq!(json["window"]["id"], "w-42");
    assert_eq!(json["target"]["index"], 1);
    assert_eq!(json["displays"][1]["scale"], 1.5);
}
#[test]
fn changing_topology_never_publishes_an_image_with_guessed_origin() {
    let mut reads = 0;
    let error = capture_display_observation(
        Some((1, displays()[1].clone())),
        None,
        Deadline::after(5000).unwrap(),
        || {
            reads += 1;
            let mut d = displays();
            if reads == 2 {
                d[1].bounds.x = -300.;
            }
            Ok(d)
        },
        |w| Ok(w.clone()),
        |_| Ok(image()),
    )
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
}
#[test]
fn moving_target_during_capture_rejects_the_observation() {
    let mut reads = 0;
    let error = capture_display_observation(
        None,
        Some(&window()),
        Deadline::after(5000).unwrap(),
        || Ok(displays()),
        |w| {
            reads += 1;
            let mut w = w.clone();
            if reads == 2 {
                w.bounds.as_mut().unwrap().x += 10.;
            }
            Ok(w)
        },
        |_| Ok(image()),
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::StaleRef);
}
#[test]
fn actual_frame_dimensions_must_match_the_selected_display() {
    let error = capture_display_observation(
        Some((0, displays()[0].clone())),
        None,
        Deadline::after(5000).unwrap(),
        || Ok(displays()),
        |w| Ok(w.clone()),
        |_| Ok(image()),
    )
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
}

struct CaptureAdapter;
impl agent_desktop_core::ObservationOps for CaptureAdapter {
    fn list_windows(
        &self,
        _: &agent_desktop_core::WindowFilter,
        _: Deadline,
    ) -> Result<Vec<WindowInfo>, AdapterError> {
        Ok(vec![window()])
    }
}
impl agent_desktop_core::ActionOps for CaptureAdapter {}
impl agent_desktop_core::InputOps for CaptureAdapter {}
impl agent_desktop_core::SystemOps for CaptureAdapter {
    fn screenshot_with_capture(
        &self,
        _: ScreenshotTarget,
        target: Option<&WindowInfo>,
        d: Deadline,
    ) -> Result<(ImageBuffer, Option<CaptureMetadata>), AdapterError> {
        capture_display_observation(
            None,
            target,
            d,
            || Ok(displays()),
            |w| Ok(w.clone()),
            |_| Ok(image()),
        )
        .map(|(image, metadata)| (image, Some(metadata)))
    }
}
#[test]
fn core_envelope_preserves_image_fields_and_native_capture_context_together() {
    let result = agent_desktop_core::commands::screenshot::execute(
        agent_desktop_core::commands::screenshot::ScreenshotArgs {
            target_window_id: Some("w-42".into()),
            app: None,
            window_id: None,
            screen: None,
            display_id: None,
            output_path: None,
        },
        &CaptureAdapter,
    )
    .unwrap();
    assert_eq!(result["data"], "AQ==");
    assert_eq!(result["width"], 200);
    assert_eq!(result["height"], 160);
    assert_eq!(result["scale_factor"], 1.5);
    assert_eq!(
        result["capture"]["coordinate_space"],
        "screen_physical_pixels"
    );
    assert_eq!(result["capture"]["target"]["id"], "left");
    assert_eq!(result["capture"]["bounds"]["x"], -200.);
    assert_eq!(result["capture"]["window"]["id"], "w-42");
}

#[test]
fn minimized_target_does_not_guess_a_display_or_restore_the_window() {
    let mut window = window();
    window.state.minimized = Some(true);
    let error = capture_display_observation(
        None,
        Some(&window),
        Deadline::after(5000).unwrap(),
        || Ok(displays()),
        |w| Ok(w.clone()),
        |_| panic!("no capture or restore for minimized target"),
    )
    .unwrap_err();
    assert_eq!(error.disposition, DeliverySemantics::not_delivered());
}
