//! Puts upkeep in the host: the calls of the Learning inspector, and what the runner is told when
//! the host starts and stops, a bot goes or chats go (`upkeepRuns`, `upkeepUndo`, `upkeepStop` of
//! `runtime.mjs`).

use std::sync::Arc;

use bk_base::{Error, Result, Value};
use bk_core::{BoxFuture, Call, Feature, Registry, Workspace};
use bk_state::State;

use crate::{
    links::Links,
    runner::{Options, Upkeep},
};

/// Upkeep as a feature of the host.
pub struct Upkeeps {
    /// The runner. The passes of memory, people, dreaming and the feed are registered on it.
    pub upkeep: Arc<Upkeep>,
}

fn owner_only(call: &Call) -> Result<()> {
    if call.caller.is_owner() { Ok(()) } else { Err(Error::new("Only the owner can do that.")) }
}

fn limit_of(options: &Value) -> usize {
    match options.get("limit") {
        None | Some(Value::Null) => 40,
        Some(limit) => limit.as_f64().filter(|limit| *limit > 0.0).map_or(0, |limit| limit as usize),
    }
}

/// Puts upkeep in the host with nothing of the others. The passes are registered by their own installs.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Upkeeps> {
    install_with(ws, registry, Links::default(), Options::default())
}

/// [`install`], with what the others give.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, links: Links, options: Options) -> Arc<Upkeeps> {
    let me = Arc::new(Upkeeps { upkeep: Upkeep::new(ws, links, options) });
    ws.add_feature(me.clone());
    let upkeep = me.upkeep.clone();
    registry.work("upkeepRuns", move |call| {
        owner_only(call)?;
        let bot = call.args.at(0).as_str().filter(|bot| !bot.is_empty());
        upkeep.view(bot, limit_of(call.args.at(1)))
    });
    let upkeep = me.upkeep.clone();
    registry.call("upkeepUndo", move |call| {
        let upkeep = upkeep.clone();
        async move {
            owner_only(&call)?;
            let second = (call.args.0.len() > 1).then(|| call.args.at(1).clone());
            upkeep.undo(call.args.at(0), second.as_ref()).await
        }
    });
    let upkeep = me.upkeep.clone();
    registry.answer("upkeepStop", move |call| {
        owner_only(call)?;
        Ok(upkeep.stop(call.args.at(0).as_str().filter(|bot| !bot.is_empty())))
    });
    me
}

impl Feature for Upkeeps {
    fn start(&self, _ws: &Arc<Workspace>) {
        let upkeep = self.upkeep.clone();
        let Ok(handle) = tokio::runtime::Handle::try_current() else { return };
        handle.spawn(async move {
            if let Err(error) = upkeep.start().await {
                tracing::warn!("Upkeep: {error}");
            }
        });
    }

    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, chats: &[String]) {
        self.upkeep.forget_chats(chats);
    }

    fn bot_goes(&self, _ws: &Arc<Workspace>, state: &mut State, bot: &str) {
        if let Err(error) = self.upkeep.remove_bot_in(state, bot) {
            tracing::warn!("Upkeep could not forget a bot: {error}");
        }
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.upkeep.close();
        Box::pin(async {})
    }
}
