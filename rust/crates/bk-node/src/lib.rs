//! This computer as a node of the owner's other computers: their bots run commands here under a
//! policy, read and write the files of shared projects, and look at the screen.

#[cfg(test)]
extern crate self as bk_node;

pub mod approvals;
pub mod exec;
pub mod files;
pub mod host;
pub mod install;
pub mod jobs;
pub mod jspath;
pub mod listing;
pub mod live;
pub mod messages;
pub mod ports;
pub mod process;
pub mod screen;
