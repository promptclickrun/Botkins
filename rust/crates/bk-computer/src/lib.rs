//! A bot works in the apps of a computer: it looks at the screen, clicks, types and scrolls, in a loop of its own with a model made for that,
//! while the person watches and can stop, correct or take over.
//!
//! Follows desktop/desktop/computer-*.mjs, cua-driver-bundle.mjs and live-context.mjs. What draws the screen, gives input and asks for
//! permissions belongs to the shell of the app ([`Screen`]); what a stream over WebRTC needs is [`neighbours::Connect`]; what other areas of the host give is
//! [`Neighbours`].

pub mod act;
pub mod computer;
pub mod display;
pub mod driver;
pub mod duplex;
pub mod events;
pub mod failure;
pub mod feature;
pub mod gemini;
pub mod inference;
pub mod live_context;
pub mod models;
pub mod neighbours;
pub mod node_display;
pub mod sequence;
pub mod signal;
pub mod standard;
pub mod stream;
pub mod tasks;
pub mod tools;
pub mod tree;

pub use neighbours::{Neighbours, Screen};
pub use signal::{Abort, Signal};
