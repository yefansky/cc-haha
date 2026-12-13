//! A display frame and its geometry/topology are published only when the
//! reads surrounding that capture agree. No later inventory is used as origin.
use super::{
    capture_backend::{CaptureSubject, capture_with_precedence},
    screenshot::capture_window,
};
use agent_desktop_core::{
    AdapterError, CaptureMetadata, CaptureTarget, Deadline, DeliverySemantics, DisplayInfo,
    ErrorCode, ImageBuffer, ScreenshotTarget, WindowInfo,
};

pub(crate) fn screenshot(
    target: ScreenshotTarget,
    window: Option<&WindowInfo>,
    deadline: Deadline,
) -> Result<(ImageBuffer, Option<CaptureMetadata>), AdapterError> {
    if let ScreenshotTarget::ExactWindow(window) = target {
        return capture_window(&window, deadline).map(|image| (image, None));
    }
    let expected = match target {
        ScreenshotTarget::Display { index, expected } => Some((index, expected)),
        ScreenshotTarget::Screen(index) => {
            Some((index, crate::system::display::display_at(index, deadline)?))
        }
        ScreenshotTarget::FullScreen => None,
        ScreenshotTarget::ExactWindow(_) => unreachable!(),
    };
    let menu_before = super::capture_menu::read(window, deadline);
    let (image, mut capture) = capture_display_observation(
        expected,
        window,
        deadline,
        || crate::system::display::list_displays_live(deadline),
        |window| crate::system::window::window_resolve::resolve_window_strict(window, deadline),
        |index| capture_with_precedence(CaptureSubject::Display { index }, deadline),
    )?;
    let menu_after = super::capture_menu::read(window, deadline);
    capture.surfaces =
        super::capture_menu::stable(menu_before, menu_after).map_err(|_| changed())?;
    Ok((image, Some(capture)))
}

fn capture_display_observation(
    expected: Option<(usize, DisplayInfo)>,
    window: Option<&WindowInfo>,
    deadline: Deadline,
    mut read_displays: impl FnMut() -> Result<Vec<DisplayInfo>, AdapterError>,
    mut read_window: impl FnMut(&WindowInfo) -> Result<WindowInfo, AdapterError>,
    capture: impl FnOnce(usize) -> Result<ImageBuffer, AdapterError>,
) -> Result<(ImageBuffer, CaptureMetadata), AdapterError> {
    deadline.ensure_remaining()?;
    let before = read_displays()?;
    let window = window.map(&mut read_window).transpose()?;
    if window.as_ref().is_some_and(|window| {
        window.state.minimized == Some(true)
            || window.state.visible == Some(false)
            || window.bounds.is_none()
    }) {
        return Err(AdapterError::new(ErrorCode::ActionFailed,"Target window has no visible capture geometry; restore it before capturing its display")
            .with_disposition(DeliverySemantics::not_delivered()));
    }
    let index = if let Some((index, expected)) = expected {
        let live = before.get(index).ok_or_else(changed)?;
        crate::system::display::verify_display_identity(index, &expected, live)?;
        index
    } else if let Some(bounds) = window.as_ref().and_then(|window| window.bounds) {
        before
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| {
                crate::system::display::intersection_area(bounds, a.bounds)
                    .total_cmp(&crate::system::display::intersection_area(bounds, b.bounds))
            })
            .filter(|(_, display)| {
                crate::system::display::intersection_area(bounds, display.bounds) > 0.0
            })
            .map(|(index, _)| index)
            .ok_or_else(changed)?
    } else {
        0
    };
    let display = before.get(index).ok_or_else(changed)?.clone();
    let image = capture(index)?;
    let after = read_displays()?;
    if before != after {
        return Err(changed());
    }
    if let Some(window) = window.as_ref() {
        let after = read_window(window)?;
        if after.id != window.id
            || after.pid != window.pid
            || after.process_instance != window.process_instance
            || after.bounds != window.bounds
            || after.state != window.state
        {
            return Err(changed());
        }
    }
    deadline.ensure_remaining()?;
    if image.width != display.bounds.width as u32
        || image.height != display.bounds.height as u32
        || image.scale_factor != display.scale
    {
        return Err(changed());
    }
    Ok((
        image,
        CaptureMetadata {
            surfaces: None,
            coordinate_space: "screen_physical_pixels".into(),
            bounds: display.bounds,
            target: CaptureTarget::Display {
                index,
                id: display.id.clone(),
            },
            window,
            displays: before,
        },
    ))
}
fn changed() -> AdapterError {
    AdapterError::new(
        ErrorCode::StaleRef,
        "Capture geometry or display topology changed during the screenshot",
    )
    .with_disposition(DeliverySemantics::not_delivered())
}

#[cfg(all(test, target_os = "windows"))]
#[path = "capture_observation_tests.rs"]
mod tests;
