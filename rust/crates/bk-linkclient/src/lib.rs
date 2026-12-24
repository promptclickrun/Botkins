//! The client's side of the Botkins link: what a phone, or another computer's Botkins, does to pair
//! with a computer and to follow it. It follows `mobile/src/link/*.ts`.

pub mod client;
pub mod deltas;
pub mod enroll;
pub mod error;
pub mod http;
pub mod keys;
pub mod pairing;
pub mod peer;
pub mod pr_reference;
pub mod profile;
pub mod relay;
pub mod socket;
pub mod upload;
pub mod wire;

pub use error::{ErrorCode, Failure, LinkError};
