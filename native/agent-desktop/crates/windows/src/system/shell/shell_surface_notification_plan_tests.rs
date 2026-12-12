//! Pure table selection only: never resolves UIA or raises/dismisses a surface.
use super::*;

#[test]
fn notification_chord_tracks_the_windows_11_split_for_open_and_toggle_close() {
    for (build, expected_key) in [
        (19_045, VK_A),
        (22_000, VK_N),
        (26_300, VK_N),
    ] {
        let row = row_for_build(SnapshotSurface::ActionCenter, build).unwrap();
        let SurfaceRaise::Accelerator { modifiers, key } = row.raise else {
            panic!("notifications must use a shell accelerator");
        };
        assert_eq!(modifiers, &[VK_LWIN]);
        assert_eq!(key, expected_key, "Windows build {build}");
        assert_eq!(row.dismiss, SurfaceDismiss::Toggle);
    }
}


