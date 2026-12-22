//! One private Feed pool per workspace. The routine clock drives reads and the active check can
//! search the same pool locally. A tool's search terms never become a publisher request.
use std::sync::Arc;

use bk_base::{Json, Result};
use bk_core::{BoxFuture, Feature, Registry, Tool, ToolSource, Turn, Workspace};
use bk_proactive::{Proactively, outside::Around};
use bk_spaces::Spaces;
use bk_upkeep::{
    feed::{FeedDiscovery, Http, fetch_headlines},
    runner::Upkeep,
};

struct Headlines(Arc<FeedDiscovery>);

impl ToolSource for Headlines {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let chat = {
            let state = ws.read();
            if !state.run(&turn.run_id).is_some_and(|run| run.extra.at("recovery").truthy("proactiveCheck")) {
                return Vec::new();
            }
            state.chat(&turn.chat_id).cloned()
        };
        // search_tool resolves its own policy against current state.
        chat.and_then(|chat| self.0.search_tool(&chat)).into_iter().collect()
    }
}

impl Feature for Headlines {
    fn stop(&self, _: &Arc<Workspace>) -> BoxFuture<()> {
        let feed = self.0.clone();
        Box::pin(async move { feed.shutdown().await })
    }
}

pub fn install(
    ws: &Arc<Workspace>,
    registry: &mut Registry,
    owner: &Arc<Proactively>,
    spaces: &Arc<Spaces>,
    around: Arc<dyn Around>,
    upkeep: &Arc<Upkeep>,
) -> Result<Arc<FeedDiscovery>> {
    let reading = crate::discovery::FeedReading::new(ws, owner, spaces, &around)?;
    let http = Arc::new(Http::new()?);
    let feed = FeedDiscovery::new(
        upkeep.clone(),
        reading,
        Arc::new(move |stop| {
            let http = http.clone();
            Box::pin(async move { fetch_headlines(http, Default::default(), &stop).await })
        }),
    );
    let headlines = Arc::new(Headlines(feed.clone()));
    registry.tools(headlines.clone());
    ws.add_feature(headlines);
    Ok(feed)
}
