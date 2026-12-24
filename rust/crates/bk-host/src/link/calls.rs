//! The calls of a device that other features answer: what it sees on its own screen, the place it
//! came to, a report; and the calls that come from other services.
//!
//! Follows phone-assist.mjs, the `webhook` and `startPairing` of desktop/desktop/runtime.mjs, and
//! "link.screenAssist", "link.device.geofence" and "link.feedback.send" of
//! desktop/desktop/link/server.mjs.

use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, json::truthy, refuse};
use bk_care::feedback::Feedback;
use bk_channels::ChannelManager;
use bk_computer::{
    feature::ComputerFeature,
    inference::{InlineImage, ModelRequest, check_computer_model, stream_computer_model},
    signal::Signal,
};
use bk_core::{Args, BoxFuture, Call, Registry, Workspace};
use bk_engine::Pairing;
use bk_gate::gate::Webhooks;
use bk_linkhost::LinkHost;
use bk_memory::{guard::is_owner_only_chat, live::Live};
use bk_screen::{AssistHost, AssistTarget, Choice, Inference, ScreenAssist};
use bk_workflows::{Workflows, engine::WebhookRequest};
use bytes::Bytes;
use futures_util::{StreamExt, stream::BoxStream};
use tokio_util::sync::CancellationToken;

use super::Around;

/// What answers these calls, as far as it is there.
#[derive(Default)]
pub struct Answers {
    computer: OnceLock<Weak<ComputerFeature>>,
    feedback: OnceLock<Arc<Feedback>>,
}

impl Answers {
    pub fn set_computer(&self, computer: &Arc<ComputerFeature>) {
        let _ = self.computer.set(Arc::downgrade(computer));
    }

    pub fn set_feedback(&self, feedback: Arc<Feedback>) {
        let _ = self.feedback.set(feedback);
    }

    pub fn publishes_clips(&self) -> bool {
        self.feedback.get().is_some_and(|feedback| feedback.clips_on())
    }

    pub fn sees_screens(&self) -> bool {
        self.computer.get().is_some_and(|computer| computer.strong_count() > 0)
    }

    pub fn takes_reports(&self) -> bool {
        self.feedback.get().is_some()
    }
}

/// `/pair` in the owner's own chat opens a code for one device.
pub struct FromAChat(pub Weak<LinkHost>);

impl Pairing for FromAChat {
    fn start(&self, minutes: Option<i64>) -> BoxFuture<Result<Value>> {
        let host = self.0.upgrade();
        Box::pin(async move {
            let Some(host) = host else { refuse!("Phone pairing is still starting. Try again in a moment.") };
            let now = host.status();
            if now.truthy("locked") {
                refuse!("Phone access is managed by the installed Botkins app on this computer.");
            }
            if !now.truthy("enabled") || !now.truthy("listening") {
                refuse!("Phone access is off. Turn it on in Settings › Phone (or run `botkins config set link.enabled true`) first.");
            }
            let mut pairing = host.start_pairing(minutes).await?;
            let now = host.status();
            let port = now.whole("port").unwrap_or_default();
            pairing.put("hostName", now.at("name").clone());
            pairing.put("addresses", now.list("addresses").iter().filter_map(|entry| Some(format!("{}:{port}", entry.text("address")?))).collect::<Vec<_>>());
            pairing.put("relayEnabled", now.at("relay").at("enabled").clone());
            pairing.put("relayConnected", now.at("relay").at("connected").clone());
            Ok(pairing)
        })
    }
}

/// The model that looks at a phone's own picture of its screen: the one of computer use, else the
/// chat's.
struct Looking(Arc<Around>);

impl Looking {
    fn computer(&self) -> Result<Arc<ComputerFeature>> {
        self.0.answers.computer.get().and_then(Weak::upgrade).ok_or_else(|| Error::new("Use an owner's iPhone with a current computer."))
    }
}

impl AssistHost for Looking {
    fn device(&self, device_id: &str) -> Value {
        self.0.link().and_then(|link| link.store.device(device_id)).map_or(Value::Null, Value::Object)
    }

    fn available(&self) -> bool {
        self.0.answers.sees_screens()
    }

    fn policy(&self, device_id: &str) -> Option<Value> {
        self.0.link()?.store.sources(device_id).get("_policy").filter(|policy| !policy.is_null()).cloned()
    }

    fn target(&self, chat_id: &str, bot_id: &str) -> Option<AssistTarget> {
        let ws = self.0.ws()?;
        let state = ws.read();
        let (chat, bot) = (state.chat(chat_id)?, state.bot(bot_id)?);
        let group = chat.bot_ids.as_ref().is_some_and(|bots| !bots.is_empty()) || truthy(&chat.field("projectChat"));
        let alone = chat.bot_id == bot.id && !group && chat.archived != Some(true);
        (alone && is_owner_only_chat(&Live::new(&ws, &state), chat))
            .then(|| AssistTarget { bot_name: bot.name.clone(), bot_role: bot.field("role").as_str().map(str::to_owned) })
    }

    fn selected(&self, chat_id: &str) -> Value {
        let (Some(ws), Some(engine)) = (self.0.ws(), self.0.engine()) else { return Value::Null };
        let state = ws.read();
        let chosen = state.settings().at("computerUseModel");
        if !chosen.is_null() {
            return chosen.clone();
        }
        state.chat(chat_id).map_or(Value::Null, |chat| engine.effective_model(&ws, &state, chat))
    }

    fn check(&self, selected: &Value, cancel: &CancellationToken) -> BoxFuture<Result<Choice>> {
        let (computer, selected, signal) = (self.computer(), selected.clone(), Signal::of(cancel));
        Box::pin(async move {
            let raw = check_computer_model(computer?.neighbours(), &selected, true, Some(&signal)).await?;
            let of = |key: &str| raw.text(key).unwrap_or_default().to_owned();
            Ok(Choice { provider: of("provider"), model: of("model"), source: of("source"), raw })
        })
    }

    fn infer(&self, request: Inference) -> BoxFuture<Result<BoxStream<'static, Result<String>>>> {
        let (ws, computer) = (self.0.ws(), self.computer());
        Box::pin(async move {
            let (ws, computer) = (ws.ok_or_else(|| Error::new("Botkins is closing"))?, computer?);
            let asked = ModelRequest {
                system: Some(request.system),
                prompt: request.prompt,
                images: vec![InlineImage { mime_type: "image/jpeg".into(), data: request.jpeg }],
                bot_id: request.bot_id,
                chat_id: request.chat_id,
            };
            let pieces = stream_computer_model(&ws, computer.neighbours(), request.choice.raw, asked, Some(Signal::of(&request.cancel)));
            let next = |mut pieces: bk_computer::inference::ModelStream| async move {
                match pieces.next().await {
                    Ok(Some(text)) => Some((Ok(text), Some(pieces))),
                    Ok(None) => None,
                    Err(error) => Some((Err(error), None)),
                }
            };
            Ok(futures_util::stream::unfold(Some(pieces), move |pieces| async move { next(pieces?).await }).boxed())
        })
    }
}

/// A request of another service, for a workflow or else for a channel.
pub struct FromOutside {
    pub ws: Weak<Workspace>,
    pub workflows: Weak<Workflows>,
    pub channels: Weak<ChannelManager>,
}

impl Webhooks for FromOutside {
    fn call(&self, route: String, method: String, headers: Map, body: Bytes) -> BoxFuture<(u16, Value)> {
        let (ws, workflows, channels) = (self.ws.upgrade(), self.workflows.upgrade(), self.channels.upgrade());
        Box::pin(async move {
            let headers = Value::Object(headers);
            let mut answer = (404, json!({"error": "not_found"}));
            if let Some(workflows) = workflows {
                let request = WebhookRequest { method: Some(method.clone()), headers: headers.clone(), raw_body: body.to_vec(), now: None };
                match workflows.handle_webhook(&route, &request) {
                    Ok(said) if said.status != 404 => return (said.status, said.body),
                    Ok(said) => answer = (said.status, said.body),
                    Err(error) => return failed(&error),
                }
            }
            if let (Some(ws), Some(channels)) = (ws, channels) {
                let request = json!({"method": method, "headers": headers, "rawBody": String::from_utf8_lossy(&body)});
                match channels.handle_webhook(&ws, &route, &request).await {
                    Ok(said) if said.yes("handled") => {
                        let status = said.whole("status").and_then(|status| u16::try_from(status).ok()).unwrap_or(200);
                        return (status, said.get("body").filter(|body| !body.is_null()).cloned().unwrap_or_else(|| json!({"ok": true})));
                    }
                    Ok(_) => {}
                    Err(error) => return failed(&error),
                }
            }
            answer
        })
    }
}

fn failed(error: &Error) -> (u16, Value) {
    tracing::warn!("a webhook failed: {error}");
    (500, json!({"error": "failed"}))
}

/// Reports are signed with this computer's key for the relay, which takes them.
pub struct Signed(pub Arc<LinkHost>);

impl bk_care::feedback::Relay for Signed {
    fn public_key(&self) -> String {
        self.0.store.relay_key().public_key
    }

    fn sign(&self, message: &str) -> String {
        // A key that can't sign makes a report that the relay refuses.
        self.0.store.relay_key().sign(message).unwrap_or_default()
    }

    fn url(&self) -> String {
        self.0.relay_url()
    }
}

/// Whether a transition holds what it may, before it goes to the routines: they check the rest.
fn clean_transition(raw: &Value) -> Result<()> {
    let Some(object) = raw.as_object() else { return Err(Error::new("Invalid geofence event.")) };
    match object.keys().all(|key| matches!(key.as_str(), "label" | "event" | "at")) {
        true => Ok(()),
        false => Err(Error::new("Geofence events only accept label, event, and at.")),
    }
}

fn device_of(around: &Around, call: &Call) -> Option<(String, Value)> {
    let id = call.caller.device.as_ref()?.id.clone();
    let device = around.link()?.store.device(&id)?;
    Some((id, Value::Object(device)))
}

/// Puts the calls in.
pub fn register(around: &Arc<Around>, registry: &mut Registry) {
    let assist = Arc::new(ScreenAssist::new(Looking(around.clone())));
    registry.call("link.screenAssist", move |call| {
        let assist = assist.clone();
        async move {
            let device = call.caller.device.as_ref().map(|device| device.id.clone()).unwrap_or_default();
            assist.call(&device, call.args.at(0)).await
        }
    });

    let of = around.clone();
    registry.call("link.device.geofence", move |call| {
        let around = of.clone();
        async move {
            let owner_phone = |device: &Value| device.text("kind") == Some("phone") && !device.truthy("memberId");
            let Some((id, device)) = device_of(&around, &call).filter(|(_, device)| owner_phone(device)) else {
                return Err(Error::new("Only an enrolled owner phone can report place transitions."));
            };
            clean_transition(call.args.at(0))?;
            let about = json!({"deviceId": id, "deviceName": device.at("name"), "kind": "phone"});
            let args = Args(vec![call.args.at(0).clone(), about]);
            call.ws.clone().call(Call { method: "onGeofence".into(), args, ..call }).await
        }
    });

    let of = around.clone();
    registry.call("link.feedback.send", move |call| {
        let around = of.clone();
        async move {
            let member = device_of(&around, &call).is_some_and(|(_, device)| device.truthy("memberId"));
            let feedback = around.answers.feedback.get().cloned().ok_or_else(|| Error::new("Feedback isn't available on this computer."))?;
            feedback.from_device(call.args.at(0), member).await
        }
    });
}
