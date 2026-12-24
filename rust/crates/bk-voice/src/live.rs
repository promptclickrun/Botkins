//! Live voice sessions: what a client needs to connect to a provider's realtime voice, the sessions
//! this crate set up, and hearing a voice before choosing it.
//!
//! Follows link/voice.mjs (`live`, `endLive`, `previewLive`, `tools`, the `live*` methods per
//! provider, `openaiSession`, `realtime`, `callsOf`, `trimSchema`, `elevenTool`). The microphone
//! goes to the provider from the client; this crate only holds the key, makes the short-lived
//! secret and hands back the answer. No provider session stays open here.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use sha2::{Digest, Sha256};

use crate::{
    net::{Body, Form, Request},
    providers::Sending,
    rules::*,
    speak::speaking_in,
    voice::{CodexLive, Session, Voice},
};

/// Whom a live voice speaks for.
#[derive(Clone, Debug, Default)]
pub struct About {
    pub chat_id: Option<String>,
    pub bot_id: Option<String>,
    pub bot_name: Option<String>,
    pub device_id: Option<String>,
    /// `{ memberId, … }`: who is talking.
    pub author: Option<Value>,
    /// The busy setting of the device that is spoken to ("voice-call-v1").
    pub delivery: Option<String>,
    /// The person is driving ("voice-place-v1").
    pub drives: bool,
}

/// What a live session is set up with; every part is checked as JavaScript's `live` checks it.
#[derive(Default)]
pub struct LiveRequest {
    pub provider: Option<Value>,
    pub sdp: Option<Value>,
    pub instructions: Option<Value>,
    pub voice: Option<Value>,
    pub tools: Option<Value>,
    pub first_message: Option<Value>,
    pub about: Option<About>,
    /// A bot's own live voice (`clean_bot_voice(bot.voice).live`).
    pub over: Option<Value>,
}

/// What hearing a voice is asked with.
#[derive(Default)]
pub struct PreviewRequest {
    pub provider: Option<Value>,
    pub voice: Option<Value>,
    pub text: Option<Value>,
    pub sdp: Option<Value>,
    pub id: Option<Value>,
    pub say: Option<Value>,
    /// `stop === true`.
    pub stop: bool,
    pub over: Option<Value>,
}

/// What a preview gives back.
#[derive(Clone, Debug, PartialEq)]
pub enum Preview {
    /// `{ ok }`.
    Done(bool),
    /// `{ kind: "webrtc", id, sdp }`.
    Webrtc { id: String, sdp: String },
    /// `{ kind: "audio", audio, format }`.
    Audio { audio: Vec<u8>, format: &'static str },
}

fn new_id() -> String {
    use base64::Engine as _;
    format!("live-{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<9>()))
}

fn bad_offer(sdp: &str) -> bool {
    js::len(sdp) > 100_000 || !sdp.starts_with("v=0")
}

impl Voice {
    /// The provider a session asked for this way would be with; null when none is chosen.
    pub fn live_provider(&self, provider: Option<&Value>, over: Option<&Value>) -> Value {
        effective_live(&self.data().live, over, provider).provider
    }

    /// Sets up one live voice session and returns what the caller needs to connect (see VOICE.md).
    pub async fn live(&self, request: LiveRequest) -> Result<Value> {
        self.adapter.permit()?;
        let LiveRequest { provider, sdp, instructions, voice, tools, first_message, about, over } = request;
        // `over` is a bot's own live voice; a provider named by the caller comes first.
        let resolved = effective_live(&self.data().live, over.as_ref(), provider.as_ref());
        let Some(choice) = resolved.provider.as_str().map(str::to_owned) else { return Err(Error::new("Pick a live voice in Settings › Voice first.")) };
        if !LIVE_PROVIDERS.contains(&choice.as_str()) {
            return Err(Error::new("That provider doesn't do live voice."));
        }
        let given = |value: &Option<Value>| value.clone().filter(|value| !value.is_null());
        let instructions = match given(&instructions) {
            None => None,
            Some(text) => Some(text.as_str().map(str::to_owned).ok_or_else(|| Error::new("Live voice instructions must be text."))?),
        };
        let first_message = match given(&first_message) {
            None => None,
            Some(text) => Some(
                text.as_str()
                    .filter(|text| js::len(text) <= 1000)
                    .map(str::to_owned)
                    .ok_or_else(|| Error::new("The first message is up to 1,000 characters."))?,
            ),
        };
        let voice = match given(&voice) {
            None => None,
            Some(text) => Some(text.as_str().filter(|text| is_name(text)).map(str::to_owned).ok_or_else(|| Error::new("That voice isn't valid."))?),
        };
        let sdp = match given(&sdp) {
            None => None,
            Some(text) => {
                Some(text.as_str().filter(|text| !bad_offer(text)).map(str::to_owned).ok_or_else(|| Error::new("That connection offer isn't valid."))?)
            }
        };
        let list = self.tools(tools.as_ref())?;
        let model = resolved.model.clone();
        let who = voice.or(resolved.voice.clone());
        let prompt = instructions.unwrap_or_default();
        // Only one active non-preview live session per chat: end any earlier session for the same chat
        // so an orphaned or restarted Codex session cannot run in parallel and duplicate transcripts/responses.
        let about = about.unwrap_or_default();
        if let Some(chat) = about.chat_id.as_deref().filter(|chat| !chat.is_empty()) {
            let old: Vec<String> =
                self.inner.lock().sessions.iter().filter(|(_, old)| !old.preview && old.chat_id.as_deref() == Some(chat)).map(|(id, _)| id.clone()).collect();
            for id in old {
                self.end_live(&id);
            }
        }
        let session = match choice.as_str() {
            "codex" => self.live_codex(sdp, who, prompt, list, &about).await?,
            "openai" => {
                self.live_openai(sdp, model.unwrap_or_else(|| OPENAI_LIVE.to_owned()), Some(who.unwrap_or_else(|| OPENAI_LIVE_VOICE.to_owned())), prompt, list)
                    .await?
            }
            "azure" => {
                let deployment = model.unwrap_or_else(|| AZURE_LIVE.to_owned());
                // MAI-Realtime-1 publishes no voice list, so with none chosen it speaks in its own default.
                let voice = who.or_else(|| if deployment.to_ascii_lowercase().starts_with("mai-") { None } else { Some(AZURE_LIVE_VOICE.to_owned()) });
                self.live_azure(sdp, deployment, voice, prompt, list).await?
            }
            "gemini" => self.live_gemini(model.unwrap_or_else(|| GEMINI_LIVE.to_owned()), who.unwrap_or_else(|| GEMINI_VOICE.to_owned()), prompt, list).await?,
            _ => self.live_eleven(who, prompt, list, first_message).await?,
        };
        let id = session.text("id").unwrap_or("").to_owned();
        self.remember(
            id,
            Session {
                provider: choice.clone(),
                at: (self.now)(),
                preview: false,
                chat_id: about.chat_id.clone(),
                device_id: about.device_id.clone(),
                member_id: about.author.as_ref().and_then(|author| author.text("memberId")).map(str::to_owned),
            },
        );
        // Turned off while the provider was answering: nobody gets the way in.
        if let Err(off) = self.adapter.permit() {
            self.end_live(session.text("id").unwrap_or(""));
            return Err(off);
        }
        // The provider the session is with, so a client can check its addresses belong to that provider ("live-endpoint-v1").
        let mut out = session;
        out.put("provider", choice);
        Ok(out)
    }

    /// Keeps a session; only the oldest are forgotten when too many are open, and a Codex one is ended first.
    fn remember(&self, id: String, session: Session) {
        {
            let mut inner = self.inner.lock();
            inner.sessions.retain(|(known, _)| *known != id);
            inner.sessions.push((id, session));
        }
        loop {
            let oldest = {
                let inner = self.inner.lock();
                if inner.sessions.len() <= MAX_SESSIONS {
                    break;
                }
                inner.sessions[0].0.clone()
            };
            self.end_live(&oldest);
        }
    }

    /// The session this module set up, if it is one.
    pub fn session(&self, id: &str) -> Option<Session> {
        self.inner.lock().sessions.iter().find(|(known, _)| known == id).map(|(_, session)| session.clone())
    }

    /// Ends a session this module set up. An id it doesn't know is ignored.
    pub fn end_live(&self, id: &str) {
        let known = {
            let mut inner = self.inner.lock();
            inner.previews.remove(id);
            let at = inner.sessions.iter().position(|(known, _)| known == id);
            at.map(|at| inner.sessions.remove(at).1)
        };
        if known.is_some_and(|known| known.provider == "codex")
            && let Some(codex) = self.adapter.codex()
        {
            codex.end(id);
        }
    }

    /// The previews that this computer's own window plays.
    pub(crate) fn own_previews(&self) -> Vec<String> {
        self.inner.lock().sessions.iter().filter(|(_, session)| session.preview && session.device_id.is_none()).map(|(id, _)| id.clone()).collect()
    }

    /// Ends every session; a call ends when its app goes away.
    pub fn end_all_live(&self) {
        let ids: Vec<String> = self.inner.lock().sessions.iter().map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.end_live(&id);
        }
    }

    /// Ends the sessions a device started: a call ends when its device goes away.
    pub fn end_live_for_device(&self, device_id: &str) {
        let ids: Vec<String> =
            self.inner.lock().sessions.iter().filter(|(_, session)| session.device_id.as_deref() == Some(device_id)).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.end_live(&id);
        }
    }

    /// Previews a live voice so a person can hear it before choosing it.
    /// - For Gemini, OpenAI, and ElevenLabs: synthesizes a short sample clip via the provider's TTS
    ///   endpoint using the same voice name and returns audio (cached).
    /// - For Codex (ChatGPT sign-in): starts an ephemeral zero-tool WebRTC session with a receive-only
    ///   offer, then speaks the sample once connected via `say` and tears down via `stop`.
    pub async fn preview_live(&self, request: PreviewRequest) -> Result<Preview> {
        let PreviewRequest { provider, voice, text, sdp, id, say, stop, over } = request;
        if !stop {
            self.adapter.permit()?;
        }
        let known_preview = |id: &Option<Value>| id.as_ref().and_then(Value::as_str).filter(|id| self.inner.lock().previews.contains(*id)).map(str::to_owned);
        if stop {
            if let Some(id) = known_preview(&id) {
                self.end_live(&id);
            }
            return Ok(Preview::Done(true));
        }
        if let Some(say) = say.as_ref().filter(|say| !say.is_null()) {
            let Some(id) = known_preview(&id) else { return Err(Error::new("That voice preview has already ended.")) };
            let Some(say) = say.as_str().filter(|say| !js::trim(say).is_empty()) else { return Err(Error::new("There is nothing to preview.")) };
            if js::len(say) > MAX_PREVIEW_TEXT {
                return Err(Error::new(format!("The sample text is up to {MAX_PREVIEW_TEXT} characters.")));
            }
            let Some(codex) = self.adapter.codex() else { return Err(Error::new("Codex isn't available in this app.")) };
            let said = codex.say(&id, &format!("Say only the following sample aloud, word for word, with no extra words: {}", js::trim(say))).await;
            return Ok(Preview::Done(said));
        }
        let resolved = effective_live(&self.data().live, over.as_ref(), provider.as_ref());
        let Some(choice) = resolved.provider.as_str().map(str::to_owned) else { return Err(Error::new("Pick a live voice in Settings › Voice first.")) };
        if !LIVE_PREVIEW_PROVIDERS.contains(&choice.as_str()) {
            return Err(Error::new("Live voice previews aren't available for this provider."));
        }
        let voice = match voice.filter(|voice| !voice.is_null()) {
            None => None,
            Some(voice) => Some(voice.as_str().filter(|voice| is_name(voice)).map(str::to_owned).ok_or_else(|| Error::new("That voice isn't valid."))?),
        };
        let text = match text.filter(|text| !text.is_null()) {
            None => None,
            Some(text) => Some(
                text.as_str()
                    .filter(|text| js::len(text) <= MAX_PREVIEW_TEXT)
                    .map(str::to_owned)
                    .ok_or_else(|| Error::new(format!("The sample text is up to {MAX_PREVIEW_TEXT} characters.")))?,
            ),
        };
        let sample = text.as_deref().map(js::trim).filter(|text| !text.is_empty()).unwrap_or(DEFAULT_PREVIEW_SAMPLE).to_owned();
        let who = voice.filter(|voice| !voice.is_empty()).or(resolved.voice.clone().filter(|voice| !voice.is_empty()));
        if choice == "codex" {
            let Some(sdp) = sdp.as_ref().and_then(Value::as_str).filter(|sdp| !bad_offer(sdp)) else {
                return Err(Error::new("That connection offer isn't valid."));
            };
            let Some(codex) = self.adapter.codex() else { return Err(Error::new("Codex isn't available in this app.")) };
            let signed_in = self.refresh_codex().await;
            if signed_in != self.inner.lock().codex_shown {
                (self.on_change)();
            }
            if !signed_in {
                return Err(Error::new("Sign in to Codex on your computer first."));
            }
            let answer = match codex.preview(sdp.to_owned(), who).await {
                Ok(answer) => answer,
                Err(error) if !error.is_system() => return Err(error),
                Err(_) => {
                    (self.log)("voice: Codex preview failed");
                    return Err(Error::new("Codex couldn't start a voice preview."));
                }
            };
            if answer.sdp.is_empty() || answer.id.is_empty() {
                return Err(Error::new("Codex sent back something unexpected."));
            }
            self.inner.lock().previews.insert(answer.id.clone());
            self.remember(
                answer.id.clone(),
                Session { provider: "codex".to_owned(), at: (self.now)(), preview: true, chat_id: None, device_id: None, member_id: None },
            );
            if let Err(off) = self.adapter.permit() {
                self.end_live(&answer.id);
                return Err(off);
            }
            return Ok(Preview::Webrtc { id: answer.id, sdp: answer.sdp });
        }
        let model = match choice.as_str() {
            "gemini" => GEMINI_TTS_DEFAULT,
            "openai" => OPENAI_TTS_DEFAULT,
            _ => ELEVEN_TTS_DEFAULT,
        };
        let target_voice = who.or_else(|| match choice.as_str() {
            "gemini" => Some(GEMINI_VOICE.to_owned()),
            "openai" => Some(OPENAI_LIVE_VOICE.to_owned()),
            _ => None,
        });
        let key = js::stringify(&json!([choice, model, target_voice.clone().unwrap_or_default(), sample]));
        let now = (self.now)();
        let hit = {
            let mut inner = self.inner.lock();
            match inner.preview_cache.iter().position(|(known, _)| *known == key) {
                Some(at) => {
                    let entry = inner.preview_cache.remove(at);
                    if now - entry.1.0 < PREVIEW_CACHE_MS {
                        let (_, audio, format) = entry.1.clone();
                        inner.preview_cache.push(entry);
                        return Ok(Preview::Audio { audio, format });
                    }
                    true
                }
                None => false,
            }
        };
        let mut over = json!({"provider": choice, "model": model});
        if let Some(voice) = &target_voice {
            over.put("voice", voice.clone());
        }
        let reading =
            crate::providers::Reading { text: json!(sample), voice: target_voice.as_ref().map(|voice| json!(voice)), over: Some(over), ..Default::default() };
        let spoken = self.speak(reading).await?;
        let mut inner = self.inner.lock();
        if hit {
            inner.preview_cache.retain(|(known, _)| *known != key);
        }
        inner.preview_cache.push((key, ((self.now)(), spoken.audio.clone(), spoken.format)));
        while inner.preview_cache.len() > MAX_PREVIEW_CACHE {
            inner.preview_cache.remove(0);
        }
        Ok(Preview::Audio { audio: spoken.audio, format: spoken.format })
    }

    /// Checks the tools a caller describes: `[{ name, description, parameters }]`.
    pub fn tools(&self, tools: Option<&Value>) -> Result<Vec<Value>> {
        let Some(tools) = tools.filter(|tools| !tools.is_null()) else { return Ok(Vec::new()) };
        let Some(list) = tools.as_array().filter(|list| list.len() <= MAX_TOOLS) else { return Err(Error::new(format!("Use up to {MAX_TOOLS} tools."))) };
        let mut names: Vec<&str> = Vec::new();
        let mut out = Vec::new();
        for tool in list {
            let name = tool.text("name").filter(|name| !names.contains(name) && is_tool_name(name));
            let (true, Some(name)) = (is_plain(tool), name) else { return Err(Error::new("A tool needs its own name of up to 64 letters, digits, - or _.")) };
            names.push(name);
            let description = tool.get("description").filter(|description| !description.is_null());
            if description.is_some_and(|description| description.as_str().is_none_or(|text| js::len(text) > 2000)) {
                return Err(Error::new("A tool's description is up to 2,000 characters."));
            }
            let parameters = tool.get("parameters").filter(|parameters| !parameters.is_null());
            if parameters.is_some_and(|parameters| !is_plain(parameters) || js::len(&js::stringify(parameters)) > 50_000) {
                return Err(Error::new("A tool's parameters need to be a JSON schema object."));
            }
            out.push(json!({
                "name": name,
                "description": description.cloned().unwrap_or_else(|| json!("")),
                "parameters": parameters.cloned().unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            }));
        }
        Ok(out)
    }

    async fn live_codex(&self, sdp: Option<String>, voice: Option<String>, instructions: String, tools: Vec<Value>, about: &About) -> Result<Value> {
        let Some(codex) = self.adapter.codex() else { return Err(Error::new("Codex isn't available in this app.")) };
        // Asked now, not taken from the last ask: a sign-in since then counts.
        let signed_in = self.refresh_codex().await;
        if signed_in != self.inner.lock().codex_shown {
            (self.on_change)();
        }
        if !signed_in {
            return Err(Error::new("Sign in to Codex on your computer first."));
        }
        let Some(sdp) = sdp.filter(|sdp| !sdp.is_empty()) else { return Err(Error::new("Live voice with Codex needs a connection offer.")) };
        let short = |value: &Option<String>| value.clone().filter(|value| js::len(value) <= 200);
        let request = CodexLive {
            sdp,
            voice,
            instructions,
            tools,
            chat_id: short(&about.chat_id),
            bot_id: short(&about.bot_id),
            bot_name: short(&about.bot_name),
            author: about.author.clone(),
            delivery: about.delivery.clone(),
            drives: about.drives,
        };
        let answer = match codex.live(request).await {
            Ok(answer) => answer,
            Err(error) if !error.is_system() => return Err(error),
            Err(_) => {
                (self.log)("voice: Codex live failed");
                return Err(Error::new("Codex couldn't start a live voice session."));
            }
        };
        if answer.sdp.is_empty() || answer.id.is_empty() {
            return Err(Error::new("Codex sent back something unexpected."));
        }
        Ok(json!({"id": answer.id, "kind": "webrtc", "sdp": answer.sdp}))
    }

    /// The OpenAI realtime session. Over WebRTC the audio formats are negotiated, so they are left out.
    /// What the person says is transcribed too, so the caller can show both sides of the talk, in the language chosen for speech to text when there is one.
    fn openai_session(&self, model: &str, voice: Option<&str>, instructions: &str, tools: &[Value], transcribe: &str, socket: bool) -> Value {
        // The chosen language is a hint, so a silent turn can't be heard as another language.
        let language = self.data().stt.text("language").filter(|language| !language.is_empty()).map(str::to_owned);
        let mut transcription = json!({"model": transcribe});
        if let Some(language) = language {
            transcription.put("language", language.split('-').next().unwrap_or("").to_lowercase());
        }
        let mut session = json!({"type": "realtime", "model": model});
        if !instructions.is_empty() {
            session.put("instructions", instructions);
        }
        let mut input = json!({"turn_detection": {"type": "semantic_vad"}, "transcription": transcription});
        let mut output = match voice.filter(|voice| !voice.is_empty()) {
            Some(voice) => json!({"voice": voice}),
            None => json!({}),
        };
        if socket {
            input.put("format", json!({"type": "audio/pcm", "rate": 24000}));
            output.put("format", json!({"type": "audio/pcm", "rate": 24000}));
        }
        session.put("output_modalities", json!(["audio"]));
        session.put("audio", json!({"input": input, "output": output}));
        if !tools.is_empty() {
            session.put(
                "tools",
                tools
                    .iter()
                    .map(
                        |tool| json!({"type": "function", "name": tool.at("name"), "description": tool.at("description"), "parameters": tool.at("parameters")}),
                    )
                    .collect::<Vec<_>>(),
            );
            session.put("tool_choice", "auto");
        }
        session
    }

    async fn live_openai(&self, sdp: Option<String>, model: String, voice: Option<String>, instructions: String, tools: Vec<Value>) -> Result<Value> {
        let key = self.key_of("openai")?;
        let auth = vec![("Authorization".to_owned(), format!("Bearer {}", key.expose()))];
        self.realtime(
            "openai",
            &Realtime {
                secret: key.expose(),
                base: self.openai_base(),
                auth,
                sdp,
                model,
                voice,
                instructions,
                tools,
                transcribe: OPENAI_STT_DEFAULT.to_owned(),
            },
        )
        .await
    }

    /// Live voice on Azure: the resource's own realtime route (`{endpoint}/openai/v1`), the same protocol with
    /// the key in `api-key`. The model is the deployment name on that resource.
    async fn live_azure(&self, sdp: Option<String>, model: String, voice: Option<String>, instructions: String, tools: Vec<Value>) -> Result<Value> {
        let key = self.key_of("azure")?;
        if !is_slug(&model) {
            return Err(Error::new("That model isn't valid."));
        }
        let auth = vec![("api-key".to_owned(), key.expose().to_owned())];
        let set = Realtime {
            secret: key.expose(),
            base: self.azure_live()?,
            auth,
            sdp,
            model: model.clone(),
            voice,
            instructions,
            tools,
            transcribe: AZURE_TRANSCRIBE.to_owned(),
        };
        let error = match self.realtime("azure", &set).await {
            Ok(session) => return Ok(session),
            Err(error) => error,
        };
        // A 400 can mean either a missing deployment or a model that doesn't support realtime.
        let said = error.message().to_owned();
        let lower = said.to_ascii_lowercase();
        let secrets = self.secrets(&[]);
        let secrets: Vec<&str> = secrets.iter().map(String::as_str).collect();
        let named = scrub_known(&model, &secrets);
        if error.code() == Some("OperationNotSupported") {
            return Err(Error::new(format!("Azure can't use deployment “{named}”. Check that it exists on this resource and supports realtime voice.")));
        }
        if error.code() == Some("DeploymentNotFound") || lower.contains("deploymentnotfound") || lower.contains("deployment for this resource does not exist") {
            return Err(Error::new(format!("Azure couldn't find the deployment “{named}” on this resource. Check its name in Microsoft Foundry.")));
        }
        if lower.contains("returned 404: api not found") {
            return Err(Error::new("Azure couldn't find the realtime API at this endpoint. Check that your resource and region support realtime voice."));
        }
        Err(error)
    }

    /// One session of the OpenAI realtime protocol, at `base` (OpenAI's, or an Azure resource's), by WebRTC when an offer comes with it, else by socket.
    async fn realtime(&self, provider: &str, set: &Realtime<'_>) -> Result<Value> {
        let name = label(provider).unwrap_or("");
        let secrets = [set.secret];
        let voice = set.voice.as_deref();
        if let Some(sdp) = &set.sdp {
            // The computer posts the caller's offer with the real key and hands back only the answer.
            let mut form = Form::default();
            form.text("sdp", sdp);
            form.text("session", &js::stringify(&self.openai_session(&set.model, voice, &set.instructions, &set.tools, &set.transcribe, false)));
            let request = Request { method: "POST", url: format!("{}/realtime/calls", set.base), headers: set.auth.clone(), body: Body::Form(form) };
            let response = self.send(provider, request, Sending { secrets: &secrets, ..Sending::default() }).await?;
            if !response.complete {
                return Err(Error::new(format!("{name} stopped before it finished.")));
            }
            let answer = response.text();
            if !answer.starts_with("v=0") {
                return Err(Error::new(format!("{name} sent back something unexpected.")));
            }
            // The call's id is the last part of the Location header, when the answer carries one.
            let call = response
                .headers
                .get("location")
                .and_then(|location| location.split('?').next().unwrap_or("").split('/').rfind(|part| !part.is_empty()))
                .filter(|call| is_call_id(call));
            return Ok(json!({"id": call.map_or_else(new_id, str::to_owned), "kind": "webrtc", "sdp": answer}));
        }
        let event = json!({"type": "session.update", "session": self.openai_session(&set.model, voice, &set.instructions, &set.tools, &set.transcribe, true)});
        let body = json!({"expires_after": {"anchor": "created_at", "seconds": 600}, "session": event.at("session")});
        let mut headers = set.auth.clone();
        headers.push(("Content-Type".to_owned(), "application/json".to_owned()));
        let request = Request { method: "POST", url: format!("{}/realtime/client_secrets", set.base), headers, body: Body::Text(js::stringify(&body)) };
        let minted = self.json(provider, request, Sending { list: true, secrets: &secrets, ..Sending::default() }).await?;
        let (Some(value), Some(expires)) =
            (minted.text("value").filter(|value| !value.is_empty()), minted.at("expires_at").as_f64().filter(|at| at.is_finite()))
        else {
            return Err(Error::new(format!("{name} sent back something unexpected.")));
        };
        let mut url = url::Url::parse(&set.base).map_err(|_| Error::new(format!("{name} sent back something unexpected.")))?;
        // A switch between the two web schemes can't fail.
        let _ = url.set_scheme(if url.scheme() == "http" { "ws" } else { "wss" });
        url.set_path(&format!("{}/realtime", url.path().trim_end_matches('/')));
        url.set_query(Some(&format!("model={}", js::encode_component(&set.model))));
        let mut session =
            json!({"id": new_id(), "kind": "openai-ws", "url": url.to_string(), "token": value, "expiresAt": json::number(expires * 1000.0), "session": event});
        session.put("calls", calls_of(&set.base));
        Ok(session)
    }

    /// Gemini and ElevenLabs take a schema subset: `$schema` and `additionalProperties` are dropped, and an empty one left out.
    pub fn trim_schema(schema: &Value) -> Option<Value> {
        fn drop_keys(value: &Value) -> Value {
            match value {
                Value::Array(items) => Value::Array(items.iter().map(drop_keys).collect()),
                Value::Object(fields) => Value::Object(
                    fields
                        .iter()
                        .filter(|(key, _)| *key != "$schema" && *key != "additionalProperties")
                        .map(|(key, value)| (key.clone(), drop_keys(value)))
                        .collect(),
                ),
                other => other.clone(),
            }
        }
        let out = drop_keys(schema);
        out.object("properties").is_some_and(|properties| !properties.is_empty()).then_some(out)
    }

    /// A Gemini Live session: its address with a one-use token, and what to set it up with.
    pub async fn live_gemini(&self, model: String, voice: String, instructions: String, tools: Vec<Value>) -> Result<Value> {
        let key = self.key_of("gemini")?;
        // Gemini tells the language by ear, and a faint or cut-off sound can pass for another language to it
        // ("¿Qué?"), which it then answers in. Its native audio models take a language from the instructions.
        let language = self.data().stt.text("language").unwrap_or("").to_owned();
        let told = [instructions.as_str(), speaking_in(&language).as_str()].iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("\n\n");
        // A new session has to start within 2 minutes; the token's own life is the default 30 minutes and one use.
        let now = (self.now)();
        let opens = bk_base::time::iso(now + 2 * 60_000);
        let ends = bk_base::time::iso(now + 30 * 60_000);
        let body = json!({"uses": 1, "expireTime": ends, "newSessionExpireTime": opens});
        let request = Request {
            method: "POST",
            url: format!("{GEMINI}/v1beta/auth_tokens"),
            headers: vec![("x-goog-api-key".to_owned(), key.expose().to_owned()), ("Content-Type".to_owned(), "application/json".to_owned())],
            body: Body::Text(js::stringify(&body)),
        };
        let minted = self.json("gemini", request, Sending { list: true, secrets: &[key.expose()], ..Sending::default() }).await?;
        let Some(token) = minted.text("name").filter(|token| !token.is_empty()) else { return Err(Error::new("Gemini sent back something unexpected.")) };
        let mut setup = json!({
            "model": if model.starts_with("models/") { model.clone() } else { format!("models/{model}") },
            "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}},
        });
        if !told.is_empty() {
            setup.put("systemInstruction", json!({"parts": [{"text": told}]}));
        }
        if !tools.is_empty() {
            let declarations: Vec<Value> = tools
                .iter()
                .map(|tool| {
                    let mut out = json!({"name": tool.at("name")});
                    if tool.text("description").is_some_and(|description| !description.is_empty()) {
                        out.put("description", tool.at("description").clone());
                    }
                    if let Some(parameters) = Self::trim_schema(tool.at("parameters")) {
                        out.put("parameters", parameters);
                    }
                    out
                })
                .collect();
            setup.put("tools", json!([{"functionDeclarations": declarations}]));
        }
        setup.put("inputAudioTranscription", json!({}));
        setup.put("outputAudioTranscription", json!({}));
        Ok(json!({
            "id": new_id(),
            "kind": "gemini-ws",
            "url": format!("{GEMINI_WS}?access_token={}", js::encode_component(token)),
            "expiresAt": json!(now + 2 * 60_000),
            "setup": {"setup": setup},
            "input": {"sampleRate": 16000},
            "output": {"sampleRate": 24000},
        }))
    }

    /// The id of a client tool on ElevenLabs, made once for each tool as it is described.
    async fn eleven_tool(&self, tool: &Value, key: &str) -> Result<String> {
        let described = js::stringify(&json!([tool.at("name"), tool.at("description"), tool.at("parameters")]));
        let hash = Sha256::digest(described.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect::<String>();
        if let Some(known) = self.data().tools.get(&hash).and_then(Value::as_str) {
            return Ok(known.to_owned());
        }
        let name = tool.text("name").unwrap_or("");
        let description = tool.text("description").filter(|description| !description.is_empty()).unwrap_or(name);
        let mut config = json!({"type": "client", "name": name, "description": description, "expects_response": true});
        if let Some(schema) = Self::trim_schema(tool.at("parameters")) {
            config.put("parameters", schema);
        }
        let request = Request {
            method: "POST",
            url: format!("{ELEVEN}/v1/convai/tools"),
            headers: vec![("xi-api-key".to_owned(), key.to_owned()), ("Content-Type".to_owned(), "application/json".to_owned())],
            body: Body::Text(js::stringify(&json!({"tool_config": config}))),
        };
        let made = self.json("elevenlabs", request, Sending { list: true, secrets: &[key], ..Sending::default() }).await?;
        let Some(id) = made.text("id").filter(|id| is_word_id(id)) else { return Err(Error::new("ElevenLabs sent back something unexpected.")) };
        let mut next = self.data();
        next.tools.insert(hash, json!(id));
        self.commit(next, false)?;
        Ok(id.to_owned())
    }

    async fn live_eleven(&self, voice: Option<String>, instructions: String, tools: Vec<Value>, first_message: Option<String>) -> Result<Value> {
        let key = self.key_of("elevenlabs")?;
        let key = key.expose();
        let mut tool_ids: Vec<String> = Vec::new();
        for tool in &tools {
            tool_ids.push(self.eleven_tool(tool, key).await?);
        }
        let post = |url: String, body: &Value| Request {
            method: "POST",
            url,
            headers: vec![("xi-api-key".to_owned(), key.to_owned()), ("Content-Type".to_owned(), "application/json".to_owned())],
            body: Body::Text(js::stringify(body)),
        };
        let mut agent = self.data().providers.at("elevenlabs").text("agentId").filter(|agent| !agent.is_empty()).map(str::to_owned);
        if agent.is_none() {
            let body = json!({
                "name": "Botkins",
                "conversation_config": {
                    "agent": {"first_message": "", "language": "en", "prompt": {"prompt": "You are a helpful voice assistant.", "tool_ids": tool_ids}},
                    "conversation": {"client_events": ["conversation_initiation_metadata", "audio", "interruption", "ping", "user_transcript", "tentative_user_transcript", "agent_chat_response_part", "agent_response", "agent_response_correction", "client_tool_call"]},
                },
                "platform_settings": {"overrides": {"conversation_config_override": {"agent": {"first_message": true, "language": true, "prompt": {"prompt": true, "tool_ids": true}}, "tts": {"voice_id": true}}}},
            });
            let made = self
                .json("elevenlabs", post(format!("{ELEVEN}/v1/convai/agents/create"), &body), Sending { list: true, secrets: &[key], ..Sending::default() })
                .await;
            let made = made.map_err(|error| Error::new(format!("{} You can also paste an agent id in Settings › Voice.", error.message())))?;
            let Some(made) = made.text("agent_id").filter(|id| is_word_id(id)) else {
                return Err(Error::new("ElevenLabs sent back something unexpected. You can also paste an agent id in Settings › Voice."));
            };
            let mut next = self.data();
            next.providers.as_object_mut().map(|providers| providers.insert("elevenlabs".to_owned(), json!({"agentId": made})));
            self.commit(next, true)?;
            agent = Some(made.to_owned());
        }
        let agent = agent.unwrap_or_default();
        let get = Request {
            method: "GET",
            url: format!("{ELEVEN}/v1/convai/conversation/get-signed-url?agent_id={}", js::encode_component(&agent)),
            headers: vec![("xi-api-key".to_owned(), key.to_owned())],
            body: Body::Empty,
        };
        let signed = self.json("elevenlabs", get, Sending { list: true, secrets: &[key], ..Sending::default() }).await?;
        let Some(url) = signed.text("signed_url").filter(|url| url.starts_with("wss://")) else {
            return Err(Error::new("ElevenLabs sent back something unexpected."));
        };
        let mut prompt = Map::new();
        if !instructions.is_empty() {
            prompt.insert("prompt".to_owned(), json!(instructions));
        }
        if !tool_ids.is_empty() {
            prompt.insert("tool_ids".to_owned(), json!(tool_ids));
        }
        let mut agent_override = Map::new();
        if !prompt.is_empty() {
            agent_override.insert("prompt".to_owned(), Value::Object(prompt));
        }
        if let Some(first) = first_message {
            agent_override.insert("first_message".to_owned(), json!(first));
        }
        let mut over = Map::new();
        if !agent_override.is_empty() {
            over.insert("agent".to_owned(), Value::Object(agent_override));
        }
        if let Some(voice) = voice.filter(|voice| !voice.is_empty()) {
            over.insert("tts".to_owned(), json!({"voice_id": voice}));
        }
        let mut init = json!({"type": "conversation_initiation_client_data"});
        if !over.is_empty() {
            init.put("conversation_config_override", Value::Object(over));
        }
        // The agent's audio is 16 kHz both ways unless it was set up otherwise (its first server message says).
        Ok(json!({"id": new_id(), "kind": "elevenlabs-ws", "url": url, "init": init, "input": {"sampleRate": 16000}, "output": {"sampleRate": 16000}}))
    }
}

/// What one OpenAI-protocol session is set up with.
struct Realtime<'a> {
    secret: &'a str,
    base: String,
    auth: Vec<(String, String)>,
    sdp: Option<String>,
    model: String,
    voice: Option<String>,
    instructions: String,
    tools: Vec<Value>,
    transcribe: String,
}

/// A session's OpenAI-protocol socket form, when the client exchanges its offer with the provider itself
/// ("live-endpoint-v1"): the short-lived secret minted above (`client_secrets`, ten minutes, this session's
/// settings) also opens a call at `{base}/realtime/calls`, so the client's microphone goes to the provider's own
/// address, which the client checks, and never through or because of this computer. The key stays here.
fn calls_of(base: &str) -> String {
    match url::Url::parse(base) {
        Ok(mut url) => {
            url.set_path(&format!("{}/realtime/calls", url.path().trim_end_matches('/')));
            url.set_query(None);
            url.to_string()
        }
        Err(_) => String::new(),
    }
}

/// `/^[A-Za-z0-9_-]{1,64}$/`.
fn is_tool_name(name: &str) -> bool {
    (1..=64).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// `/^[\w.-]{1,100}$/`.
fn is_call_id(id: &str) -> bool {
    (1..=100).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}
