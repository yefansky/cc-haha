use crate::{DisplayInfo, Rect, WindowInfo};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CaptureTarget {
    Display { index: usize, id: String },
    Window { window_id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CaptureMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surfaces: Option<Vec<CaptureSurface>>,
    pub coordinate_space: String,
    pub bounds: Rect,
    pub target: CaptureTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window: Option<WindowInfo>,
    pub displays: Vec<DisplayInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CaptureSurface {
    pub kind: String,
    pub window_id: String,
    pub bounds: Rect,
}
