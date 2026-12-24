//! The people passes: `people` keeps the graph of the people and groups the owner speaks of, and `domains`
//! renders each bot's views of it at night (`upkeep-people.mjs`).

use std::sync::Arc;

use crate::passes::Pass;

mod domains;
mod extract;
mod people_pass;

pub use domains::Domains;
pub use people_pass::People;

/// Both passes, for the host to register.
pub fn passes() -> Vec<Arc<dyn Pass>> {
    vec![Arc::new(People), Arc::new(Domains)]
}
