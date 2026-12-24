//! A skill edit invalidates the bot's prompt and the command menus that used it.
use bk_core::{BoxFuture, Feature, Registry, Workspace};
use bk_engine::TurnEngine;
use bk_skills::{Neighbours, Options, SkillKeeper};
use std::sync::{Arc, Weak};
use tokio::runtime::Handle;

struct Changes {
    ws: Weak<Workspace>,
    engine: Weak<TurnEngine>,
    runtime: Handle,
}

impl Neighbours for Changes {
    fn changed(&self) {
        if let Some(engine) = self.engine.upgrade() {
            engine.clear_menus();
        }
    }
    fn release_bot_sessions(&self, bot: &str, busy: bool) {
        if let (Some(ws), Some(engine)) = (self.ws.upgrade(), self.engine.upgrade()) {
            // An edit may have been performed on the keeper's own disk thread.
            let _entered = self.runtime.enter();
            engine.release_bot(&ws, bot, busy);
        }
    }
    fn stale_prompts_of(&self, bot: &str) {
        if let Some(engine) = self.engine.upgrade() {
            engine.forget_told(Some(bot));
        }
    }
}

struct Drain(Weak<SkillKeeper>);

impl Feature for Drain {
    fn stop(&self, _: &Arc<Workspace>) -> BoxFuture<()> {
        let keeper = self.0.upgrade();
        Box::pin(async move {
            if let Some(keeper) = keeper {
                let _ = tokio::task::spawn_blocking(move || keeper.wait_idle()).await;
            }
        })
    }
}

pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, engine: &Arc<TurnEngine>, mcp: Arc<bk_mcp::integrations::Integrations>) -> Arc<SkillKeeper> {
    let neighbours = Arc::new(Changes { ws: Arc::downgrade(ws), engine: Arc::downgrade(engine), runtime: Handle::current() });
    let keeper = bk_skills::install(ws, registry, Options { neighbours, mcp: Some(mcp), ..Options::default() });
    ws.add_feature(Arc::new(Drain(Arc::downgrade(&keeper))));
    keeper
}
