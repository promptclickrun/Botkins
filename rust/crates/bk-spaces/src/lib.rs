//! Spaces, the cards and goals of the board, and the files of a goal.
//!
//! A space is a page of panels (small apps a bot makes) that people share. The board holds the
//! cards bots post to Feed, Ideas and Goals; a goal has a folder of its own. This crate follows
//! `spaces.mjs`, `panel-snapshot.mjs`, `headless/space-events.mjs`, `board.mjs`,
//! `goal-workspaces.mjs` and `goal-study.mjs`. The database of a panel is `bk-cards`'
//! `panel_db`, the rules of the link are `bk-team`'s, and a panel itself is `bk-routines`'.

pub mod board;
pub mod install;
pub mod tools;

pub use install::{LinkHost, install, install_with};
pub use spaces::{Rules, Spaces};
pub mod fold {
    pub use bk_memory::hill::fold;
}
pub mod goal_study;
pub mod goal_workspaces;
pub mod hooks;
pub mod model_json;
pub mod panel_ops;
pub mod panel_snapshot;
pub mod space_events;
pub mod spaces;
