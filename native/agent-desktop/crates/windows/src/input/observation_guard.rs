//! Same-command checks only on physical routes; no focus mutation or app policy.
use agent_desktop_core::{
    AdapterError, Deadline, DisplayInfo, Point, Rect, WindowInfo,
    context::observation::{ObservationBinding, current_observation, current_target_window},
};
#[path = "observation_facts.rs"]
mod facts;
use facts::Facts;

#[derive(Clone, Debug)]
pub(crate) struct WindowFact {
    pub id: String,
    pub bounds: Rect,
    pub pid: u32,
    pub visible: bool,
    pub minimized: bool,
}
#[derive(Clone, Debug)]
pub(crate) struct WindowIdentityFact {
    pub id: String,
    pub pid: u32,
    pub visible: bool,
    pub minimized: bool,
}
pub(crate) trait Reader {
    fn identity(&self, id: &str) -> Result<WindowIdentityFact, AdapterError> {
        self.window(id).map(|window| WindowIdentityFact {
            id: window.id,
            pid: window.pid,
            visible: window.visible,
            minimized: window.minimized,
        })
    }

    fn displays(&self, deadline: Deadline) -> Result<Vec<DisplayInfo>, AdapterError>;
    fn window(&self, id: &str) -> Result<WindowFact, AdapterError>;
    fn foreground(&self) -> Result<Option<String>, AdapterError>;
    fn hit(&self, point: &Point) -> Result<Option<String>, AdapterError>;
}

pub(crate) fn prepare(observation: &ObservationBinding, deadline: Deadline) {
    prepare_with(observation, deadline, &Facts);
}
fn prepare_with(observation: &ObservationBinding, deadline: Deadline, reader: &impl Reader) {
    observation.record_topology(|| {
        let Some(capture) = observation.capture.as_ref() else {
            return Ok(());
        };
        let actual = reader
            .displays(deadline)
            .map_err(|_| observation.stale("display_topology_unreadable"))?;
        if actual != capture.displays {
            return Err(observation.stale("display_topology_changed"));
        }
        Ok(())
    });
}
fn common(
    observation: &ObservationBinding,
    deadline: Deadline,
    reader: &impl Reader,
    position_sensitive: bool,
) -> Result<Option<String>, AdapterError> {
    deadline.ensure_remaining()?;
    if position_sensitive {
        prepare_with(observation, deadline, reader);
        if let Some(result) = observation.topology_result() {
            result.clone()?;
        }
    }
    let source = observation
        .capture
        .as_ref()
        .and_then(|capture| capture.window.as_ref());
    let hint = current_target_window();
    if let Some(source) = source {
        if let Some(hint) = hint.as_deref()
            && hint != source.id
            && !observed_menu(observation, hint, None)
        {
            return Err(observation.stale("target_window_changed"));
        }
        if position_sensitive {
            let actual = reader
                .window(&source.id)
                .map_err(|_| observation.stale("window_unreadable"))?;
            compare_window(observation, source, &actual)?;
        } else {
            let actual = reader
                .identity(&source.id)
                .map_err(|_| observation.stale("window_identity_unreadable"))?;
            if actual.id != source.id || actual.pid != u32::from(source.pid) {
                return Err(observation.stale("window_identity_changed"));
            }
            if !actual.visible || actual.minimized {
                return Err(observation.stale("window_not_visible"));
            }
        }
    } else if let Some(target) = hint.as_deref() {
        // Controls-only observations carry their native ref/window hint rather
        // than screenshot geometry. Confirm that exact live window without
        // imposing image position or display topology on keyboard delivery.
        let actual = reader
            .identity(target)
            .map_err(|_| observation.stale("window_identity_unreadable"))?;
        if actual.id != target {
            return Err(observation.stale("window_identity_changed"));
        }
        if !actual.visible || actual.minimized {
            return Err(observation.stale("window_not_visible"));
        }
    }
    Ok(hint.or_else(|| source.map(|window| window.id.clone())))
}
fn compare_window(
    observation: &ObservationBinding,
    expected: &WindowInfo,
    actual: &WindowFact,
) -> Result<(), AdapterError> {
    if actual.id != expected.id || actual.pid != u32::from(expected.pid) {
        return Err(observation.stale("window_identity_changed"));
    }
    if !actual.visible || actual.minimized {
        return Err(observation.stale("window_not_visible"));
    }
    if expected
        .bounds
        .is_some_and(|bounds| bounds != actual.bounds)
    {
        return Err(observation.stale("window_bounds_changed"));
    }
    Ok(())
}
fn contains(bounds: Rect, point: &Point) -> bool {
    point.x >= bounds.x
        && point.y >= bounds.y
        && point.x < bounds.x + bounds.width
        && point.y < bounds.y + bounds.height
}
fn observed_menu(observation: &ObservationBinding, id: &str, point: Option<&Point>) -> bool {
    observation
        .capture
        .as_ref()
        .and_then(|capture| capture.surfaces.as_ref())
        .is_some_and(|surfaces| {
            surfaces.iter().any(|surface| {
                surface.kind == "menu"
                    && surface.window_id == id
                    && point.is_none_or(|point| contains(surface.bounds, point))
            })
        })
}

pub(crate) fn pointer(point: &Point, deadline: Deadline) -> Result<(), AdapterError> {
    let Some(observation) = current_observation() else {
        return Ok(());
    };
    pointer_with(&observation, point, deadline, &Facts)
}
fn pointer_with(
    observation: &ObservationBinding,
    point: &Point,
    deadline: Deadline,
    reader: &impl Reader,
) -> Result<(), AdapterError> {
    let target = common(observation, deadline, reader, true)?;
    if let Some(capture) = observation.capture.as_ref() {
        if capture.coordinate_space != "screen_physical_pixels"
            || !matches!(
                capture.target,
                agent_desktop_core::CaptureTarget::Display { .. }
            )
        {
            return Err(observation.stale("capture_coordinate_space_unavailable"));
        }
        if !contains(capture.bounds, point) {
            return Err(observation.stale("point_outside_capture"));
        }
    }
    let Some(target) = target else { return Ok(()) }; // No observed app target is invented for a desktop-only observation.
    let hit = reader
        .hit(point)
        .map_err(|_| observation.stale("point_window_unreadable"))?
        .ok_or_else(|| observation.stale("point_window_unreadable"))?;
    if hit == target
        && (!observed_menu(observation, &hit, None)
            || observation
                .capture
                .as_ref()
                .and_then(|capture| capture.window.as_ref())
                .is_some_and(|window| window.id == hit))
    {
        return Ok(());
    }
    if observed_menu(observation, &hit, Some(point)) {
        let surface = observation
            .capture
            .as_ref()
            .and_then(|c| c.surfaces.as_ref())
            .and_then(|surfaces| surfaces.iter().find(|surface| surface.window_id == hit))
            .unwrap();
        let actual = reader
            .window(&hit)
            .map_err(|_| observation.stale("menu_unreadable"))?;
        if actual.visible && !actual.minimized && actual.bounds == surface.bounds {
            return Ok(());
        }
        return Err(observation.stale("menu_bounds_changed"));
    }
    Err(observation.stale("point_occluded"))
}

pub(crate) fn keyboard(deadline: Deadline) -> Result<(), AdapterError> {
    let Some(observation) = current_observation() else {
        return Ok(());
    };
    let Some(target) = common(&observation, deadline, &Facts, false)? else {
        return Ok(());
    };
    let actual = Facts
        .foreground()
        .map_err(|_| observation.stale("keyboard_focus_unreadable"))?;
    if actual.as_deref() != Some(target.as_str()) {
        return Err(observation.stale("keyboard_focus_changed"));
    }
    Ok(())
}

#[cfg(all(test, target_os = "windows"))]
#[path = "observation_guard_red_tests.rs"]
mod red_tests;
#[cfg(all(test, target_os = "windows"))]
#[path = "observation_guard_tests.rs"]
mod tests;
