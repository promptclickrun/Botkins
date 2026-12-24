//! Memory effects are replayed after the workspace hold ends (Remembers::changing/reading).
use bk_base::Value;
use bk_core::Workspace;
use bk_engine::TurnEngine;
use bk_memory::{Remembers, ground::Neighbours};
use bk_proactive::Proactively;
use std::sync::{Arc, OnceLock, Weak};

pub struct MemoryEvents {
    ws: Weak<Workspace>,
    engine: Weak<TurnEngine>,
    memory: OnceLock<Weak<Remembers>>,
    proactive: OnceLock<Weak<Proactively>>,
    voice: OnceLock<Weak<bk_voice::context::VoiceContext>>,
}

impl MemoryEvents {
    pub fn new(ws: &Arc<Workspace>, engine: &Arc<TurnEngine>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), engine: Arc::downgrade(engine), memory: OnceLock::new(), proactive: OnceLock::new(), voice: OnceLock::new() })
    }

    pub fn connect_voice(&self, voice: &Arc<bk_voice::context::VoiceContext>) {
        let _ = self.voice.set(Arc::downgrade(voice));
    }

    pub fn connect(&self, memory: &Arc<Remembers>, proactive: &Arc<Proactively>) {
        let _ = self.memory.set(Arc::downgrade(memory));
        let _ = self.proactive.set(Arc::downgrade(proactive));
    }
}

impl Neighbours for MemoryEvents {
    fn schedule_voice_context(&self, bot: &str) {
        if let Some(voice) = self.voice.get().and_then(Weak::upgrade) {
            voice.schedule_voice_context(bot);
        }
    }

    fn remove_voice_context(&self, bot: &str) {
        if let Some(voice) = self.voice.get().and_then(Weak::upgrade) {
            voice.remove_voice_context(bot);
        }
    }

    fn release_bot_sessions(&self, bot: &str, busy: bool) {
        if let (Some(ws), Some(engine)) = (self.ws.upgrade(), self.engine.upgrade()) {
            engine.release_bot(&ws, bot, busy);
        }
    }

    fn stale_for_bot(&self, bot: &str) {
        if let Some(engine) = self.engine.upgrade() {
            engine.forget_told(Some(bot));
        }
    }

    fn stale_all(&self) {
        if let Some(engine) = self.engine.upgrade() {
            engine.forget_told(None);
        }
    }

    fn changed(&self) {
        if let Some(ws) = self.ws.upgrade() {
            ws.mark("memory");
        }
    }

    fn rebuild_people_derived(&self, bots: &[String]) {
        if let (Some(ws), Some(memory)) = (self.ws.upgrade(), self.memory.get().and_then(Weak::upgrade))
            && let Err(error) = memory.rebuild_people_derived(&ws, Some(bots))
        {
            tracing::warn!("could not refresh the people index: {error}");
        }
    }

    fn learn_proactive_rule(&self, bot: &str, rule: &str, topic: &str) -> Result<Value, String> {
        let agent = self.proactive.get().and_then(Weak::upgrade).ok_or("Proactive rules are not available on this host.")?;
        agent.learn_rule(bot, rule, topic)
    }

    fn proactive_traces(&self, bot: &str, args: &Value) -> Vec<Value> {
        self.proactive.get().and_then(Weak::upgrade).map(|agent| agent.traces(bot, args)).unwrap_or_default()
    }
}
