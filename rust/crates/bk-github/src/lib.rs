//! Botkins on GitHub: the app installation bound through the relay, the mentions it answers, the
//! GitHub events that start workflows, and what a workflow writes back.
//!
//! Follows desktop/desktop/github-agent.mjs, workflow-github.mjs, workflow-github-events.mjs,
//! workflow-github-ledger.mjs and workflow-github-output.mjs, and the GitHub parts of workflows.mjs.
/// A regular expression made once, from a pattern fixed at build time.
macro_rules! pattern {
    ($name:ident, $($pattern:tt)+) => {
        static $name: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new(&format!($($pattern)+)).unwrap_or_else(|error| panic!("bad pattern: {error}")));
    };
}

pub mod agent;
pub mod auth;
pub mod events;
pub mod feature;
pub mod gh;
pub mod ingress;
pub mod jsx;
pub mod ledger;
pub mod mention;
pub mod mentions;
pub mod output;
pub mod poll;
pub mod polling;
pub mod relay;
pub mod signature;
