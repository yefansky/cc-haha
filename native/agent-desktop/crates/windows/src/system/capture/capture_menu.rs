//! Menu evidence is retained only when the existing locator names this target.
use agent_desktop_core::{CaptureSurface, Deadline, Rect, WindowInfo};
pub(super) fn read(window: Option<&WindowInfo>, deadline: Deadline) -> Option<Vec<CaptureSurface>> {
    let window = window?;
    let target = crate::system::window::window_ops::parse_handle(&window.id) as isize;
    let menu = crate::system::menu::menu_state::locate_menu(window.pid, deadline).ok()??;
    let root = menu.root_handle();
    if menu.window != target && root != target {
        return None;
    }
    let bounds = if root == target {
        let element: crate::tree::element::UIAElement = menu.element.clone().into();
        match crate::tree::properties::read_one(
            &element,
            crate::tree::properties::property_ids::TreeProperty::BoundingRectangle,
        )
        .bounds()
        {
            agent_desktop_core::LocatorField::Known(bounds) => bounds,
            _ => return None,
        }
    } else {
        crate::system::window::window_enum::window_rect(
            root as crate::system::window::window_enum::WindowHandle,
        )
    };
    associated(target, menu.window, root, bounds).map(|surface| vec![surface])
}
fn associated(
    target: isize,
    located_under: isize,
    root: isize,
    bounds: Rect,
) -> Option<CaptureSurface> {
    if root == 0
        || (located_under != target && root != target)
        || bounds.width <= 0.0
        || bounds.height <= 0.0
        || bounds.validate().is_err()
    {
        return None;
    }
    Some(CaptureSurface {
        kind: "menu".into(),
        window_id: format!("w-{}", root as usize),
        bounds,
    })
}
pub(super) fn stable(
    before: Option<Vec<CaptureSurface>>,
    after: Option<Vec<CaptureSurface>>,
) -> Result<Option<Vec<CaptureSurface>>, ()> {
    match (before, after) {
        (Some(before), Some(after)) if before == after => Ok(Some(before)),
        (Some(_), Some(_)) => Err(()),
        _ => Ok(None),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn bounds() -> Rect {
        Rect {
            x: 10.,
            y: 10.,
            width: 80.,
            height: 50.,
        }
    }
    #[test]
    fn same_process_is_not_a_substitute_for_an_actual_menu_window_association() {
        assert!(associated(1, 2, 2, bounds()).is_none());
    }
    #[test]
    fn locator_rooted_at_the_target_can_publish_its_actual_menu_root() {
        let menu = associated(1, 1, 2, bounds()).unwrap();
        assert_eq!(menu.window_id, "w-2");
    }
    #[test]
    fn unread_menu_does_not_turn_into_an_observed_empty_list() {
        assert_eq!(stable(None, Some(vec![])).unwrap(), None);
    }
    #[test]
    fn changed_menu_identity_or_bounds_is_not_published_as_stable() {
        let first = associated(1, 1, 2, bounds()).unwrap();
        let second = associated(1, 1, 3, bounds()).unwrap();
        assert!(stable(Some(vec![first]), Some(vec![second])).is_err());
    }
}
