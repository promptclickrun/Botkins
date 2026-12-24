//! The person's Botkins profile on this computer, and everything that hangs on it.
//!
//! - [`manager`]: the profile itself (`desktop/desktop/profile.mjs`): the protected file, signing in, the directory of
//!   the person's computers, binding this computer and the paired ones.
//! - [`service`]: what the manager asks of the profile service, this computer's Link and the paired computers.
//! - [`text`]: the text rules and views of the profile.
//! - [`calls`]: the window's profile calls, the command line's, and what the host does around other calls
//!   (`main.mjs` and `terminal/serve.mjs`).
//! - [`peers`] and [`peer_http`]: the sealed channel between two computers of one owner
//!   (`desktop/desktop/teamwork-peers.mjs`). The channel itself is `bk_teamwork::peers`; this is what a host adds to it.
//! - [`homes`]: a home folder for each person whose bots start programs (`person-home.mjs`).
//! - [`lookups`]: the vault lookups a headless host asks the window for (`headless/login-lookups.mjs`).

pub mod calls;
pub mod homes;
pub mod lookups;
pub mod manager;
pub mod peer_http;
pub mod peers;
pub mod service;
pub mod text;

pub use calls::{CONTROL_CALLS, Hooks, Wiring, control_call, install};
pub use homes::PersonHomes;
pub use lookups::LoginLookups;
pub use manager::{Options, ProfileManager};
pub use service::{Local, ProfileService, Remote};
pub use text::{HostView, PROFILE_AVATARS, host_view, public_profile};
