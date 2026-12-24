//! What a bot remembers, the people it knows of, and what of that it is told.

pub mod access;
pub mod context;
pub mod erase;
pub mod feature;
pub mod files;
pub mod ground;
pub mod guard;
pub mod hill;
mod jsre;
pub mod live;
pub mod memory;
mod patterns;
pub mod people;
pub mod people_ops;
pub mod personalities;
pub mod preferences;
pub mod profile_files;
pub mod recall;
pub mod sqlite;
pub mod synthesis;
pub mod tier;
mod tools;
pub mod val;

pub use feature::{Links, Remembers, install, install_with};
