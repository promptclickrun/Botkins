//! The desktop's own window as the source of pictures, over messages. Only the client side is here: what the Electron side answers is
//! the desktop shell's (`screenshare.mjs` is the JavaScript adapter it follows).
//!
//! Each call is one request, `{ "op": ..., ... }`, answered with one JSON value. A failure is an error the link carries as it is.
//!
//! | `op`          | other fields                                  | answer                                             |
//! |---------------|-----------------------------------------------|----------------------------------------------------|
//! | `displays`    |                                               | `{ displays: [{ id, label, width, height, primary, bounds? }] }` |
//! | `capture`     | `display`, `maxWidth`, `quality`              | `{ jpeg: <base64>, width, height }`                |
//! | `permissions` |                                               | `{ screenRecording?, accessibility? }`             |
//! | `granted`     |                                               | `{ system, screenRecording, accessibility }`       |
//! | `request`     | `permission`: `screenRecording`/`accessibility` | `{ system, screenRecording, accessibility }`     |
//! | `pointer`     |                                               | `{ display, x, y }` or `null`                      |
//! | `openVideo`   | `display`, `maxWidth`, `fps`, `mimeTypes`     | `{ id, mimeType }`                                 |
//! | `videoRead`   | `id`                                          | `{ bytes: <base64> }`                              |
//! | `videoClose`  | `id`                                          | anything                                           |
//!
//! `bounds` in a display is `{ x, y, width, height }`: where input for it is aimed on X11, which the shell knows from Electron.

use std::{collections::HashMap, sync::Arc};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Json, Result, Value, json};
use bk_core::BoxFuture;
use bk_linkextras::VideoMedia;
use futures_util::future::BoxFuture as Boxed;
use parking_lot::Mutex;

use crate::{
    capture::{Bounds, Capture, Display, FrameRequest, Granted, Permission, Permissions, PointerAt, Recording, Shot},
    failure,
};

/// Sends one message to the desktop shell and waits for its answer.
pub trait ShellLink: Send + Sync {
    fn request(&self, message: Value) -> BoxFuture<Result<Value>>;
}

/// What the shell can do, told once when it connects.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Features {
    /// It has a recorder.
    pub video: bool,
    /// It can say where the pointer is.
    pub pointer: bool,
    /// The Super key may be sent.
    pub super_key: bool,
    /// It answers `permissions`.
    pub permissions: bool,
}

/// The desktop's window as a [`Capture`].
pub struct ShellCapture {
    link: Arc<dyn ShellLink>,
    features: Features,
    bounds: Arc<Mutex<HashMap<String, Bounds>>>,
}

impl ShellCapture {
    pub fn new(link: Arc<dyn ShellLink>, features: Features) -> Self {
        Self { link, features, bounds: Arc::default() }
    }
}

fn whole(value: &Value, key: &str) -> i64 {
    value.number(key).map_or(0, |n| n as i64)
}

fn granted_of(value: &Value) -> Granted {
    Granted { system: value.yes("system"), screen_recording: !value.no("screenRecording"), accessibility: !value.no("accessibility") }
}

impl Capture for ShellCapture {
    fn sources(&self) -> BoxFuture<Result<Vec<Display>>> {
        let (link, bounds) = (self.link.clone(), self.bounds.clone());
        Box::pin(async move {
            let answer = link.request(json!({ "op": "displays" })).await?;
            let mut known = HashMap::new();
            let mut list = Vec::new();
            for item in answer.list("displays") {
                let id = item.text("id").map(str::to_owned).or_else(|| item.number("id").map(|n| n.to_string())).unwrap_or_default();
                if let Some(at) = item.object("bounds") {
                    let at = Value::Object(at.clone());
                    known.insert(id.clone(), Bounds { x: whole(&at, "x"), y: whole(&at, "y"), width: whole(&at, "width"), height: whole(&at, "height") });
                }
                let label = item.text("label").map_or_else(|| format!("Display {id}"), str::to_owned);
                list.push(Display {
                    id,
                    label,
                    width: item.number("width").map_or(0, |n| n as u32),
                    height: item.number("height").map_or(0, |n| n as u32),
                    primary: item.yes("primary"),
                });
            }
            *bounds.lock() = known;
            Ok(list)
        })
    }

    fn frame(&self, request: FrameRequest) -> BoxFuture<Result<Shot>> {
        let link = self.link.clone();
        Box::pin(async move {
            let answer =
                link.request(json!({ "op": "capture", "display": request.display, "maxWidth": request.max_width, "quality": request.quality })).await?;
            let jpeg = answer.text("jpeg").and_then(|text| STANDARD.decode(text).ok()).ok_or_else(|| failure("The screen couldn't be captured."))?;
            Ok(Shot { jpeg, width: whole(&answer, "width") as u32, height: whole(&answer, "height") as u32 })
        })
    }

    fn can_record(&self) -> bool {
        self.features.video
    }

    fn record(&self, request: Recording) -> BoxFuture<Result<Arc<dyn VideoMedia>>> {
        let link = self.link.clone();
        Box::pin(async move {
            let message =
                json!({ "op": "openVideo", "display": request.display, "maxWidth": request.max_width, "fps": request.fps, "mimeTypes": request.formats });
            let opened = tokio::select! {
                answer = link.request(message) => answer?,
                () = request.stop.cancelled() => return Err(failure("Screen video stopped.")),
            };
            let Some(id) = opened.text("id").map(str::to_owned) else { return Err(failure("No compatible desktop video format is available.")) };
            let media = Arc::new(ShellMedia { link, id, mime: opened.text("mimeType").unwrap_or_default().to_owned(), closed: Mutex::new(false) });
            let watching = media.clone();
            let stop = request.stop;
            tokio::spawn(async move {
                stop.cancelled().await;
                watching.close();
            });
            Ok(media as Arc<dyn VideoMedia>)
        })
    }

    fn knows_permissions(&self) -> bool {
        self.features.permissions
    }

    fn permissions(&self) -> BoxFuture<Option<Permissions>> {
        let (link, asks) = (self.link.clone(), self.features.permissions);
        Box::pin(async move {
            if !asks {
                return None;
            }
            let answer = link.request(json!({ "op": "permissions" })).await.ok()?;
            Some(Permissions { screen_recording: answer.flag("screenRecording"), accessibility: answer.flag("accessibility") })
        })
    }

    fn has_pointer(&self) -> bool {
        self.features.pointer
    }

    fn pointer(&self) -> BoxFuture<Option<PointerAt>> {
        let (link, asks) = (self.link.clone(), self.features.pointer);
        Box::pin(async move {
            if !asks {
                return None;
            }
            let answer = link.request(json!({ "op": "pointer" })).await.ok()?;
            Some(PointerAt { display: answer.text("display")?.to_owned(), x: answer.number("x")?, y: answer.number("y")? })
        })
    }

    fn input_bounds(&self, display: &str) -> Result<Option<Bounds>> {
        Ok(self.bounds.lock().get(display).copied())
    }

    fn super_key(&self) -> bool {
        self.features.super_key
    }

    fn granted(&self) -> BoxFuture<Granted> {
        let link = self.link.clone();
        Box::pin(async move { link.request(json!({ "op": "granted" })).await.map_or(Granted::OPEN, |answer| granted_of(&answer)) })
    }

    fn request(&self, permission: Permission) -> BoxFuture<Result<Granted>> {
        let link = self.link.clone();
        Box::pin(async move { Ok(granted_of(&link.request(json!({ "op": "request", "permission": permission.name() })).await?)) })
    }
}

struct ShellMedia {
    link: Arc<dyn ShellLink>,
    id: String,
    mime: String,
    closed: Mutex<bool>,
}

impl VideoMedia for ShellMedia {
    fn mime_type(&self) -> String {
        self.mime.clone()
    }

    fn read(&self) -> Boxed<'_, Result<Vec<u8>>> {
        Box::pin(async move {
            let answer = self.link.request(json!({ "op": "videoRead", "id": self.id })).await?;
            answer.text("bytes").and_then(|text| STANDARD.decode(text).ok()).ok_or_else(|| failure("The desktop video could not be read."))
        })
    }

    fn close(&self) {
        if std::mem::replace(&mut *self.closed.lock(), true) {
            return;
        }
        let (link, id) = (self.link.clone(), self.id.clone());
        tokio::spawn(async move {
            let _ = link.request(json!({ "op": "videoClose", "id": id })).await;
        });
    }
}
