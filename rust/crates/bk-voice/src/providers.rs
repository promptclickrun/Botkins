//! What voice asks of each speech provider: one request with a time limit, where each provider is,
//! speech to text, text to speech and the lists of models and voices.
//!
//! Follows link/voice.mjs (`send`, `json`, `bytes`, the endpoints, `transcribe`, `speak`, `options`
//! and `lists`). A failure becomes one plain sentence: the provider, the HTTP status and its own
//! short message. Keys, tokens, the request and the audio never appear in it.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use sha2::{Digest, Sha256};

use crate::{
    net::{Body, Form, Request, Response},
    rules::*,
    speak::MAX_SPEAK,
    voice::Voice,
    wav::{is_stt_wav, normalize_wav, sniff, wav_from_pcm, wav_has_speech},
};

const FORMATS: [(&str, &str); 4] = [("wav", "audio/wav"), ("m4a", "audio/mp4"), ("mp3", "audio/mpeg"), ("webm", "audio/webm")];

/// What one request may ask of `send`.
#[derive(Default)]
pub(crate) struct Sending<'a> {
    /// The short time limit of a list.
    pub list: bool,
    /// What the answer must be rid of besides the saved keys.
    pub secrets: &'a [&'a str],
    /// What a 429 says in a provider's own words.
    pub limited: Option<&'a str>,
}

/// What an answer to a recording is, and what it was asked with.
#[derive(Default)]
pub struct Recording {
    pub audio: Vec<u8>,
    pub format: String,
    /// Absent or a language tag; anything else is refused.
    pub language: Option<Value>,
    /// "This computer" with a local model ready writes with that model.
    pub fallback_local: bool,
    /// The destination the recording was bound to when it started.
    pub expect: Option<Value>,
}

/// What reading a text aloud is asked with; every part is checked as JavaScript's `speak` checks it.
#[derive(Default)]
pub struct Reading {
    pub text: Value,
    pub voice: Option<Value>,
    pub speed: Option<Value>,
    /// A bot's own reading voice (`clean_bot_voice(bot.voice).tts`).
    pub over: Option<Value>,
    /// Plain samples (a WAV file) where a provider would send MP3.
    pub samples: bool,
}

/// What reading aloud makes.
#[derive(Clone, Debug, PartialEq)]
pub struct Spoken {
    pub audio: Vec<u8>,
    pub format: &'static str,
}

/// Where speech to text sends a recording: the provider and a fingerprint of the address.
#[derive(Clone, Debug, PartialEq)]
pub struct Destination {
    pub provider: Option<String>,
    pub target: String,
}

impl Destination {
    pub fn to_value(&self) -> Value {
        json!({"provider": self.provider, "target": self.target})
    }
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

fn header(name: &str, value: &str) -> (String, String) {
    (name.to_owned(), value.to_owned())
}

/// The default answer of a list that has nothing in it.
fn none() -> Value {
    json!({"models": [], "voices": []})
}

fn jstr(value: &Value) -> String {
    js::string(value)
}

/// `a || b` for a value that may be text: the first that is truthy.
fn first_truthy<'a>(values: &[&'a Value]) -> Option<&'a Value> {
    values.iter().copied().find(|value| json::truthy(value))
}

impl Voice {
    // ── Talking to a provider ───────────────────────────────────────────────────────────────────

    /// One request with a time limit.
    pub(crate) async fn send(&self, provider: &str, request: Request, how: Sending<'_>) -> Result<Response> {
        let name = label(provider).unwrap_or("");
        let wait = if how.list { self.list_wait } else { self.request_wait };
        let answer = tokio::select! {
            () = self.closed.cancelled() => return Err(Error::new("Voice was stopped.")),
            answer = tokio::time::timeout(wait, self.http.send(request)) => answer,
        };
        let response = match answer {
            Err(_) => return Err(Error::new(format!("{name} took too long to answer."))),
            Ok(Err(_)) => return Err(Error::new(format!("Couldn't reach {name}."))),
            Ok(Ok(response)) => response,
        };
        if response.ok() {
            return Ok(response);
        }
        // A provider that is holding requests back (a preview's quota) says so in a sentence of its own.
        if response.status == 429
            && let Some(limited) = how.limited
        {
            return Err(Error::new(limited));
        }
        let body = if response.complete { response.text() } else { String::new() };
        // Secrets are taken out of the whole message first, then it is cut short, so a cut can't leave half of one.
        let (message, code) = provider_says(&body);
        let secrets = self.secrets(how.secrets);
        let secrets: Vec<&str> = secrets.iter().map(String::as_str).collect();
        let scrubbed = scrub(&message, &secrets);
        let said = js::trim(js::head(&scrubbed, 200));
        let text = sentence(&format!("{name} returned {}{}", response.status, if said.is_empty() { String::new() } else { format!(": {said}") }));
        if provider == "azure" {
            // Some resources return the realtime model refusal without a specific code.
            let code = code.as_ref().and_then(Value::as_str);
            if code == Some("DeploymentNotFound") {
                return Err(Error::coded("DeploymentNotFound", text));
            }
            if response.status == 400 && (code == Some("OperationNotSupported") || realtime_refusal(&message)) {
                return Err(Error::coded("OperationNotSupported", text));
            }
        }
        Err(Error::new(text))
    }

    pub(crate) async fn json(&self, provider: &str, request: Request, how: Sending<'_>) -> Result<Value> {
        let response = self.send(provider, request, how).await?;
        let unexpected = || Error::new(format!("{} sent back something unexpected.", label(provider).unwrap_or("")));
        if !response.complete {
            return Err(unexpected());
        }
        serde_json::from_slice(&response.body).map_err(|_| unexpected())
    }

    pub(crate) async fn bytes(&self, provider: &str, request: Request, how: Sending<'_>) -> Result<Vec<u8>> {
        let name = label(provider).unwrap_or("");
        let response = self.send(provider, request, how).await?;
        if !response.complete {
            return Err(Error::new(format!("{name} stopped before it finished.")));
        }
        if response.body.is_empty() {
            return Err(Error::new(format!("{name} sent back no audio.")));
        }
        if response.body.len() > MAX_ANSWER {
            return Err(Error::new(format!("{name} sent back too much.")));
        }
        Ok(response.body)
    }

    // ── Where each provider is ──────────────────────────────────────────────────────────────────

    fn provider_section(&self, provider: &str) -> Value {
        self.data().providers.at(provider).clone()
    }

    pub(crate) fn openai_base(&self) -> String {
        self.provider_section("openai").text("baseUrl").unwrap_or(OPENAI_BASE).to_owned()
    }

    pub(crate) fn custom_base(&self) -> Result<String> {
        match self.provider_section("custom").text("baseUrl") {
            Some(base) if !base.is_empty() => Ok(base.to_owned()),
            _ => Err(Error::new("Add the address of your speech server in Settings › Voice first.")),
        }
    }

    /// The place of Azure OpenAI audio: `model` names the deployment in place of the saved one.
    pub(crate) fn azure_openai(&self, speech_to_text: bool, model: Option<&str>) -> Result<AzureAudio> {
        let azure = self.provider_section("azure");
        let model = model.filter(|model| !model.is_empty());
        if model.is_some_and(|model| !is_slug(model)) {
            return Err(Error::new("That model isn't valid."));
        }
        let saved = azure.text(if speech_to_text { "sttDeployment" } else { "ttsDeployment" });
        let deployment = model.or(saved).filter(|deployment| !deployment.is_empty());
        let endpoint = azure.text("endpoint").filter(|endpoint| !endpoint.is_empty());
        let (Some(endpoint), Some(deployment)) = (endpoint, deployment) else {
            return Err(Error::new(format!(
                "Add your Azure endpoint and {} deployment in Settings › Voice first.",
                if speech_to_text { "speech to text" } else { "text to speech" }
            )));
        };
        Ok(AzureAudio {
            base: format!(
                "{endpoint}/openai/deployments/{}/audio/{}",
                js::encode_component(deployment),
                if speech_to_text { "transcriptions" } else { "speech" }
            ),
            deployment: deployment.to_owned(),
            version: azure.text("apiVersion").unwrap_or(AZURE_API_VERSION).to_owned(),
        })
    }

    /// The place of Azure Speech: a custom subdomain and a regional host take different paths.
    pub(crate) fn azure_speech(&self) -> Result<AzureSpeech> {
        let azure = self.provider_section("azure");
        let endpoint = azure.text("endpoint").filter(|endpoint| !endpoint.is_empty());
        let region = azure.text("region").filter(|region| !region.is_empty());
        if endpoint.is_none() && region.is_none() {
            return Err(Error::new("Add your Azure Speech region or endpoint in Settings › Voice first."));
        }
        Ok(match (endpoint, region) {
            (Some(endpoint), _) => AzureSpeech {
                stt: format!("{endpoint}/speechtotext/transcriptions:transcribe"),
                tts: format!("{endpoint}/tts/cognitiveservices/v1"),
                voices: format!("{endpoint}/tts/cognitiveservices/voices/list"),
            },
            (None, region) => {
                let region = region.unwrap_or("");
                AzureSpeech {
                    stt: format!("https://{region}.api.cognitive.microsoft.com/speechtotext/transcriptions:transcribe"),
                    tts: format!("https://{region}.tts.speech.microsoft.com/cognitiveservices/v1"),
                    voices: format!("https://{region}.tts.speech.microsoft.com/cognitiveservices/voices/list"),
                }
            }
        })
    }

    /// Where live voice goes on Azure: the resource's OpenAI-compatible address. A Speech setup with only a region has none.
    pub(crate) fn azure_live(&self) -> Result<String> {
        match self.provider_section("azure").text("endpoint").filter(|endpoint| !endpoint.is_empty()) {
            Some(endpoint) => Ok(format!("{endpoint}/openai/v1")),
            None => Err(Error::new("Add your Azure resource endpoint in Settings › Voice to use live voice.")),
        }
    }

    pub(crate) fn local(&self) -> Result<Arc<dyn crate::voice::LocalHelper>> {
        self.adapter.local().ok_or_else(|| Error::new("Local speech isn't available in this app."))
    }

    /// A speech to text model is installed on this computer and local speech can run.
    pub fn local_stt_ready(&self) -> bool {
        self.adapter.local().is_some() && self.local_models().iter().any(|model| model.text("kind") == Some("stt") && model.yes("installed"))
    }

    /// The models local speech lists: the ones with an id, a name and a kind.
    pub fn local_models(&self) -> Vec<Value> {
        let Some(local) = self.adapter.local() else { return Vec::new() };
        local
            .models()
            .into_iter()
            .filter(|model| model.text("id").is_some() && model.text("name").is_some() && matches!(model.text("kind"), Some("stt" | "tts")))
            .collect()
    }

    /// The model to use for a local run: the chosen one, else the first installed one.
    fn local_model(&self, kind: &str, chosen: Option<&str>) -> Result<String> {
        if let Some(chosen) = chosen.filter(|chosen| !chosen.is_empty()) {
            return Ok(chosen.to_owned());
        }
        match self.local_models().iter().find(|model| model.text("kind") == Some(kind) && model.yes("installed")) {
            Some(model) => Ok(model.text("id").unwrap_or("").to_owned()),
            None => Err(Error::new(format!("Install a {} model in the app first.", if kind == "stt" { "speech to text" } else { "text to speech" }))),
        }
    }

    // ── Speech to text ──────────────────────────────────────────────────────────────────────────

    /// Where speech to text sends a recording now: the provider and the address it goes to ("local" for a model on this
    /// computer, "device" for the system's own dictation). A recording is bound to this when it starts ("stt-destination-v1"),
    /// and `transcribe` sends it only while this is still the same. No key or secret is in it.
    pub fn stt_destination(&self, fallback_local: bool) -> Destination {
        let stt = self.data().stt;
        let chosen = stt.text("provider").map(str::to_owned);
        let provider = if chosen.as_deref() == Some("device") && fallback_local && self.local_stt_ready() { Some("local".to_owned()) } else { chosen };
        let endpoint = provider.as_deref().and_then(|provider| self.stt_endpoint(provider, stt.text("model")).ok()).unwrap_or_default();
        // The whole address a recording is posted to (scheme, host, port and route), as a fingerprint keyed with a secret
        // of this voice store: equal only for the same route, and it shows nothing of the address to whoever holds it.
        let target = match provider.as_deref() {
            Some(name @ ("local" | "device")) => name.to_owned(),
            _ if !endpoint.is_empty() => {
                use base64::Engine as _;
                let mut hash = Sha256::new();
                hash.update(self.stt_salt().as_bytes());
                hash.update(b"\0");
                hash.update(endpoint.as_bytes());
                format!("sha256:{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash.finalize()))
            }
            _ => String::new(),
        };
        Destination { provider, target }
    }

    /// A random value kept with this voice store, for the fingerprint. Made once, never sent.
    fn stt_salt(&self) -> String {
        use base64::Engine as _;
        let mut inner = self.inner.lock();
        inner.salt.get_or_insert_with(|| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<32>())).clone()
    }

    /// The exact address speech to text posts a recording to for `provider` now (without the query, which holds only the API
    /// version), or "local" / "device". `transcribe` posts to what this returns, and `stt_destination` binds it.
    pub(crate) fn stt_endpoint(&self, provider: &str, model: Option<&str>) -> Result<String> {
        match provider {
            "local" | "device" => Ok(provider.to_owned()),
            "openai" => Ok(self.openai_base() + "/audio/transcriptions"),
            "custom" => Ok(self.custom_base()? + "/audio/transcriptions"),
            "elevenlabs" => Ok(format!("{ELEVEN}/v1/speech-to-text")),
            "azure" => {
                if self.provider_section("azure").text("kind") == Some("openai") {
                    Ok(self.azure_openai(true, model)?.base)
                } else {
                    Ok(self.azure_speech()?.stt)
                }
            }
            _ => Err(Error::new("That provider doesn't do speech to text.")),
        }
    }

    /// Writes a recording out as text. A WAV with no speech in it is "" without asking the provider.
    pub async fn transcribe(&self, recording: Recording) -> Result<String> {
        self.adapter.permit()?;
        let Recording { audio, format, language, fallback_local, expect } = recording;
        // A recording bound to a destination goes only there: what is chosen now is compared with it before any adapter is picked.
        if let Some(expect) = &expect {
            let now = self.stt_destination(fallback_local);
            let same = expect.is_object() && *expect.at("provider") == json!(now.provider) && *expect.at("target") == json!(now.target);
            if !same {
                return Err(Error::new(STT_MOVED));
            }
        }
        let stt = self.data().stt;
        let chosen = stt.text("provider").unwrap_or("");
        // The computer's own dictation can't take a recording; desktop callers on platforms without built-in
        // dictation opt into `fallback_local` so an installed local speech model writes it out instead.
        let via_local = chosen == "device" && fallback_local && self.local_stt_ready();
        if chosen == "device" && !via_local {
            return Err(Error::new(DEVICE));
        }
        let provider = if via_local { "local" } else { chosen };
        let model = if via_local { None } else { stt.text("model") };
        if audio.is_empty() {
            return Err(Error::new("There is no audio to transcribe."));
        }
        if audio.len() > MAX_AUDIO {
            return Err(Error::new("That recording is over 25 MB."));
        }
        let Some(mime) = FORMATS.iter().find(|(name, _)| *name == format).map(|(_, mime)| *mime) else {
            return Err(Error::new("Use a wav, m4a, mp3 or webm recording."));
        };
        let language = match language.as_ref().filter(|language| !language.is_null()) {
            None => None,
            Some(language) => match language.as_str().filter(|language| is_language(language)) {
                Some(language) => Some(language),
                None => return Err(Error::new("That language isn't valid.")),
            },
        };
        let lang = language.filter(|language| !language.is_empty()).or_else(|| stt.text("language").filter(|language| !language.is_empty()));
        if format == "wav" && !wav_has_speech(&audio) {
            return Ok(String::new());
        }
        let file_name = format!("audio.{format}");
        let named = |provider: &str| label(provider).unwrap_or("");
        let result: Value = match provider {
            "local" => {
                if format != "wav" {
                    return Err(Error::new("Local speech needs a wav recording."));
                }
                let local = self.local()?;
                // Local recognizers take 16 kHz mono 16-bit PCM only: any other WAV is converted here first.
                // One that can't be read is passed on as it is, and the model says whether it can use it.
                let wav = if is_stt_wav(&audio) { audio } else { normalize_wav(&audio).unwrap_or(audio) };
                let model = self.local_model("stt", model)?;
                match local.transcribe(wav, model, lang.map(str::to_owned)).await {
                    Ok(text) => json!({"text": text}),
                    Err(error) if !error.is_system() => return Err(error),
                    Err(_) => {
                        (self.log)("voice: the local speech model failed");
                        return Err(Error::new("The local speech model couldn't read that."));
                    }
                }
            }
            "openai" | "custom" => {
                let key = if provider == "openai" { Some(self.key_of("openai")?) } else { self.data().key("custom").cloned() };
                let endpoint = self.stt_endpoint(provider, model)?;
                let chosen = model.unwrap_or(if provider == "openai" { OPENAI_STT_DEFAULT } else { CUSTOM_STT });
                let mut form = Form::default();
                form.file("file", &file_name, mime, &audio);
                form.text("model", chosen);
                // gpt-transcribe takes a list of languages in place of one (the page says not to send both).
                if let Some(lang) = lang {
                    if provider == "openai" {
                        form.text(if chosen.starts_with("gpt-transcribe") { "languages[]" } else { "language" }, &iso(lang));
                    } else {
                        form.text("language", lang);
                    }
                }
                let headers = key.iter().map(|key| header("Authorization", &format!("Bearer {}", key.expose()))).collect();
                let secrets: Vec<&str> = key.iter().map(|key| key.expose()).collect();
                self.json(
                    provider,
                    Request { method: "POST", url: endpoint, headers, body: Body::Form(form) },
                    Sending { secrets: &secrets, ..Sending::default() },
                )
                .await?
            }
            "azure" => {
                let key = self.key_of("azure")?;
                let secrets = [key.expose()];
                let how = Sending { secrets: &secrets, ..Sending::default() };
                if self.provider_section("azure").text("kind") == Some("openai") {
                    let place = self.azure_openai(true, model)?;
                    let mut form = Form::default();
                    form.file("file", &file_name, mime, &audio);
                    form.text("model", &place.deployment);
                    if let Some(lang) = lang {
                        form.text("language", &iso(lang));
                    }
                    let url = format!("{}?api-version={}", place.base, js::encode_component(&place.version));
                    self.json("azure", Request { method: "POST", url, headers: vec![header("api-key", key.expose())], body: Body::Form(form) }, how).await?
                } else {
                    let url = self.stt_endpoint("azure", model)?;
                    if model.is_some_and(|model| !model.is_empty() && !is_slug(model)) {
                        return Err(Error::new("That model isn't valid."));
                    }
                    let mut form = Form::default();
                    form.file("audio", &file_name, mime, &audio);
                    // A model (MAI-Transcribe-2) is asked for in enhanced mode; with none the standard transcription runs as before.
                    // A locale is a hint, and with none the service tells the language itself.
                    let definition = match model.filter(|model| !model.is_empty()) {
                        Some(model) => match lang {
                            Some(lang) => json!({"enhancedMode": {"enabled": true, "model": model}, "locales": [lang]}),
                            None => json!({"enhancedMode": {"enabled": true, "model": model}}),
                        },
                        None => json!({"locales": lang.map_or_else(Vec::new, |lang| vec![lang])}),
                    };
                    form.text("definition", &js::stringify(&definition));
                    let url = format!("{url}?api-version={AZURE_FAST_VERSION}");
                    let answer = self
                        .json(
                            "azure",
                            Request { method: "POST", url, headers: vec![header("Ocp-Apim-Subscription-Key", key.expose())], body: Body::Form(form) },
                            how,
                        )
                        .await?;
                    let said = |list: &Value| -> Vec<String> {
                        list.as_array()
                            .map(|list| list.iter().map(|part| part.text("text").unwrap_or("").to_owned()).filter(|text| !text.is_empty()).collect())
                            .unwrap_or_default()
                    };
                    let combined = said(answer.at("combinedPhrases"));
                    json!({"text": if combined.is_empty() { said(answer.at("phrases")) } else { combined }.join(" ")})
                }
            }
            "elevenlabs" => {
                let key = self.key_of("elevenlabs")?;
                let mut form = Form::default();
                form.text("model_id", model.unwrap_or(ELEVEN_STT_DEFAULT));
                form.file("file", &file_name, mime, &audio);
                if let Some(lang) = lang {
                    form.text("language_code", lang);
                }
                let url = self.stt_endpoint("elevenlabs", model)?;
                self.json(
                    "elevenlabs",
                    Request { method: "POST", url, headers: vec![header("xi-api-key", key.expose())], body: Body::Form(form) },
                    Sending { secrets: &[key.expose()], ..Sending::default() },
                )
                .await?
            }
            _ => return Err(Error::new("That provider doesn't do speech to text.")),
        };
        match result.text("text") {
            Some(text) => Ok(js::trim(text).to_owned()),
            None => Err(Error::new(format!("{} sent back something unexpected.", named(provider)))),
        }
    }

    // ── Text to speech ──────────────────────────────────────────────────────────────────────────

    /// Reads text aloud. Callers split long replies by sentence.
    pub async fn speak(&self, reading: Reading) -> Result<Spoken> {
        self.adapter.permit()?;
        let Reading { text, voice, speed, over, samples } = reading;
        // `over` is a bot's own reading voice: the shared settings fill in what it leaves out.
        let choice = effective_tts(&self.data().tts, over.as_ref());
        let provider = choice.provider.as_str().unwrap_or("").to_owned();
        if provider == "device" {
            return Err(Error::new(DEVICE));
        }
        let Some(input) = text.as_str().filter(|input| !js::trim(input).is_empty()) else { return Err(Error::new("There is nothing to read.")) };
        if js::len(input) > MAX_SPEAK {
            return Err(Error::new(format!("That is too long to read at once. Use up to {} characters.", js::grouped(MAX_SPEAK as f64))));
        }
        let asked = speed.as_ref().filter(|speed| !speed.is_null());
        let rate = match asked {
            Some(speed) => speed.as_f64(),
            None => Some(choice.speed.unwrap_or(1.0)),
        };
        let Some(rate) = rate.filter(|rate| rate.is_finite() && (0.5..=2.0).contains(rate)) else { return Err(Error::new("Speed is between 0.5 and 2.")) };
        let voice = match voice.as_ref().filter(|voice| !voice.is_null()) {
            None => None,
            Some(voice) => match voice.as_str().filter(|voice| is_name(voice)) {
                Some(voice) => Some(voice.to_owned()),
                None => return Err(Error::new("That voice isn't valid.")),
            },
        };
        let who = voice.filter(|voice| !voice.is_empty()).or_else(|| choice.voice.clone().filter(|voice| !voice.is_empty()));
        let model = choice.model.clone().filter(|model| !model.is_empty());
        let model = model.as_deref();
        let format_asked = if samples { "wav" } else { "mp3" };
        let speed_value = json::number(rate);
        match provider.as_str() {
            "local" => {
                let local = self.local()?;
                let model = self.local_model("tts", model)?;
                match local.synthesize(input.to_owned(), model, who, rate).await {
                    Ok(audio) if !audio.is_empty() => Ok(Spoken { audio, format: "wav" }),
                    Ok(_) => Err(Error::new("The local speech model sent back no audio.")),
                    Err(error) if !error.is_system() => Err(error),
                    Err(_) => {
                        (self.log)("voice: the local speech model failed");
                        Err(Error::new("The local speech model couldn't read that."))
                    }
                }
            }
            "openai" | "custom" => {
                let key = if provider == "openai" { Some(self.key_of("openai")?) } else { self.data().key("custom").cloned() };
                let base = if provider == "openai" { self.openai_base() } else { self.custom_base()? };
                let (default_model, default_voice) = if provider == "openai" { (OPENAI_TTS_DEFAULT, OPENAI_TTS_VOICE) } else { (CUSTOM_TTS, CUSTOM_TTS_VOICE) };
                let mut body = json!({"model": model.unwrap_or(default_model), "input": input, "voice": who.as_deref().unwrap_or(default_voice), "response_format": format_asked});
                if rate != 1.0 {
                    body.put("speed", speed_value);
                }
                let mut headers: Vec<(String, String)> = key.iter().map(|key| header("Authorization", &format!("Bearer {}", key.expose()))).collect();
                headers.push(header("Content-Type", "application/json"));
                let secrets: Vec<&str> = key.iter().map(|key| key.expose()).collect();
                let audio = self
                    .bytes(
                        &provider,
                        Request { method: "POST", url: format!("{base}/audio/speech"), headers, body: Body::Text(js::stringify(&body)) },
                        Sending { secrets: &secrets, ..Sending::default() },
                    )
                    .await?;
                let format = sniff(&audio);
                // Our own account asked for mp3. A server of the person's own may answer in anything else.
                if format.is_none() && provider == "custom" {
                    return Err(Error::new("Your speech server sent audio this app can't play."));
                }
                Ok(Spoken { audio, format: format.unwrap_or(if samples { "wav" } else { "mp3" }) })
            }
            "azure" => {
                let key = self.key_of("azure")?;
                let secrets = [key.expose()];
                if self.provider_section("azure").text("kind") == Some("openai") {
                    let place = self.azure_openai(false, model)?;
                    let mut body = json!({"model": place.deployment, "input": input, "voice": who.as_deref().unwrap_or(AZURE_OPENAI_VOICE), "response_format": format_asked});
                    if rate != 1.0 {
                        body.put("speed", speed_value);
                    }
                    let url = format!("{}?api-version={}", place.base, js::encode_component(&place.version));
                    let request = Request {
                        method: "POST",
                        url,
                        headers: vec![header("api-key", key.expose()), header("Content-Type", "application/json")],
                        body: Body::Text(js::stringify(&body)),
                    };
                    let audio = self.bytes("azure", request, Sending { secrets: &secrets, ..Sending::default() }).await?;
                    let format = sniff(&audio).unwrap_or("mp3");
                    return Ok(Spoken { audio, format });
                }
                let tts = self.azure_speech()?.tts;
                if model.is_some_and(|model| !is_slug(model)) {
                    return Err(Error::new("That model isn't valid."));
                }
                let stt = self.data().stt;
                let name = azure_voice_name(who.as_deref(), model.unwrap_or(""), stt.text("language"));
                let locale = locale_of_voice(&name);
                let spoken = if rate == 1.0 { xml(input) } else { format!("<prosody rate=\"{}\">{}</prosody>", js::number(rate), xml(input)) };
                let ssml = format!(
                    "<speak version='1.0' xml:lang='{}'><voice xml:lang='{}' name='{}'>{spoken}</voice></speak>",
                    xml(&locale),
                    xml(&locale),
                    xml(&name)
                );
                let headers = vec![
                    header("Ocp-Apim-Subscription-Key", key.expose()),
                    header("Content-Type", "application/ssml+xml"),
                    header("X-Microsoft-OutputFormat", if samples { "riff-24khz-16bit-mono-pcm" } else { "audio-24khz-96kbitrate-mono-mp3" }),
                    header("User-Agent", "Botkins"),
                ];
                let mai = name.to_ascii_lowercase().starts_with("mai-") || name.to_ascii_lowercase().contains(":mai-");
                let limited = if mai {
                    "Azure is limiting requests for this voice right now (429). MAI voices are in preview: check your resource's quota, or try again later."
                } else {
                    "Azure is limiting requests right now (429). Try again later."
                };
                let audio = self
                    .bytes(
                        "azure",
                        Request { method: "POST", url: tts, headers, body: Body::Text(ssml) },
                        Sending { secrets: &secrets, limited: Some(limited), ..Sending::default() },
                    )
                    .await?;
                let format = sniff(&audio).unwrap_or("mp3");
                Ok(Spoken { audio, format })
            }
            "elevenlabs" => {
                let key = self.key_of("elevenlabs")?;
                let mut id = who;
                if id.is_none() {
                    id = self.options("tts", &json!("elevenlabs"), None).await?.list("voices").first().and_then(|voice| voice.text("id")).map(str::to_owned);
                }
                let Some(id) = id else { return Err(Error::new("Pick an ElevenLabs voice in Settings › Voice first.")) };
                if !is_slug(&id) {
                    return Err(Error::new("That voice isn't valid."));
                }
                let mut body = json!({"text": input, "model_id": model.unwrap_or(ELEVEN_TTS_DEFAULT)});
                if rate != 1.0 {
                    body.put("voice_settings", json!({"speed": speed_value}));
                }
                let url =
                    format!("{ELEVEN}/v1/text-to-speech/{}?output_format={}", js::encode_component(&id), if samples { "pcm_24000" } else { "mp3_44100_128" });
                let request = Request {
                    method: "POST",
                    url,
                    headers: vec![header("xi-api-key", key.expose()), header("Content-Type", "application/json")],
                    body: Body::Text(js::stringify(&body)),
                };
                let audio = self.bytes("elevenlabs", request, Sending { secrets: &[key.expose()], ..Sending::default() }).await?;
                // ElevenLabs sends "pcm_24000" as bare samples, with no header.
                // (Not told apart by its first bytes: loud samples can start like an MP3 frame. Only a real header says otherwise.)
                if samples && !audio.starts_with(b"RIFF") && !audio.starts_with(b"ID3") {
                    let even = audio.len() - audio.len() % 2;
                    return Ok(Spoken { audio: wav_from_pcm(&audio[..even], 24000), format: "wav" });
                }
                let format = sniff(&audio).unwrap_or("mp3");
                Ok(Spoken { audio, format })
            }
            "gemini" => {
                let key = self.key_of("gemini")?;
                // The page has no speed setting, so `speed` is not sent to Gemini.
                let body = json!({
                    "model": model.unwrap_or(GEMINI_TTS_DEFAULT),
                    "input": [{"type": "user_input", "content": [{"type": "text", "text": input}]}],
                    "response_format": {"type": "audio"},
                    "generation_config": {"speech_config": [{"voice": who.as_deref().unwrap_or(GEMINI_VOICE)}]},
                });
                let request = Request {
                    method: "POST",
                    url: format!("{GEMINI}/v1beta/interactions"),
                    headers: vec![header("x-goog-api-key", key.expose()), header("Content-Type", "application/json")],
                    body: Body::Text(js::stringify(&body)),
                };
                let answer = self.json("gemini", request, Sending { secrets: &[key.expose()], ..Sending::default() }).await?;
                let data = answer
                    .list("steps")
                    .iter()
                    .filter(|step| step.text("type") == Some("model_output"))
                    .flat_map(|step| step.list("content"))
                    .rfind(|part| part.text("type") == Some("audio") && part.text("data").is_some())
                    .and_then(|part| part.text("data"));
                let Some(data) = data else { return Err(Error::new("Gemini sent back no audio.")) };
                let audio = decode_base64(data);
                if audio.is_empty() {
                    return Err(Error::new("Gemini sent back no audio."));
                }
                // The page says a whole answer is WAV; headerless 24 kHz 16-bit samples are wrapped in case it is not.
                if sniff(&audio) == Some("wav") {
                    Ok(Spoken { audio, format: "wav" })
                } else {
                    Ok(Spoken { audio: wav_from_pcm(&audio, 24000), format: "wav" })
                }
            }
            _ => Err(Error::new("That provider doesn't do text to speech.")),
        }
    }

    // ── Models and voices ───────────────────────────────────────────────────────────────────────

    /// kind: stt, tts or live. Returns `{ models, voices }`; a provider's own lists are kept for 5 minutes.
    /// `model` is the one whose voices are wanted (Azure's voices belong to a model; "" is the standard
    /// ones). Without it the saved model of that provider is used.
    pub async fn options(&self, kind: &str, provider: &Value, model: Option<&Value>) -> Result<Value> {
        let allowed: &[&str] = match kind {
            "stt" => &STT_PROVIDERS,
            "tts" => &TTS_PROVIDERS,
            "live" => &LIVE_PROVIDERS,
            _ => return Err(Error::new("That isn't a kind of voice.")),
        };
        let Some(provider) = provider.as_str().filter(|provider| allowed.contains(provider)) else {
            return Err(Error::new(format!(
                "That provider doesn't do {}.",
                match kind {
                    "stt" => "speech to text",
                    "tts" => "text to speech",
                    _ => "live voice",
                }
            )));
        };
        let data = self.data();
        let mut chosen = String::new();
        if provider == "azure" {
            let asked = model.filter(|model| !model.is_null());
            if let Some(asked) = asked
                && !asked.as_str().is_some_and(|asked| asked.is_empty() || is_slug(asked))
            {
                return Err(Error::new("That model isn't valid."));
            }
            let saved = match kind {
                "stt" => &data.stt,
                "tts" => &data.tts,
                _ => &data.live,
            };
            chosen = match asked {
                Some(asked) => asked.as_str().unwrap_or("").to_owned(),
                None if saved.text("provider") == Some(provider) => saved.text("model").unwrap_or("").to_owned(),
                None => String::new(),
            };
        }
        let stamp = js::stringify(&json!([kind, provider, chosen, data.providers, data.key(provider).is_some()]));
        let now = (self.now)();
        if let Some((at, value)) = self.inner.lock().cache.get(&stamp)
            && now - at < CACHE_MS
        {
            return Ok(value.clone());
        }
        let value = self.lists(kind, provider, &chosen).await?;
        self.inner.lock().cache.insert(stamp, ((self.now)(), value.clone()));
        Ok(value)
    }

    async fn lists(&self, kind: &str, provider: &str, model: &str) -> Result<Value> {
        match provider {
            "device" => Ok(none()),
            "codex" => {
                // Codex has its own voices, and only it knows them.
                let Some(codex) = self.adapter.codex().filter(|_| kind == "live") else { return Ok(none()) };
                let Ok(voices) = codex.voices().await else { return Ok(none()) };
                let voices: Vec<Value> = voices
                    .iter()
                    .filter(|voice| voice.text("id").is_some_and(is_name))
                    .take(100)
                    .map(|voice| {
                        let id = voice.text("id").unwrap_or("");
                        json!({"id": id, "name": voice.text("name").map_or_else(|| id.to_owned(), |name| js::head(name, 60).to_owned())})
                    })
                    .collect();
                Ok(json!({"models": [], "voices": voices}))
            }
            "local" => {
                if self.adapter.local().is_none() {
                    return Ok(none());
                }
                let models: Vec<Value> = self.local_models().into_iter().filter(|m| m.text("kind") == Some(kind) && m.yes("installed")).collect();
                let voices: Vec<Value> = if kind == "tts" {
                    models
                        .iter()
                        .flat_map(|m| m.list("voices"))
                        .map(|voice| {
                            let mut out = Map::new();
                            for key in ["id", "name"] {
                                if voice.has(key) {
                                    out.insert(key.to_owned(), voice.at(key).clone());
                                }
                            }
                            Value::Object(out)
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                Ok(json!({"models": models.iter().map(|m| json!({"id": m.at("id"), "name": m.at("name")})).collect::<Vec<_>>(), "voices": voices}))
            }
            "openai" => Ok(match kind {
                "stt" => json!({"models": openai_stt(), "voices": []}),
                "tts" => json!({"models": openai_tts(), "voices": pick(&OPENAI_VOICES)}),
                _ => json!({"models": live_model_hints("openai"), "voices": pick(&OPENAI_LIVE_VOICES)}),
            }),
            "gemini" => Ok(if kind == "tts" {
                json!({"models": gemini_tts(), "voices": pick(&GEMINI_VOICES)})
            } else {
                json!({"models": live_model_hints("gemini"), "voices": pick(&GEMINI_VOICES)})
            }),
            "azure" => self.azure_lists(kind, model).await,
            "elevenlabs" => self.eleven_lists(kind).await,
            _ => self.custom_lists(kind).await,
        }
    }

    async fn azure_lists(&self, kind: &str, model: &str) -> Result<Value> {
        let azure = self.provider_section("azure");
        // MAI publishes no voice list. Offer Azure OpenAI voices for other deployment names.
        if kind == "live" {
            let shown = if model.is_empty() { AZURE_LIVE } else { model };
            return Ok(
                json!({"models": live_model_hints("azure"), "voices": if shown.to_ascii_lowercase().starts_with("mai-") { Vec::new() } else { pick(&OPENAI_LIVE_VOICES) }}),
            );
        }
        if azure.text("kind") == Some("openai") {
            let deployment = azure.text(if kind == "stt" { "sttDeployment" } else { "ttsDeployment" }).filter(|deployment| !deployment.is_empty());
            return Ok(json!({
                "models": deployment.map_or_else(Vec::new, |deployment| vec![json!({"id": deployment, "name": deployment})]),
                "voices": if kind == "tts" { pick(&AZURE_OPENAI_VOICES) } else { Vec::new() },
            }));
        }
        if kind == "stt" {
            return Ok(json!({"models": azure_stt(), "voices": []}));
        }
        let key = self.key_of("azure")?;
        let route = self.azure_speech()?.voices;
        let list = self
            .json(
                "azure",
                Request { method: "GET", url: route, headers: vec![header("Ocp-Apim-Subscription-Key", key.expose())], body: Body::Empty },
                Sending { list: true, secrets: &[key.expose()], ..Sending::default() },
            )
            .await?;
        let mut all: Vec<Value> = Vec::new();
        for voice in list.as_array().map_or(&[][..], Vec::as_slice) {
            let Some(short) = voice.text("ShortName") else { continue };
            let shown = first_truthy(&[voice.at("DisplayName"), voice.at("LocalName")]).map_or_else(|| short.to_owned(), jstr);
            let gender = voice.at("Gender");
            let name = clean(&format!("{shown}{}", if json::truthy(gender) { format!(" ({})", jstr(gender)) } else { String::new() }));
            let mut out = json!({"id": short, "name": name});
            if let Some(locale) = voice.text("Locale") {
                out.put("language", locale);
            }
            all.push(out);
        }
        // A voice's model is the part of its name after ":" (none for the standard voices): the models are the ones the list names.
        let mut found: Vec<String> = Vec::new();
        for id in AZURE_TTS_MODELS
            .iter()
            .map(|id| (*id).to_owned())
            .chain(all.iter().filter_map(|voice| voice.text("id")).map(|id| model_of(id).to_owned()).filter(|id| !id.is_empty()))
        {
            if !found.contains(&id) {
                found.push(id);
            }
        }
        found.sort_by(|a, b| by_model(a, b));
        let mut models = vec![json!({"id": "", "name": AZURE_STANDARD})];
        models.extend(
            found.iter().map(|id| json!({"id": id, "name": if id.to_ascii_lowercase().starts_with("mai-") { format!("{id} (preview)") } else { id.clone() }})),
        );
        let mut voices: Vec<Value> = all.into_iter().filter(|voice| model_of(voice.text("id").unwrap_or("")) == model).collect();
        // Not in the list (a region that doesn't have it yet): the voices the MAI-Voice page documents. Another typed model has none.
        if voices.is_empty() && model.to_ascii_lowercase().starts_with("mai-voice") {
            voices = mai_voices(model);
        }
        Ok(json!({"models": models, "voices": voices}))
    }

    async fn eleven_lists(&self, kind: &str) -> Result<Value> {
        if kind == "stt" {
            return Ok(json!({"models": eleven_stt(), "voices": []}));
        }
        let key = self.key_of("elevenlabs")?;
        let secrets = [key.expose()];
        let how = || Sending { list: true, secrets: &secrets, ..Sending::default() };
        let get = |url: String| Request { method: "GET", url, headers: vec![header("xi-api-key", key.expose())], body: Body::Empty };
        let mut voices: Vec<Value> = Vec::new();
        let mut token: Option<String> = None;
        for _ in 0..3 {
            let url = format!(
                "{ELEVEN}/v2/voices?page_size=100{}",
                token.as_deref().map_or_else(String::new, |token| format!("&next_page_token={}", js::encode_component(token)))
            );
            let answer = self.json("elevenlabs", get(url), how()).await?;
            for voice in answer.list("voices") {
                let Some(id) = voice.text("voice_id") else { continue };
                let language =
                    voice.at("labels").text("language").or_else(|| voice.list("verified_languages").first().and_then(|first| first.text("language")));
                let name = voice.get("name").filter(|name| !name.is_null()).map_or_else(|| id.to_owned(), jstr);
                let mut out = json!({"id": id, "name": clean(&name)});
                if let Some(language) = language {
                    out.put("language", language);
                }
                if let Some(preview) = voice.text("preview_url").filter(|preview| preview.starts_with("https://")) {
                    out.put("preview", preview);
                }
                voices.push(out);
            }
            token =
                if json::truthy(answer.at("has_more")) { answer.text("next_page_token").filter(|token| !token.is_empty()).map(str::to_owned) } else { None };
            if token.is_none() {
                break;
            }
        }
        if kind == "live" {
            return Ok(json!({"models": [], "voices": voices}));
        }
        let list = self.json("elevenlabs", get(format!("{ELEVEN}/v1/models")), how()).await?;
        let models: Vec<Value> = list
            .as_array()
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .filter(|model| model.flag("can_do_text_to_speech") == Some(true) && model.text("model_id").is_some())
            .map(|model| {
                let id = model.text("model_id").unwrap_or("");
                let name = model.get("name").filter(|name| !name.is_null()).map_or_else(|| id.to_owned(), jstr);
                json!({"id": id, "name": clean(&name)})
            })
            .collect();
        Ok(json!({"models": models, "voices": voices}))
    }

    /// The person's own OpenAI-compatible server.
    async fn custom_lists(&self, kind: &str) -> Result<Value> {
        let key = self.data().key("custom").cloned();
        let base = self.custom_base()?;
        let headers: Vec<(String, String)> = key.iter().map(|key| header("Authorization", &format!("Bearer {}", key.expose()))).collect();
        let secrets: Vec<&str> = key.iter().map(|key| key.expose()).collect();
        let how = || Sending { list: true, secrets: &secrets, ..Sending::default() };
        let get = |url: String| Request { method: "GET", url, headers: headers.clone(), body: Body::Empty };
        let answer = self.json("custom", get(format!("{base}/models")), how()).await?;
        let models: Vec<Value> = answer.list("data").iter().filter_map(|model| model.text("id")).map(|id| json!({"id": id, "name": id})).collect();
        if kind == "stt" {
            return Ok(json!({"models": models, "voices": []}));
        }
        let mut voices = pick(&CUSTOM_VOICES);
        // No voices route on that server: the standard names stay.
        if let Ok(found) = self.json("custom", get(format!("{base}/audio/voices")), how()).await {
            let raw: &[Value] = if let Some(list) = found.as_array() {
                list
            } else if found.at("voices").is_array() {
                found.list("voices")
            } else {
                found.list("data")
            };
            let listed: Vec<Value> = raw
                .iter()
                .filter_map(|voice| {
                    if let Some(id) = voice.as_str() {
                        return Some(json!({"id": id, "name": id}));
                    }
                    let id = ["id", "voice_id", "name"].iter().find_map(|key| voice.get(key).filter(|value| !value.is_null()))?.as_str()?;
                    let name = ["name", "id", "voice_id"].iter().find_map(|key| voice.get(key).filter(|value| !value.is_null())).map_or_else(String::new, jstr);
                    Some(json!({"id": id, "name": clean(&name)}))
                })
                .collect();
            if !listed.is_empty() {
                voices = listed;
            }
        }
        Ok(json!({"models": models, "voices": voices}))
    }
}

/// Azure OpenAI audio.
pub(crate) struct AzureAudio {
    pub base: String,
    pub deployment: String,
    pub version: String,
}

/// Azure Speech.
pub(crate) struct AzureSpeech {
    pub stt: String,
    pub tts: String,
    pub voices: String,
}

/// `/^The realtime operation does not work with the specified model\b/i`.
fn realtime_refusal(message: &str) -> bool {
    const START: &str = "the realtime operation does not work with the specified model";
    let lower = message.to_ascii_lowercase();
    lower.starts_with(START) && !lower[START.len()..].starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
}

/// `Buffer.from(text, "base64")`: lenient, and either alphabet.
pub(crate) fn decode_base64(text: &str) -> Vec<u8> {
    use base64::Engine as _;
    let cleaned: Vec<u8> = text
        .bytes()
        .filter_map(|byte| match byte {
            b'-' => Some(b'+'),
            b'_' => Some(b'/'),
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => None,
            byte if byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/' => Some(byte),
            _ => None,
        })
        .collect();
    let usable = cleaned.len() - usize::from(cleaned.len() % 4 == 1);
    base64::engine::general_purpose::STANDARD_NO_PAD.decode(&cleaned[..usable]).unwrap_or_default()
}
