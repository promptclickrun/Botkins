//! A home folder of each team member's own, for the shells and programs their bots run
//! (`desktop/desktop/person-home.mjs` and `commandHomePerson` of `continuity-guard.mjs`).
//!
//! The folders, their names and their permissions (0700) are `bk_secure::home`, which the other
//! features that start a program for a person share. This gives the turn's shells the person's
//! `HOME` and XDG folders, so a member's `gh auth login` is not written into the owner's home.

use std::{path::Path, sync::Arc};

use bk_base::{Map, Value};
use bk_core::{Homes, Turn, Workspace};
use bk_secure::home::{command_home, person_root};
use bk_state::State;

/// The homes of the people of a computer.
#[derive(Default)]
pub struct PersonHomes;

fn env_of(home: &Path) -> Map {
    let (config, data, state, cache) = (home.join(".config"), home.join(".local").join("share"), home.join(".local").join("state"), home.join(".cache"));
    let text = |path: &Path| Value::String(path.to_string_lossy().into_owned());
    let mut env = Map::new();
    for (name, path) in
        [("HOME", home), ("USERPROFILE", home), ("XDG_CONFIG_HOME", &config), ("XDG_DATA_HOME", &data), ("XDG_STATE_HOME", &state), ("XDG_CACHE_HOME", &cache)]
    {
        env.insert(name.to_owned(), text(path));
    }
    env
}

impl Homes for PersonHomes {
    /// `{ HOME, USERPROFILE, XDG_* }` of the person a turn belongs to, or null for the owner, whose turns keep the
    /// computer's own home.
    fn shell_home(&self, ws: &Workspace, state: &State, turn: &Arc<Turn>) -> Value {
        let person = turn.see(state, |chat| ws.people(state).command_home(chat, &turn.sender, turn.run(state, Clone::clone).as_ref()));
        match command_home(ws.dir(), &person) {
            Ok(home) => {
                home.map_or(Value::Null, |home| Value::Object(home.env.into_iter().map(|(name, path)| (name.to_owned(), Value::String(path))).collect()))
            }
            Err(error) => {
                // A member never falls back to the owner's home: the folders it names are the ones a command is given, and
                // it fails there if they can't be made.
                tracing::warn!("a person's home folder could not be made: {error}");
                Value::Object(env_of(&person_root(ws.dir(), &person).join("home")))
            }
        }
    }
}
