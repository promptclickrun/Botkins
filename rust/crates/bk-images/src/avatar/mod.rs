//! The faces bots wear: drawn by a model as a few filled paths and checked here (`drawing`), rendered
//! and compiled into the pieces a downloaded face carries (`render`).

pub mod drawing;
pub mod examples;
pub mod faces;
pub mod files;
pub mod heads;
pub mod kit;
pub mod market;
pub mod model;
pub mod render;
pub mod studio;

pub use drawing::{AVATAR_LIMITS, Drawing, Eyes, Part, Role, validate};
pub use render::{Face, Fault, compile};
