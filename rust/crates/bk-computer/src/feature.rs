//! Computer use as a feature of the host: how it is put in, which calls it answers and which tools it gives a bot.
//!
//! Follows the `computerUse` wiring of desktop/desktop/runtime.mjs (`computerUseStatus`, `requestComputerUsePermission`, `beforeScreenInput`,
//! `onGeminiConnectionChanged`, `liveContext`) and `workspace.computerUse.close()`. Nothing runs and no timer is set until a task starts:
//! the loops live as long as their task does.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Result, Value};
use bk_core::{BoxFuture, Feature, Registry, Workspace};

use crate::{
    Neighbours,
    computer::ComputerUse,
    driver::{Bundled, Driver, Launch, Places, StdioDriver, resolve_bundled_cua_driver},
    live_context::live_context_for,
    tools::ComputerTools,
};

/// What the host gives computer use to work with: what other areas own, the driver program and how it is found.
pub struct Setup {
    pub neighbours: Neighbours,
    pub driver: Arc<dyn Driver>,
    pub resolve: Box<dyn Fn() -> Option<Bundled> + Send + Sync>,
    /// The operating system, as `process.platform` names it; the host's own when nothing is given.
    pub platform: Option<String>,
    /// The environment of the session, when it is not the process's own.
    pub env: Option<HashMap<String, String>>,
}

impl Setup {
    /// The bundled driver program, found where the host's package and an installed app keep it, and nothing of the other areas.
    pub fn bundled(places: Places) -> Self {
        let found = places.clone();
        let resolve = move || resolve_bundled_cua_driver(&found);
        let driver: Arc<dyn Driver> = StdioDriver::new(move || resolve_bundled_cua_driver(&places), Launch::default());
        Self { neighbours: Neighbours::default(), driver, resolve: Box::new(resolve), platform: None, env: None }
    }
}

/// Computer use in the host.
pub struct ComputerFeature {
    computer: Arc<ComputerUse>,
    neighbours: Neighbours,
}

/// Puts computer use in the host with the bundled driver and nothing of the other areas: a computer the host does not give a screen
/// to refuses every call.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<ComputerFeature> {
    install_with(
        ws,
        registry,
        Setup::bundled(Places { platform: bk_core::platform().to_owned(), arch: std::env::consts::ARCH.to_owned(), ..Places::default() }),
    )
}

/// Puts computer use in the host with what the other areas give.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, setup: Setup) -> Arc<ComputerFeature> {
    let Setup { neighbours, driver, resolve, platform, env } = setup;
    let computer = ComputerUse::new(ws, neighbours.clone(), driver, resolve, platform.as_deref(), env);
    let me = Arc::new(ComputerFeature { computer: computer.clone(), neighbours });
    ws.add_feature(me.clone());
    register(&me, registry);
    registry.tools(Arc::new(ComputerTools::new(computer)));
    me
}

fn register(me: &Arc<ComputerFeature>, registry: &mut Registry) {
    let status = me.computer.clone();
    registry.call("computerUseStatus", move |_| {
        let computer = status.clone();
        async move { Ok(computer.status().await) }
    });
    let asking = me.computer.clone();
    registry.call("requestComputerUsePermission", move |call| {
        let computer = asking.clone();
        async move { computer.request_permission(call.args.at(0)).await }
    });
}

impl ComputerFeature {
    /// Computer use itself, for what the host wires to it: its settings, the task of a chat, a take-over.
    pub fn computer(&self) -> &Arc<ComputerUse> {
        &self.computer
    }

    /// What the other areas give it, for who asks a model about a picture of a screen as it does.
    pub fn neighbours(&self) -> &Neighbours {
        &self.neighbours
    }

    /// The local context a live voice may use. `member_id` is set when a team member asks: they get nothing of the owner's notes.
    pub fn live_context(&self, ws: &Arc<Workspace>, chat_id: &str, bot_id: &str, member_id: Option<&str>) -> Value {
        live_context_for(ws, &self.neighbours, chat_id, bot_id, member_id)
    }

    /// Before the person's own input reaches the screen: the paired computer's jobs and the task end, and the call gives back when
    /// no click of theirs can follow.
    pub fn before_screen_input(&self) -> BoxFuture<Result<()>> {
        let computer = self.computer.clone();
        let cancelling = computer.cancel_paired();
        Box::pin(async move {
            tokio::join!(cancelling, computer.sessions.take_over());
            Ok(())
        })
    }

    /// A live provider's connection changed (Gemini's key or sign-in): a task that uses it ends.
    pub fn provider_changed(&self, id: &str) {
        self.computer.sessions.provider_changed(Some(id));
    }

    /// A setting that decides what a task may do changed (the mode, the model, the realtime switch): the task and what it saw end.
    pub fn settings_changed(&self) {
        self.computer.cancel_sessions();
    }
}

impl Feature for ComputerFeature {
    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut bk_state::State, chats: &[String]) {
        // A task of a chat that goes ends with it, so no click is made for a chat nobody can see any more.
        if self.computer.sessions.is_running() && chats.iter().any(|chat| self.computer.sessions.chat_id().as_deref() == Some(chat.as_str())) {
            self.computer.sessions.cancel();
        }
    }

    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        self.computer.close();
        Box::pin(async {})
    }
}
