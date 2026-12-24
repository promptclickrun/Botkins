//! What these features need from the link itself, which the link's owner provides.
//!
//! Every method has a default that does nothing (or reads what the workspace already holds), so the
//! features run, with less, when no link is wired in.

use std::sync::Arc;

use bk_base::{Map, Result, Value};
use bk_core::{Call, Workspace};

/// How a call reached this computer. Large uploads need a connection that isn't the relay.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Route {
    /// The phone's direct HTTP connection.
    Http,
    /// A direct peer connection.
    Peer,
    /// The relay.
    #[default]
    Relay,
}

/// The link, as these features use it.
pub trait Link: Send + Sync {
    /// The team document the link keeps: `team.views[person].chatSections|messagePins`. The default is
    /// the workspace's own copy.
    fn team(&self, ws: &Workspace) -> Arc<Value> {
        ws.team()
    }

    /// Changes a person's own view (`team.views[person]`) on the team as it is now, keeps it, and tells
    /// every device (the "team" part of the snapshot). The default changes the workspace's copy alone;
    /// the link's owner makes it also write the link's own store (`link.json`).
    fn change_view(&self, ws: &Workspace, person: &str, change: &mut dyn FnMut(&mut Map)) -> Result<()> {
        let mut team = (*ws.team()).clone();
        change_view_in(&mut team, person, change);
        ws.set_team(team);
        Ok(())
    }

    /// How a call reached this computer (`via` of the link's calls): the link knows the session behind it.
    /// Uploads of more than a few parts need a direct connection; the default is the relay, the strictest.
    fn route(&self, _call: &Call) -> Route {
        Route::Relay
    }

    /// Tells the link that the "typing" part of the snapshot changed, so it sends it to the devices
    /// that are connected. Called from the typing sweep timer's thread, never with a lock held.
    fn typing_changed(&self) {}
}

/// Changes a person's own view in a team document. A person without one gets one.
pub fn change_view_in(team: &mut Value, person: &str, change: &mut dyn FnMut(&mut Map)) {
    fn object<'a>(of: &'a mut Map, key: &str) -> &'a mut Map {
        let held = of.entry(key.to_owned()).or_insert(Value::Null);
        if !held.is_object() {
            *held = Value::Object(Map::new());
        }
        held.as_object_mut().expect("it was made an object")
    }
    if !team.is_object() {
        *team = Value::Object(Map::new());
    }
    let team = team.as_object_mut().expect("it was made an object");
    change(object(object(team, "views"), person));
}

/// A link that holds nothing: the defaults only.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoLink;

impl Link for NoLink {}
