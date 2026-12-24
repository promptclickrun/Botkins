//! Private values a person types in for a bot, saved credentials in use, one-time codes and the
//! permissions around them.

pub mod app_fill;
pub mod browser;
pub mod coverage;
pub mod credential;
pub mod destinations;
pub mod feature;
pub mod fill_dom;
pub mod handlers;
pub mod himalaya;
pub mod home;
pub mod inputs;
pub mod otp;
pub mod otp_tools;
pub mod outcome;
pub mod perform;
pub mod plan;
pub mod recipients;
pub mod scrub;
pub mod seams;
pub mod text;
pub mod tools;
pub mod trusted;
pub mod vault;

pub use feature::{Options, Secure, install};
