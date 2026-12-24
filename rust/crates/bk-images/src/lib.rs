//! Pictures: what a bot draws with the provider the person chose, and the faces bots wear.
//!
//! Two halves follow `desktop/desktop/images/` and the `avatar-*`, `downloaded-faces`, `link/face-market`,
//! `link/botkin-heads` and `link/botkin-svg` modules of the JavaScript host.

pub mod avatar;
pub mod common;
pub mod error;
pub mod feature;
pub mod maker;
pub mod net;
pub mod providers;
pub mod seams;
pub mod settings;

#[cfg(test)]
mod tests;
