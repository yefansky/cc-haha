use crate::{
    AdapterError, ImageBuffer, ImageFormat, Rect, WindowInfo,
    adapter::{ActionOps, InputOps, ObservationOps, ScreenshotTarget, SystemOps, WindowFilter},
    commands::screenshot::{self, ScreenshotArgs},
    system::display_info::DisplayInfo,
};
use std::{
    path::PathBuf,
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

struct ScreenshotAdapter {
    image_override: Mutex<Option<ImageBuffer>>,
    displays: Vec<DisplayInfo>,
    windows: Vec<WindowInfo>,
    target: Mutex<Option<ScreenshotTarget>>,
    capture_window: Mutex<Option<WindowInfo>>,
    display_reads: AtomicUsize,
    stopped: bool,
}

impl ScreenshotAdapter {
    fn new() -> Self {
        let mut focused = window("w-42", 700);
        focused.state.is_focused = true;
        Self {
            image_override: Mutex::new(None),
            displays: vec![display("main", true, 2.0), display("secondary", false, 1.0)],
            windows: vec![window("w-41", 700), focused],
            target: Mutex::new(None),
            capture_window: Mutex::new(None),
            display_reads: AtomicUsize::new(0),
            stopped: false,
        }
    }

    fn take_target(&self) -> Option<ScreenshotTarget> {
        self.target.lock().expect("target lock").take()
    }
}

impl ObservationOps for ScreenshotAdapter {
    fn list_apps(&self, _deadline: crate::Deadline) -> Result<Vec<crate::AppInfo>, AdapterError> {
        Ok(vec![crate::AppInfo {
            name: "Example".into(),
            pid: crate::ProcessId::new(700),
            bundle_id: Some("com.example.app".into()),
            process_instance: Some("instance-700".into()),
            presentation: None,
        }])
    }

    fn list_windows(
        &self,
        _filter: &WindowFilter,
        _deadline: crate::Deadline,
    ) -> Result<Vec<WindowInfo>, AdapterError> {
        Ok(self.windows.clone())
    }
}

impl ActionOps for ScreenshotAdapter {}
impl InputOps for ScreenshotAdapter {}

impl SystemOps for ScreenshotAdapter {
    fn screenshot(
        &self,
        target: ScreenshotTarget,
        _deadline: crate::Deadline,
    ) -> Result<ImageBuffer, AdapterError> {
        *self.target.lock().expect("target lock") = Some(target);
        if let Some(image) = self.image_override.lock().unwrap().take() {
            return Ok(image);
        }
        Ok(ImageBuffer {
            data: vec![1, 2, 3],
            format: ImageFormat::Png,
            width: 640,
            height: 480,
            scale_factor: 2.0,
        })
    }

    fn screenshot_with_capture(
        &self,
        target: ScreenshotTarget,
        window: Option<&WindowInfo>,
        deadline: crate::Deadline,
    ) -> Result<(ImageBuffer, Option<crate::CaptureMetadata>), AdapterError> {
        *self.capture_window.lock().expect("capture window lock") = window.cloned();
        self.screenshot(target, deadline).map(|image| (image, None))
    }

    fn list_displays(&self, _deadline: crate::Deadline) -> Result<Vec<DisplayInfo>, AdapterError> {
        self.display_reads.fetch_add(1, Ordering::SeqCst);
        Ok(self.displays.clone())
    }

    fn process_state(
        &self,
        _process: crate::ProcessIdentity,
        _deadline: crate::Deadline,
    ) -> Result<crate::system::process_state::ProcessState, AdapterError> {
        Ok(if self.stopped {
            crate::system::process_state::ProcessState::Unresponsive
        } else {
            crate::system::process_state::ProcessState::Running
        })
    }
}

fn display(id: &str, is_primary: bool, scale: f64) -> DisplayInfo {
    DisplayInfo {
        id: id.into(),
        bounds: Rect {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        },
        is_primary,
        scale,
    }
}

fn window(id: &str, pid: u32) -> WindowInfo {
    WindowInfo {
        id: id.into(),
        title: format!("Window {id}"),
        app: "Example".into(),
        pid: crate::ProcessId::new(pid),
        process_instance: Some(format!("instance-{pid}")),
        bounds: None,
        state: crate::WindowState {
            is_focused: false,
            ..Default::default()
        },
    }
}

fn args() -> ScreenshotArgs {
    ScreenshotArgs {
        target_window_id: None,
        app: None,
        window_id: None,
        screen: None,
        display_id: None,
        output_path: None,
    }
}

#[test]
fn screen_target_pins_selected_display_identity() {
    let adapter = ScreenshotAdapter::new();
    let mut request = args();
    request.screen = Some(1);

    screenshot::execute(request, &adapter).expect("screenshot");

    match adapter.take_target() {
        Some(ScreenshotTarget::Display { index, expected }) => {
            assert_eq!(index, 1);
            assert_eq!(expected.id, "secondary");
            assert_eq!(expected.scale, 1.0);
        }
        _ => panic!("expected identity-pinned display target"),
    }
}

#[test]
fn negative_origin_display_keeps_physical_geometry_dpi_and_png_envelope() {
    use base64::Engine;

    let mut adapter = ScreenshotAdapter::new();
    adapter.displays[1].bounds = Rect {
        x: -1920.0,
        y: -240.0,
        width: 1920.0,
        height: 1080.0,
    };
    adapter.displays[1].scale = 1.25;
    let png = base64::engine::general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/R9sAAAAASUVORK5CYII=")
        .unwrap();
    adapter.image_override = Mutex::new(Some(ImageBuffer {
        data: png.clone(),
        format: ImageFormat::Png,
        width: 1,
        height: 1,
        scale_factor: 1.25,
    }));
    let mut request = args();
    request.screen = Some(1);
    let result = screenshot::execute(request, &adapter).expect("mock OS capture");
    match adapter.take_target().expect("one capture target") {
        ScreenshotTarget::Display { index, expected } => {
            assert_eq!(index, 1);
            assert_eq!(expected.bounds, adapter.displays[1].bounds);
            assert_eq!(expected.scale, 1.25);
        }
        _ => panic!("display identity must stay pinned"),
    }
    let delivered = base64::engine::general_purpose::STANDARD
        .decode(result["data"].as_str().unwrap())
        .unwrap();
    assert_eq!(delivered, png);
    assert_eq!(crate::parse_png_dimensions(&delivered).unwrap(), (1, 1));
    assert_eq!(result["width"], 1);
    assert_eq!(result["height"], 1);
    assert_eq!(result["scale_factor"], 1.25);
}

#[test]
fn screen_rejects_app_and_window_target_conflicts() {
    for (app, window_id) in [
        (Some("Example".into()), None),
        (None, Some("w-42".into())),
        (Some("Example".into()), Some("w-42".into())),
    ] {
        let adapter = ScreenshotAdapter::new();
        let mut request = args();
        request.screen = Some(0);
        request.app = app;
        request.window_id = window_id;

        let error = screenshot::execute(request, &adapter).expect_err("targets conflict");
        assert_eq!(error.code(), "INVALID_ARGS");
        assert!(adapter.take_target().is_none());
    }
}

#[test]
fn window_id_target_pins_exact_window_not_only_its_pid() {
    let adapter = ScreenshotAdapter::new();
    let mut request = args();
    request.window_id = Some("w-42".into());

    screenshot::execute(request, &adapter).expect("screenshot");

    match adapter.take_target() {
        Some(ScreenshotTarget::ExactWindow(window)) => {
            assert_eq!(window.id, "w-42");
            assert_eq!(window.pid, 700);
        }
        _ => panic!("expected exact window target"),
    }
}

#[test]
fn app_target_resolves_one_exact_focused_window() {
    let adapter = ScreenshotAdapter::new();
    let mut request = args();
    request.app = Some("Example".into());

    screenshot::execute(request, &adapter).expect("screenshot");

    match adapter.take_target() {
        Some(ScreenshotTarget::ExactWindow(window)) => {
            assert_eq!(window.id, "w-42");
            assert_eq!(window.process_instance.as_deref(), Some("instance-700"));
        }
        _ => panic!("expected exact window target"),
    }
}

#[test]
fn missing_window_returns_an_error_without_capturing() {
    let adapter = ScreenshotAdapter::new();
    let mut request = args();
    request.window_id = Some("w-404".into());

    let error = screenshot::execute(request, &adapter).expect_err("missing window");

    assert_eq!(error.code(), "WINDOW_NOT_FOUND");
    assert!(adapter.take_target().is_none());
}

#[test]
fn missing_window_of_a_stopped_app_is_unresponsive_not_missing() {
    let mut adapter = ScreenshotAdapter::new();
    adapter.stopped = true;
    adapter.windows.clear();
    let mut request = args();
    request.app = Some("Example".into());
    request.window_id = Some("w-42".into());

    let error = screenshot::execute(request, &adapter).expect_err("stopped app");

    assert_eq!(error.code(), "APP_UNRESPONSIVE");
    assert!(adapter.take_target().is_none());
}

#[test]
fn argument_and_target_errors_carry_a_suggestion_and_a_safe_disposition() {
    let mut out_of_range = args();
    out_of_range.screen = Some(9);
    let mut missing_window = args();
    missing_window.window_id = Some("w-404".into());

    for request in [out_of_range, missing_window] {
        let error = screenshot::execute(request, &ScreenshotAdapter::new())
            .expect_err("the target does not exist");
        let crate::AppError::Adapter(adapter) = error else {
            panic!("an adapter error");
        };
        assert!(
            adapter.suggestion.is_some(),
            "{} carries no suggestion",
            adapter.message
        );
        assert_eq!(
            adapter.disposition,
            crate::DeliverySemantics::not_delivered()
        );
    }
}

#[test]
fn incomplete_process_identity_carries_a_suggestion_and_a_safe_disposition() {
    let mut incomplete = window("w-42", 700);
    incomplete.process_instance = None;
    let adapter = ScreenshotAdapter {
        image_override: Mutex::new(None),
        displays: vec![display("main", true, 2.0)],
        windows: vec![incomplete],
        target: Mutex::new(None),
        capture_window: Mutex::new(None),
        display_reads: AtomicUsize::new(0),
        stopped: false,
    };
    let mut request = args();
    request.window_id = Some("w-42".into());

    let error =
        screenshot::execute(request, &adapter).expect_err("the process identity is incomplete");

    assert_eq!(error.code(), "ACTION_NOT_SUPPORTED");
    let crate::AppError::Adapter(adapter_error) = error else {
        panic!("an adapter error");
    };
    assert_eq!(
        adapter_error.suggestion.as_deref(),
        Some("Refresh the target with 'list-windows', then retry")
    );
    assert_eq!(
        adapter_error.disposition,
        crate::DeliverySemantics::not_delivered()
    );
    assert!(adapter.take_target().is_none());
}

#[test]
fn output_path_response_keeps_image_metadata() {
    let adapter = ScreenshotAdapter::new();
    let path = output_path();
    let mut request = args();
    request.output_path = Some(path.clone());

    let response = screenshot::execute(request, &adapter).expect("screenshot");

    assert_eq!(std::fs::read(&path).expect("saved screenshot"), [1, 2, 3]);
    assert_eq!(response["path"], path.to_string_lossy().as_ref());
    assert_eq!(response["format"], "png");
    assert_eq!(response["width"], 640);
    assert_eq!(response["height"], 480);
    assert_eq!(response["scale_factor"], 2.0);
    std::fs::remove_file(path).expect("remove screenshot");
}

#[cfg(unix)]
#[test]
fn output_path_rejects_symlinks_and_creates_private_files() {
    use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};

    let parent = std::env::temp_dir().join(format!(
        "agent-desktop-core-screenshot-private-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&parent).expect("create private output directory");
    std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o700))
        .expect("secure output directory");
    let victim = parent.join("victim.png");
    let link = parent.join("screenshot.png");
    std::fs::write(&victim, b"unchanged").expect("write victim");
    symlink(&victim, &link).expect("create output symlink");

    let mut request = args();
    request.output_path = Some(link);
    screenshot::execute(request, &ScreenshotAdapter::new()).expect_err("reject symlink");
    assert_eq!(std::fs::read(&victim).expect("read victim"), b"unchanged");

    let output = parent.join("private.png");
    let mut request = args();
    request.output_path = Some(output.clone());
    screenshot::execute(request, &ScreenshotAdapter::new()).expect("write private screenshot");
    assert_eq!(
        std::fs::metadata(output).expect("output metadata").mode() & 0o777,
        0o600
    );
    std::fs::remove_file(parent.join("screenshot.png")).expect("remove symlink");
    std::fs::remove_file(parent.join("victim.png")).expect("remove victim");
    std::fs::remove_file(parent.join("private.png")).expect("remove output");
    std::fs::remove_dir(parent).expect("remove output directory");
}

fn output_path() -> PathBuf {
    std::env::temp_dir().join(format!(
        "agent-desktop-core-screenshot-{}-{:?}.png",
        std::process::id(),
        std::thread::current().id()
    ))
}

#[path = "screenshot_output_tests.rs"]
mod output_tests;

#[test]
fn display_id_selects_current_index_after_reorder_with_the_same_window_context() {
    for reordered in [false, true] {
        let mut adapter = ScreenshotAdapter::new();
        if reordered {
            adapter.displays.reverse();
        }
        let mut request = args();
        request.display_id = Some("secondary".into());
        request.target_window_id = Some("w-42".into());
        screenshot::execute(request, &adapter).expect("same selected display");
        match adapter.take_target() {
            Some(ScreenshotTarget::Display { index, expected }) => {
                assert_eq!(index, if reordered { 0 } else { 1 });
                assert_eq!(expected.id, "secondary");
                assert_eq!(expected, adapter.displays[index]);
            }
            _ => panic!("identity-pinned display target"),
        }
        assert_eq!(
            adapter.capture_window.lock().unwrap().as_ref().unwrap().id,
            "w-42"
        );
        assert_eq!(adapter.display_reads.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn missing_display_id_is_definitely_unsent_and_never_captures_a_fallback() {
    let adapter = ScreenshotAdapter::new();
    let mut request = args();
    request.display_id = Some("removed".into());
    let error = screenshot::execute(request, &adapter).expect_err("display removed");
    let crate::AppError::Adapter(error) = error else {
        panic!("adapter error")
    };
    assert_eq!(error.code, crate::ErrorCode::InvalidArgs);
    assert_eq!(error.details.as_ref().unwrap()["kind"], "display_not_found");
    assert_eq!(error.disposition, crate::DeliverySemantics::not_delivered());
    assert!(adapter.take_target().is_none());
    assert_eq!(adapter.display_reads.load(Ordering::SeqCst), 1);
}

#[test]
fn display_id_rejects_conflicting_targets_before_enumeration_or_capture() {
    for conflict in ["screen", "app", "window"] {
        let adapter = ScreenshotAdapter::new();
        let mut request = args();
        request.display_id = Some("secondary".into());
        match conflict {
            "screen" => request.screen = Some(0),
            "app" => request.app = Some("Example".into()),
            _ => request.window_id = Some("w-42".into()),
        }
        let error = screenshot::execute(request, &adapter).expect_err("conflicting target");
        assert_eq!(error.code(), "INVALID_ARGS");
        assert_eq!(adapter.display_reads.load(Ordering::SeqCst), 0);
        assert!(adapter.take_target().is_none());
    }
}

#[test]
fn default_capture_keeps_its_existing_fullscreen_target_without_an_extra_display_query() {
    let adapter = ScreenshotAdapter::new();
    screenshot::execute(args(), &adapter).expect("default capture");
    assert!(matches!(
        adapter.take_target(),
        Some(ScreenshotTarget::FullScreen)
    ));
    assert_eq!(adapter.display_reads.load(Ordering::SeqCst), 0);
}
