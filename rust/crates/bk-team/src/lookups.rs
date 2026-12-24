//! What the rules may ask the workspace about: a chat, a bot, a task and so on, by id.
//!
//! The rules in `authorize` look at the thing a call names. The app answers from its own state, and
//! gives nothing for what is missing.

use bk_base::Value;

use crate::dynamic::D;

/// What a call names, found by id, and which kinds of answer this computer has at all.
///
/// The kinds are `chat`, `bot`, `task`, `project`, `space`, `panel`, `card`, `workflow`,
/// `workflowRun`, `request`, `run`, `scriptCommand`, `mcpServer` and `botBundle`.
pub trait Lookups {
    /// The call comes from a browser extension, which may only sync its browser tasks.
    fn browser(&self) -> bool {
        false
    }

    /// The call comes from a gadget, which is the owner's but is trusted with less.
    fn gadget(&self) -> bool {
        false
    }

    /// Whether this computer can answer for the kind at all. A computer from before spaces has
    /// no `space`; one that does not say who made each routine has no `routineOwners`.
    fn has(&self, kind: &str) -> bool;

    /// The thing of that kind with that id, or nothing. `None` as the key is a call with no such argument.
    fn get(&self, kind: &str, key: Option<&Value>) -> Option<&Value>;

    /// The projects with their shared files, for a call that reads a file.
    fn projects(&self) -> Option<&[Value]> {
        None
    }
}

/// Lookups from documents: each kind is a list of things with an `id`, or an object of them by id.
///
/// `{ "chat": [...], "bot": [...], "gadget": true, "routineOwners": true, "projects": [...] }`
#[derive(Clone, Debug, Default)]
pub struct JsonLookups {
    document: Value,
}

impl JsonLookups {
    /// Wraps a team document.
    pub fn new(document: Value) -> Self {
        Self { document }
    }
}

impl Lookups for JsonLookups {
    fn browser(&self) -> bool {
        D::of(&self.document).g("browser").truthy()
    }

    fn gadget(&self) -> bool {
        D::of(&self.document).g("gadget").truthy()
    }

    fn has(&self, kind: &str) -> bool {
        D::of(&self.document).g(kind).truthy()
    }

    fn get(&self, kind: &str, key: Option<&Value>) -> Option<&Value> {
        let source = D::of(&self.document).g(kind);
        if let Some(items) = source.arr() {
            return items.iter().find(|item| D::of(item).g("id") == D(key));
        }
        source.obj().and_then(|items| items.get(&crate::dynamic::property(D(key)))).filter(|item| !item.is_null())
    }

    fn projects(&self) -> Option<&[Value]> {
        D::of(&self.document).g("projects").arr()
    }
}

/// `lookup(kind, value, lookups)`.
pub(crate) fn lookup<'a>(lookups: &'a dyn Lookups, kind: &str, key: D) -> D<'a> {
    D(lookups.get(kind, key.0))
}
