//! The feed: public headlines, the passes that keep ideas and the owner's taste, and the discovery of public reading
//! (`feed-upkeep.mjs`, `feed-headlines.mjs`, `feed-discovery.mjs`).

use std::sync::Arc;

mod discovery;
mod headlines;
mod taste;
mod undo;
mod xml;

pub use discovery::{Config, DECISIONS, FeedDiscovery, FetchHeadlines, Gate, Reading};
pub use headlines::{Fetch, Head, Http, Options, PublicFeed, Response, Story, body_wanted, clean_title, fetch_headlines, parse_feed, public_feeds, public_url};

pub use taste::{
    FEED_TASTE_FILE, FEED_TASTE_MAX_BYTES, FeedTaste, IdeasRetire, feed_taste_summary, normalize_feed_taste_text, private_board_item, read_feed_taste,
    record_board_rating, vote_key,
};
pub use undo::{FeedHooks, undo_retired_idea};

/// The passes this part gives the runner.
pub fn passes() -> Vec<Arc<dyn crate::passes::Pass>> {
    vec![Arc::new(IdeasRetire), Arc::new(FeedTaste)]
}
