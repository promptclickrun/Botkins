//! Which calls a paired phone or computer may make, how each call's arguments are checked and made
//! whole before anything runs, and who a device's call is made as.
//!
//! It follows `mobile/link-host/methods.mjs`, `desktop/desktop/device-call.mjs` and the capability
//! lists of `desktop/desktop/runtime.mjs`. A refusal carries the sentence a person reads; one the
//! JavaScript throws as `Failure` has the code [`access::FAILURE`].

pub mod access;
pub mod agent;
pub mod bundle;
pub mod capabilities;
pub mod chat_calls;
pub mod checks;
pub mod context;
pub mod device_call;
pub mod external;
pub mod files;
pub mod folders;
pub mod goals;
pub mod guests;
pub mod hooks;
pub mod market;
pub mod memory;
pub mod methods;
pub mod names;
pub mod nodes;
pub mod people;
pub mod plugins;
pub mod projects;
pub mod providers;
pub mod recipe_drafts;
pub mod remote;
pub mod shapes;
pub mod simulators;
pub mod spaces;
pub mod tool_policy;
pub mod usage;
pub mod voice;
pub mod workflows;
pub mod workspace_paths;
