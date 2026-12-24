//! What Botkins does on its own while the person is away: it reads what happened since last time,
//! stages facts with where they came from, lets a model turn them into memory, people and the wiki,
//! puts memory in order at night ("dreaming") and keeps the person's feed.
//!
//! Follows `upkeep*.mjs`, `dreaming.mjs`, `feed-*.mjs` and `prepareUpkeepTools` of
//! `background-sync.mjs` in `desktop/desktop/`.

pub mod adapters;
pub mod clock;
pub mod dreaming;
pub mod failure;
pub mod feature;
pub mod feed;
pub mod goal_study;
mod jsre;
pub mod links;
pub mod memory;
pub mod passes;
pub mod people;
pub mod runner;
pub mod skills_review;
pub mod staging;
