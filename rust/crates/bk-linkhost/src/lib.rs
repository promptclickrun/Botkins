//! The workspace's side of the Link.
//!
//! The Link process faces the network: it holds the sockets and the sessions, opens what a device
//! sent and seals what it gets back. Everything it carries is decided here: who a device belongs
//! to, what it may call, and which parts of the workspace it is sent as they change.
//!
//! Follows desktop/desktop/link/server.mjs.

pub mod devices;
pub mod host;
pub mod neighbors;
pub mod pairing;
mod parts;
pub mod profile;
pub mod secrets;
pub mod spaces;
pub mod store;
pub mod team;

pub use host::{Edge, EdgeStatus, LinkEvent, LinkHost, NoEdge, Principal};
pub use neighbors::Neighbors;
pub use pairing::{JoinBox, Joined, Refusal};
pub use profile::Rejected;
pub use store::{LinkStore, NewDevice, Steps};

use std::sync::Arc;

use bk_core::Registry;
use bk_relay::net::Net;

/// What the people's part of the Link is given when it is put in the host.
pub struct People {
    /// Whether this computer is a managed one: a phone can't turn phone access on or off from here.
    pub managed: bool,
    /// The rest of the host, as the Link meets it.
    pub neighbors: Arc<dyn neighbors::Neighbors>,
    /// How requests reach the relay and the profile service.
    pub net: Arc<dyn Net>,
    /// The saved credentials, the grants and the code handles.
    pub secrets: secrets::Secrets,
}

/// Registers every call of the people's part of the Link: devices, pairing, the team, the profile, secrets and spaces.
///
/// It also starts the publisher of link copies and the alerts when a runtime is running. A listener of
/// [`host::LinkEvent::TeamAccess`] is the wirer's: it narrows the work of a member whose role got smaller.
pub fn install_people(host: &Arc<LinkHost>, registry: &mut Registry, people: People) {
    host.set_neighbors(people.neighbors);
    host.set_net(people.net);
    devices::install(host, registry, people.managed);
    team::install(host, registry);
    profile::install(host, registry);
    spaces::install(host, registry);
    secrets::install(registry, Arc::new(people.secrets));
    if tokio::runtime::Handle::try_current().is_ok() {
        host.start_spaces();
    }
}
