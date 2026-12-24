//! Speech by this computer's providers, as the Link uses it: for gadgets, for the "voice" part, and
//! to know whose a line of a voice call is.

use std::sync::Arc;

use bk_base::{Json, Result, Value, json, json::truthy};
use bk_core::BoxFuture;
use bk_linkextras::Spoken;
use bk_voice::{feature::Voices, providers::Reading};

use super::Hearing;

pub struct ByProviders(pub Arc<Voices>);

impl Hearing for ByProviders {
    fn transcribe(&self, wav: Vec<u8>, language: Option<String>) -> BoxFuture<Result<String>> {
        let desk = self.0.desk.clone();
        Box::pin(async move { desk.transcribe(wav, "wav", language.map(Value::from).as_ref(), None).await })
    }

    fn speak(&self, text: &str, bot: Option<&str>) -> BoxFuture<Result<Spoken>> {
        let (voice, text) = (self.0.voice.clone(), json!(text));
        let over = self.0.desk.bot_voice(bot).map(|voice| voice.at("tts").clone()).filter(truthy);
        Box::pin(async move {
            // A gadget plays samples: a provider that can send them is asked for them.
            let spoken = voice.speak(Reading { text, voice: None, speed: None, over, samples: true }).await?;
            Ok(Spoken { format: spoken.format.to_string(), audio: spoken.audio })
        })
    }

    fn settings(&self) -> Value {
        self.0.voice.settings()
    }

    fn has_local_models(&self) -> bool {
        self.0.voice.models_helper().is_some()
    }

    fn hears_here(&self) -> bool {
        self.0.desk.device_stt()
    }

    /// `[chatId, voiceId, text, …, { sessionId, role, afterVoiceId?, runId? }]`
    fn owns_line(&self, device: &str, member: Option<&str>, args: &[Value]) -> bool {
        let Some(said) = args.get(4) else { return false };
        let Some(id) = said.text("sessionId") else { return false };
        let belongs = |line: &Value| line.as_str().and_then(|line| line.strip_prefix(id)).is_some_and(|rest| rest.starts_with(':'));
        let Some(live) = self.0.voice.session(id) else { return false };
        live.provider != "codex"
            && live.chat_id.as_deref() == args.first().and_then(Value::as_str)
            && live.device_id.as_deref() == Some(device)
            && live.member_id.as_deref() == member
            && said.text("role") == Some("assistant")
            && args.get(1).is_some_and(&belongs)
            && said.get("afterVoiceId").is_none_or(belongs)
            && said.get("runId").is_none_or(Value::is_string)
    }
}
