//! Read the actual pointer after an accepted move; no target app policy.
use agent_desktop_core::{AdapterError, ErrorCode, Point};
pub(super) fn verify(expected: &Point) -> Result<(), AdapterError> {
    let actual = read(expected)?;
    if actual.x.round() != expected.x.round() || actual.y.round() != expected.y.round() {
        return Err(AdapterError::new(ErrorCode::ActionFailed,"Pointer did not arrive at the requested position")
            .with_details(serde_json::json!({"requested_position":{"x":expected.x,"y":expected.y},"actual_position":{"x":actual.x,"y":actual.y}})));
    }
    Ok(())
}
fn read(expected: &Point) -> Result<Point, AdapterError> {
    #[cfg(test)]
    {
        Ok(FORCED
            .with(|cell| cell.borrow().clone())
            .unwrap_or_else(|| expected.clone()))
    }
    #[cfg(all(target_os = "windows", not(test)))]
    {
        let _ = expected;
        let mut point = windows_sys::Win32::Foundation::POINT::default();
        if unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut point) } == 0 {
            return Err(AdapterError::new(
                ErrorCode::ActionFailed,
                "GetCursorPos could not confirm the pointer position",
            ));
        }
        Ok(Point {
            x: f64::from(point.x),
            y: f64::from(point.y),
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = expected;
        Err(AdapterError::not_supported("GetCursorPos"))
    }
}
#[cfg(test)]
thread_local! {static FORCED:std::cell::RefCell<Option<Point>>=const{std::cell::RefCell::new(None)};}
#[cfg(test)]
pub(super) fn force(point: Option<Point>) {
    FORCED.with(|cell| *cell.borrow_mut() = point);
}
