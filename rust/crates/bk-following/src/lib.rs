//! Following up ("continuous-improvement-v1"): the owner's private list of matters a bot promised to come back to.
//!
//! Follows `desktop/desktop/improvement/*.mjs`. Off unless `BOTKINS_ENABLE_FOLLOWING=1`, and off costs nothing: no timer, no
//! work after a turn, no key of the state read or written, and the two calls answer that Following up is unsupported.

pub mod contract;
pub mod feature;
pub mod follow_up;
pub mod jobs;
pub mod matters;
pub mod policy;
pub mod runner;
pub mod schema;
pub mod tools;

pub use feature::{Following, Options, install};
