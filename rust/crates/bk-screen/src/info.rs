//! What a phone is told about the screen, and the screen's video (`info`, `openVideo`, `readVideo`, `closeVideo` of `link/screen.mjs`,
//! and `screenStatus` of `screenshare.mjs`).

use std::sync::Arc;

use bk_base::{Json, Map, Result, Value, js, json};
use bk_linkextras::VIDEO_FORMATS;
use tokio_util::sync::CancellationToken;

use crate::{
    Screen,
    capture::{Display, Granted, NEED_RECORDING, NO_VIEWING, Recording},
    failure,
    input::NEED_ACCESSIBILITY,
    screen::Inner,
};

/// A number held to a range, or the fallback when it is not a number.
pub(crate) fn clamp(value: &Value, low: f64, high: f64, fallback: u32) -> u32 {
    value.as_f64().filter(|number| number.is_finite()).map_or(fallback, |number| js::round(number).clamp(low, high) as u32)
}

impl Screen {
    /// What a phone is told: the mode, the displays, and what it may do. `include_pointer` asks for where the pointer is.
    pub async fn info(&self, include_pointer: bool) -> Value {
        self.inner.info(include_pointer).await
    }

    /// Interactive viewing shares the same pairing, screen permission and viewer indicator as stills. Gives `{ mimeType }`.
    pub async fn open_video(&self, device_id: &str, id: &Value, options: &Value) -> Result<Value> {
        let inner = &self.inner;
        inner.still_allowed(device_id)?;
        let source = inner.source();
        let formats: Vec<String> = VIDEO_FORMATS
            .iter()
            .filter(|format| options.list("mimeTypes").iter().any(|asked| asked.as_str() == Some(format)))
            .map(|format| (*format).to_owned())
            .collect();
        let Some(source) = source.filter(|source| source.can_record() && !formats.is_empty()) else {
            return Err(failure("No compatible desktop video format is available."));
        };
        let create: bk_linkextras::VideoCreate = {
            let (inner, device, options) = (inner.clone(), device_id.to_owned(), options.clone());
            Box::new(move |stop: CancellationToken| {
                Box::pin(async move {
                    let display = inner.pick(options.at("display")).await?;
                    let permissions = inner.lookup(&source).await;
                    if permissions.screen_recording == Some(false) {
                        return Err(failure(NEED_RECORDING));
                    }
                    if stop.is_cancelled() {
                        return Err(failure("The desktop video session ended."));
                    }
                    inner.still_allowed(&device)?;
                    inner.watch(&device, 15_000);
                    let media = source
                        .record(Recording {
                            display: display.id,
                            max_width: clamp(options.at("maxWidth"), 480.0, 1920.0, 1280),
                            fps: clamp(options.at("fps"), 5.0, 60.0, 30),
                            formats: formats.clone(),
                            stop,
                        })
                        .await?;
                    if !formats.contains(&media.mime_type()) {
                        media.close();
                        return Err(failure("No compatible desktop video format is available."));
                    }
                    Ok(media)
                })
            })
        };
        let opened = inner.video.open(device_id, id, create).await?;
        inner.still_allowed(device_id)?;
        inner.watch_default(device_id);
        Ok(opened)
    }

    /// The next piece of a viewer's video, as base64. Reading it again with the same number gives the same bytes.
    pub async fn read_video(&self, device_id: &str, id: &Value, seq: &Value) -> Result<String> {
        let inner = &self.inner;
        inner.still_allowed(device_id)?;
        let bytes = inner.video.read(device_id, id, seq).await?;
        inner.still_allowed(device_id)?;
        inner.watch_default(device_id);
        Ok(bytes)
    }

    /// Ends a viewer's video; an id that is not text does nothing.
    pub fn close_video(&self, device_id: &str, id: &Value) {
        if let Some(id) = id.as_str() {
            self.inner.video.close(device_id, Some(id));
        }
    }
}

impl Inner {
    pub(crate) async fn info(self: &Arc<Self>, include_pointer: bool) -> Value {
        let mode = self.host.mode();
        let off = |problem: &str| json!({ "mode": mode, "displays": [], "canView": false, "canControl": false, "problem": problem });
        if mode == "off" {
            return off("Screen sharing is off. Turn it on in the app on your computer.");
        }
        let Some(source) = self.source() else { return off(NO_VIEWING) };
        let displays: Vec<Display> = match self.displays().await {
            Ok(list) => list,
            Err(error) => return off(if error.code() == Some("failure") { error.message() } else { "The computer's displays couldn't be read." }),
        };
        let shown = Value::Array(displays.iter().map(Display::to_json).collect());
        let permissions = self.lookup(&source).await;
        if permissions.screen_recording == Some(false) {
            return json!({ "mode": mode, "displays": shown, "canView": false, "canControl": false, "problem": NEED_RECORDING });
        }
        let can_view = !displays.is_empty();
        let mut out = Map::new();
        out.insert("mode".into(), mode.clone().into());
        out.insert("displays".into(), shown);
        out.insert("canView".into(), can_view.into());
        if can_view && source.can_record() {
            out.insert("video".into(), true.into());
        }
        if mode != "control" {
            out.insert("canControl".into(), false.into());
            if !can_view {
                out.insert("problem".into(), "No display was found.".into());
            }
            return Value::Object(out);
        }
        let problem = self.control_problem().or_else(|| (!permissions.accessibility).then(|| NEED_ACCESSIBILITY.to_owned()));
        if include_pointer && can_view && problem.is_none() && source.has_pointer() {
            let at = source.pointer().await;
            if let Some(at) =
                at.filter(|at| self.host.mode() == "control" && displays.iter().any(|display| display.id == at.display) && at.x.is_finite() && at.y.is_finite())
            {
                out.insert(
                    "pointer".into(),
                    json!({ "display": at.display, "x": bk_base::json::number(at.x.clamp(0.0, 1.0)), "y": bk_base::json::number(at.y.clamp(0.0, 1.0)) }),
                );
            }
        }
        let desktop_keys = self.config.platform == "linux" || self.config.platform == "win32";
        if desktop_keys && (self.config.injector.is_none() || source.super_key()) {
            out.insert("superKey".into(), true.into());
        }
        out.insert("canControl".into(), (can_view && problem.is_none()).into());
        if let Some(problem) = problem {
            out.insert("problem".into(), problem.into());
        }
        Value::Object(out)
    }
}

/// What Settings › Phone shows about the screen: the choice, who is watching, and what the system has allowed. `devices` are the
/// paired devices (`id`, `person`), so that an actor is named by the person it belongs to.
pub fn screen_status(status: &Value, granted: Granted, devices: &[Value]) -> Value {
    let mode = status.text("mode").filter(|mode| ["view", "control"].contains(mode)).unwrap_or("off");
    let with_person = |actor: &Value| -> Value {
        let person = actor
            .text("deviceId")
            .and_then(|id| devices.iter().find(|device| device.text("id") == Some(id)))
            .and_then(|device| device.text("person"))
            .filter(|person| !person.is_empty());
        match (person, actor.as_object()) {
            (Some(person), Some(fields)) => {
                let mut named = fields.clone();
                named.insert("name".into(), person.into());
                Value::Object(named)
            }
            _ => actor.clone(),
        }
    };
    let mut out = Map::new();
    out.insert("mode".into(), mode.into());
    let set_by = status.at("setBy");
    if bk_base::json::truthy(set_by) {
        out.insert("setBy".into(), with_person(set_by));
    }
    out.insert(
        "viewers".into(),
        Value::Array(
            status
                .as_object()
                .and_then(|fields| fields.get("viewers"))
                .and_then(Value::as_array)
                .map(|list| list.iter().map(with_person).collect())
                .unwrap_or_default(),
        ),
    );
    out.insert("permissions".into(), granted.to_json());
    Value::Object(out)
}
