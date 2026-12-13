#[cfg(all(target_os = "windows", not(test)))]
use super::WindowIdentityFact;
use super::{Reader, WindowFact};
use agent_desktop_core::{AdapterError, Deadline, DisplayInfo, Point};
pub(super) struct Facts;

#[cfg(all(target_os = "windows", not(test)))]
impl Reader for Facts {
    fn identity(&self, id: &str) -> Result<WindowIdentityFact, AdapterError> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
        };
        let handle = crate::system::window::window_ops::parse_handle(id);
        let mut pid = 0;
        if handle.is_null()
            || unsafe { IsWindow(handle) } == 0
            || unsafe { GetWindowThreadProcessId(handle, &mut pid) } == 0
        {
            return Err(AdapterError::stale_ref_because(
                "Observed window identity could not be read",
            ));
        }
        let pid = crate::system::window::frame_identity::hosted_application_pid(handle)
            .map(u32::from)
            .unwrap_or(pid);
        Ok(WindowIdentityFact {
            id: id.into(),
            pid,
            visible: unsafe { IsWindowVisible(handle) } != 0,
            minimized: unsafe { IsIconic(handle) } != 0,
        })
    }
    fn displays(&self, deadline: Deadline) -> Result<Vec<DisplayInfo>, AdapterError> {
        crate::system::display::list_displays_live(deadline)
    }
    fn window(&self, id: &str) -> Result<WindowFact, AdapterError> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
        };
        let handle = crate::system::window::window_ops::parse_handle(id);
        if handle.is_null() || unsafe { IsWindow(handle) } == 0 {
            return Err(AdapterError::stale_ref_because(
                "Observed window is no longer present",
            ));
        }
        let mut rect = windows_sys::Win32::Foundation::RECT::default();
        let mut pid = 0;
        if unsafe { GetWindowRect(handle, &mut rect) } == 0
            || unsafe { GetWindowThreadProcessId(handle, &mut pid) } == 0
        {
            return Err(AdapterError::stale_ref_because(
                "Observed window facts could not be read",
            ));
        }
        let pid = crate::system::window::frame_identity::hosted_application_pid(handle)
            .map(u32::from)
            .unwrap_or(pid);
        Ok(WindowFact {
            id: id.into(),
            bounds: crate::system::runtime::win_rect::rect_of(&rect),
            pid,
            visible: unsafe { IsWindowVisible(handle) } != 0,
            minimized: unsafe { IsIconic(handle) } != 0,
        })
    }
    fn foreground(&self) -> Result<Option<String>, AdapterError> {
        let handle = unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
        Ok(root_id(handle))
    }
    fn hit(&self, point: &Point) -> Result<Option<String>, AdapterError> {
        let point = windows_sys::Win32::Foundation::POINT {
            x: point.x.round() as i32,
            y: point.y.round() as i32,
        };
        Ok(root_id(unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::WindowFromPoint(point)
        }))
    }
}
#[cfg(all(target_os = "windows", not(test)))]
fn root_id(handle: crate::system::window::window_enum::WindowHandle) -> Option<String> {
    if handle.is_null() {
        return None;
    }
    let root = unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::GetAncestor(
            handle,
            windows_sys::Win32::UI::WindowsAndMessaging::GA_ROOT,
        )
    };
    if root.is_null() {
        None
    } else {
        Some(crate::system::window::window_ops::window_id(root))
    }
}
#[cfg(not(target_os = "windows"))]
impl Reader for Facts {
    fn displays(&self, _: Deadline) -> Result<Vec<DisplayInfo>, AdapterError> {
        Err(AdapterError::not_supported("Windows observation"))
    }
    fn window(&self, _: &str) -> Result<WindowFact, AdapterError> {
        Err(AdapterError::not_supported("Windows observation"))
    }
    fn foreground(&self) -> Result<Option<String>, AdapterError> {
        Err(AdapterError::not_supported("Windows observation"))
    }
    fn hit(&self, _: &Point) -> Result<Option<String>, AdapterError> {
        Err(AdapterError::not_supported("Windows observation"))
    }
}
#[cfg(all(test, target_os = "windows"))]
pub(super) mod fake {
    use super::*;
    use std::{cell::Cell, cell::RefCell, collections::HashMap, rc::Rc};
    #[derive(Clone)]
    pub(crate) struct Fixture {
        pub displays: Vec<DisplayInfo>,
        pub windows: HashMap<String, WindowFact>,
        pub foreground: Option<String>,
        pub hit: Option<String>,
        pub display_reads: Rc<Cell<usize>>,
        pub foreground_reads: Rc<Cell<usize>>,
        pub foreground_sequence: std::collections::VecDeque<Option<String>>,
        pub hit_sequence: std::collections::VecDeque<Option<String>>,
    }
    thread_local! {static FIXTURE:RefCell<Option<Fixture>>=const{RefCell::new(None)};}
    pub(crate) struct Scope(Option<Fixture>);
    pub(crate) fn install(fixture: Fixture) -> Scope {
        Scope(FIXTURE.with(|cell| cell.replace(Some(fixture))))
    }
    impl Drop for Scope {
        fn drop(&mut self) {
            FIXTURE.with(|cell| cell.replace(self.0.take()));
        }
    }
    pub(crate) fn update(f: impl FnOnce(&mut Fixture)) {
        FIXTURE.with(|cell| {
            f(cell
                .borrow_mut()
                .as_mut()
                .expect("pure observation fixture"))
        });
    }
    fn read<T>(f: impl FnOnce(&Fixture) -> T) -> Result<T, AdapterError> {
        FIXTURE
            .with(|cell| cell.borrow().as_ref().map(f))
            .ok_or_else(|| {
                AdapterError::stale_ref_because("No pure observation fixture was installed")
            })
    }
    impl Reader for Facts {
        fn displays(&self, _: Deadline) -> Result<Vec<DisplayInfo>, AdapterError> {
            read(|f| {
                f.display_reads.set(f.display_reads.get() + 1);
                f.displays.clone()
            })
        }
        fn window(&self, id: &str) -> Result<WindowFact, AdapterError> {
            read(|f| f.windows.get(id).cloned())?
                .ok_or_else(|| AdapterError::stale_ref_because("Fake observed window is gone"))
        }
        fn foreground(&self) -> Result<Option<String>, AdapterError> {
            let mut value = None;
            update(|f| {
                f.foreground_reads.set(f.foreground_reads.get() + 1);
                value = Some(
                    f.foreground_sequence
                        .pop_front()
                        .unwrap_or_else(|| f.foreground.clone()),
                );
            });
            Ok(value.unwrap())
        }
        fn hit(&self, _: &Point) -> Result<Option<String>, AdapterError> {
            let mut value = None;
            update(|f| value = Some(f.hit_sequence.pop_front().unwrap_or_else(|| f.hit.clone())));
            Ok(value.unwrap())
        }
    }
}
