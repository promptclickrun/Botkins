//! The cards and small apps a bot puts in a chat, and what happens when a person uses them.

pub mod a2ui_calls;
pub mod a2ui_host;
pub mod a2ui_tools;
pub mod apps;
pub mod artifact_events;
pub mod artifact_files;
pub mod artifacts;
pub mod dismiss;
pub mod frame_look;
pub mod frames;
pub mod fsx;
pub mod install;
pub mod link_preview;
pub mod media;
pub mod page_check;
pub mod panel_db;
pub mod path_detector;
pub mod seams;
pub mod sidepane;
pub mod surfaces;
pub mod text;
pub mod timers;
pub mod unshadow;
pub mod view_guard;

pub use install::{Cards, install, install_with};
