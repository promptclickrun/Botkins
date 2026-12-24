//! Working a device: booting, shutting down, frames and input, and the touches that must never be
//! left held. Follows `boot` to `sendLocalAction` of `simulators.mjs`.

use std::{path::Path, sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use regex::Regex;
use tokio::{sync::watch, task::JoinHandle};

use crate::{
    devices::spread,
    input::{
        DEFAULT_FRAME_QUALITY, DEFAULT_FRAME_WIDTH, HID_SHIFT, LOCAL_HOST, MAX_FRAME_BYTES, clamp, clean_id, clean_platform, hid_usage, image_dimensions,
        is_uuid, pixel, validate_input,
    },
    sim::{Hid, Motion, Simulators},
    system::Run,
};

const ENV_PROBE_TTL_MS: i64 = 30_000;
const TOUCH_IDLE: Duration = Duration::from_secs(10);

type Job = Box<dyn FnOnce() -> BoxFuture<Result<Value>> + Send>;

/// One piece of input waiting for a device's turn.
pub(crate) struct QueueItem {
    job: Mutex<Option<Job>>,
    move_id: Mutex<Option<String>>,
    result: watch::Sender<Option<Result<Value>>>,
}

/// A finger that is down on a device.
pub(crate) struct Contact {
    platform: String,
    dims: (f64, f64),
    cancel: Option<bool>,
    held: Mutex<Held>,
}

struct Held {
    action: Value,
    /// Counts the moves, so that a timer knows whether a later move came.
    seq: u64,
    timer: Option<JoinHandle<()>>,
}

static MOTION: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"(?:\A|[\n\r\u{2028}\u{2029}])[ \t]*(motionevent(?-u:\b)[^\r\n]*)").expect("a fixed pattern"));
static SIZE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
    Regex::new(r"(?:Physical|Override) size:[\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*([0-9]+)x([0-9]+)")
        .expect("a fixed pattern")
});
static BOOTED: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"(?i)Unable to boot device in current state: Booted").expect("a fixed pattern"));
static SHUTDOWN: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"(?i)Unable to shutdown device in current state: Shutdown").expect("a fixed pattern"));
static TOUCH_FAILED: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"(?i)error:|unknown command|invalid arguments").expect("a fixed pattern"));

fn word(text: &str, word: &str) -> bool {
    Regex::new(&format!(r"(?i)(?-u:\b){word}(?-u:\b)")).is_ok_and(|pattern| pattern.is_match(text))
}

/// `stderr.trim() || fallback`.
fn or_said(text: &str, fallback: &str) -> Error {
    let text = js::trim(text);
    Error::new(if text.is_empty() { fallback } else { text })
}

fn ok_with(host: &str, id: &str, platform: &str, state: &str) -> Value {
    json!({"ok": true, "hostId": host, "deviceId": id, "platform": platform, "state": state})
}

/// What a field of call options holds, when it is an object that has it.
fn field<'a>(options: &'a Value, key: &str) -> Option<&'a Value> {
    options.as_object().and_then(|map| map.get(key))
}

/// `Number.parseInt(text, 10) || 0`.
fn parse_int(text: &str) -> i64 {
    let text = js::trim(text);
    let (sign, digits) = match text.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, text.strip_prefix('+').unwrap_or(text)),
    };
    let end = digits.find(|c: char| !c.is_ascii_digit()).unwrap_or(digits.len());
    digits[..end].parse::<i64>().map_or(0, |n| n * sign)
}

impl Simulators {
    /// The device's platform when a call did not say: by its id, else by looking.
    pub(crate) async fn infer_local_platform(self: &Arc<Self>, id: &str) -> String {
        if id.starts_with("emulator-") {
            return "android".into();
        }
        if is_uuid(id) {
            return "ios".into();
        }
        let found = self
            .list_local()
            .await
            .ok()
            .and_then(|devices| devices.iter().find(|d| d.text("id") == Some(id)).and_then(|d| d.text("platform").map(str::to_owned)));
        found.unwrap_or_else(|| if self.is_mac() { "ios" } else { "android" }.into())
    }

    fn remote_answer(remote: Value, host: &str) -> Value {
        if remote.is_object() { spread(&remote, &[("hostId", json!(host))]) } else { remote }
    }

    /// `simulators.boot`.
    pub async fn boot(self: &Arc<Self>, options: &Value) -> Result<Value> {
        self.require_enabled()?;
        let target = self.resolve_execution_target(options.at("hostId"), options.at("deviceId"), options.at("platform")).await?;
        let (id, plat) = (target.device_id.clone(), target.platform.clone());
        if target.host_id != LOCAL_HOST {
            let mut payload = Map::new();
            payload.insert("deviceId".into(), json!(id));
            if let Some(plat) = &plat {
                payload.insert("platform".into(), json!(plat));
            }
            let remote = self.forward_to_node(&target.host_id, "boot", Value::Object(payload)).await?;
            return Ok(Self::remote_answer(remote, &target.host_id));
        }
        let mut body = json!({"id": id, "udid": id});
        if let Some(plat) = &plat {
            body.put("platform", plat.as_str());
        }
        if let Ok(Some(reply)) = self.hub_fetch("/api/devices/boot", "POST", Some(body), Duration::from_secs(45)).await
            && reply.ok()
        {
            if plat.as_deref() == Some("ios") {
                let _ = self.hub_fetch("/vendor/serve-sim/grid/api/start", "POST", Some(json!({"udid": id})), Duration::from_secs(15)).await;
            }
            return Ok(ok_with(LOCAL_HOST, &id, plat.as_deref().unwrap_or("ios"), "booted"));
        }
        let resolved = match plat {
            Some(plat) => plat,
            None => self.infer_local_platform(&id).await,
        };
        if resolved == "ios" {
            if !self.is_mac() {
                return Err(Error::new("iOS Simulators require macOS (pair a Mac Node Host to run iOS simulators)."));
            }
            let result = self.exec("xcrun", &["simctl", "boot", &id], Run::within(30_000)).await;
            if result.code != 0 && !BOOTED.is_match(&result.stderr) {
                return Err(or_said(&result.stderr, "Could not boot iOS simulator."));
            }
            return Ok(ok_with(LOCAL_HOST, &id, "ios", "booted"));
        }
        if resolved == "android" {
            let adb = self.android_binary("adb");
            let listed = self.exec(&adb, &["devices", "-l"], Run::within(6000)).await;
            if crate::input::parse_adb_devices(&listed.text()).iter().any(|d| d.text("id") == Some(id.as_str()) && d.text("state") == Some("booted")) {
                return Ok(ok_with(LOCAL_HOST, &id, "android", "booted"));
            }
            let emulator = self.android_binary("emulator");
            self.options.programs.spawn_detached(&emulator, &["-avd".into(), id.clone(), "-no-snapshot-save".into(), "-no-boot-anim".into()])?;
            return Ok(ok_with(LOCAL_HOST, &id, "android", "booting"));
        }
        Err(Error::new("Could not determine platform for simulator."))
    }

    /// `simulators.shutdown`.
    pub async fn shutdown(self: &Arc<Self>, options: &Value) -> Result<Value> {
        self.require_enabled()?;
        let target = self.resolve_execution_target(options.at("hostId"), options.at("deviceId"), options.at("platform")).await?;
        let (id, plat) = (target.device_id.clone(), target.platform.clone());
        if target.host_id != LOCAL_HOST {
            let mut payload = Map::new();
            payload.insert("deviceId".into(), json!(id));
            if let Some(plat) = &plat {
                payload.insert("platform".into(), json!(plat));
            }
            let remote = self.forward_to_node(&target.host_id, "shutdown", Value::Object(payload)).await?;
            return Ok(Self::remote_answer(remote, &target.host_id));
        }
        let resolved = match plat {
            Some(plat) => plat,
            None => self.infer_local_platform(&id).await,
        };
        self.release_touches(Some(&id)).await;
        {
            let mut inner = self.inner.lock();
            inner.hids.remove(&id);
            inner.android_motion.remove(&id);
            inner.last_dimensions.remove(&id);
        }
        let endpoint = if resolved == "ios" { "/vendor/serve-sim/grid/api/shutdown" } else { "/api/devices/shutdown" };
        let body = json!({"id": id, "udid": id, "platform": resolved});
        if let Ok(Some(reply)) = self.hub_fetch(endpoint, "POST", Some(body), Duration::from_secs(20)).await
            && reply.ok()
        {
            return Ok(ok_with(LOCAL_HOST, &id, &resolved, "shutdown"));
        }
        if resolved == "ios" {
            if !self.is_mac() {
                return Err(Error::new("iOS Simulators require macOS."));
            }
            let result = self.exec("xcrun", &["simctl", "shutdown", &id], Run::within(20_000)).await;
            if result.code != 0 && !SHUTDOWN.is_match(&result.stderr) {
                return Err(or_said(&result.stderr, "Could not shut down iOS simulator."));
            }
            return Ok(ok_with(LOCAL_HOST, &id, "ios", "shutdown"));
        }
        if resolved == "android" {
            let adb = self.android_binary("adb");
            let result = self.exec(&adb, &["-s", &id, "emu", "kill"], Run::within(10_000)).await;
            if result.code != 0 {
                return Err(or_said(&result.stderr, "Could not shut down Android emulator."));
            }
            return Ok(ok_with(LOCAL_HOST, &id, "android", "shutdown"));
        }
        Err(Error::new("Could not determine platform for simulator."))
    }

    /// A picture as a size-bounded JPEG: `ffmpeg` when there is one, else the Mac's `sips`.
    pub async fn compress_to_jpeg(&self, picture: &[u8], max_width: f64, quality: f64) -> Option<Vec<u8>> {
        let width = js::round(clamp(max_width, 240.0, 1280.0, DEFAULT_FRAME_WIDTH));
        let quality = js::round(clamp(quality, 25.0, 90.0, DEFAULT_FRAME_QUALITY));
        if self.probe_environment(false).await.ffmpeg {
            let q = js::round(clamp(js::round(((100.0 - quality) / 75.0) * 20.0 + 2.0), 2.0, 28.0, 8.0));
            let args: Vec<String> = [
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                "pipe:0",
                "-vf",
                &format!("scale='min({},iw)':-2", js::number(width)),
                "-q:v",
                &js::number(q),
                "-f",
                "image2pipe",
                "-vcodec",
                "mjpeg",
                "pipe:1",
            ]
            .map(str::to_owned)
            .into();
            if let Some(out) = self.options.programs.filter(&self.ffmpeg_binary(), &args, picture, Duration::from_secs(6), MAX_FRAME_BYTES * 2).await {
                return Some(out);
            }
        }
        if self.is_mac() {
            let dir = self.options.env.tmp.join(format!("botkins-sim-sips-{}", &bk_base::uuid()[..8]));
            let made = self.sips(&dir, picture, width, quality).await;
            let _ = std::fs::remove_dir_all(&dir);
            return made;
        }
        None
    }

    async fn sips(&self, dir: &Path, picture: &[u8], width: f64, quality: f64) -> Option<Vec<u8>> {
        std::fs::create_dir_all(dir).ok()?;
        let (input, output) = (dir.join("in.img"), dir.join("out.jpg"));
        std::fs::write(&input, picture).ok()?;
        let (w, _) = image_dimensions(picture);
        let mut args: Vec<String> = Vec::new();
        if w == 0 || f64::from(w) > width {
            args.extend(["--resampleWidth".to_owned(), js::number(width)]);
        }
        args.extend(["-s", "format", "jpeg", "-s", "formatOptions"].map(str::to_owned));
        args.extend([js::number(quality), input.to_string_lossy().into_owned(), "--out".into(), output.to_string_lossy().into_owned()]);
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let result = self.exec("/usr/bin/sips", &refs, Run::within(6000)).await;
        if result.code == 0 && output.exists() {
            let data = std::fs::read(&output).ok()?;
            return (!data.is_empty()).then_some(data);
        }
        None
    }

    /// `simulators.frame`: one picture of the screen, within the size the link can carry.
    pub async fn frame(self: &Arc<Self>, options: &Value) -> Result<Value> {
        self.require_enabled()?;
        let target = self.resolve_execution_target(options.at("hostId"), options.at("deviceId"), options.at("platform")).await?;
        let (id, plat) = (target.device_id.clone(), target.platform.clone());
        let number = |key: &str, default: f64| field(options, key).map_or(default, js::to_number);
        let width = js::round(clamp(number("maxWidth", DEFAULT_FRAME_WIDTH), 240.0, 1280.0, DEFAULT_FRAME_WIDTH));
        let quality = js::round(clamp(number("quality", DEFAULT_FRAME_QUALITY), 25.0, 90.0, DEFAULT_FRAME_QUALITY));

        if target.host_id != LOCAL_HOST {
            let mut payload = Map::new();
            payload.insert("deviceId".into(), json!(id));
            if let Some(plat) = &plat {
                payload.insert("platform".into(), json!(plat));
            }
            payload.insert("maxWidth".into(), json::number(width));
            payload.insert("quality".into(), json::number(quality));
            let remote = self.forward_to_node(&target.host_id, "frame", Value::Object(payload)).await?;
            if !remote.is_object() {
                return Ok(remote);
            }
            let mut out = spread(&remote, &[("hostId", json!(target.host_id))]);
            if !remote.truthy("data")
                && let Some(base64) = remote.text("dataBase64")
            {
                out.put("data", base64);
            }
            return Ok(out);
        }

        let resolved = match plat {
            Some(plat) => plat,
            None => self.infer_local_platform(&id).await,
        };
        let mut raw: Vec<u8> = Vec::new();
        let (mut mime, mut source) = ("image/jpeg", "native");

        if resolved == "ios"
            && let Ok(Some(reply)) =
                self.hub_fetch(&format!("/vendor/serve-sim/helper/{}/screenshot", js::encode_component(&id)), "GET", None, Duration::from_secs(4)).await
            && reply.ok()
        {
            mime = if reply.content_type.contains("png") { "image/png" } else { "image/jpeg" };
            raw = reply.body;
            source = "hub";
        }

        if raw.is_empty() {
            if resolved == "ios" {
                if !self.is_mac() {
                    return Err(Error::new("iOS Simulators require macOS."));
                }
                // Always a file in a folder of its own: a recent `simctl` takes "-" for a file name.
                let dir = self.options.env.tmp.join(format!("botkins-sim-frame-{}", &bk_base::uuid()[..8]));
                let outcome = self.capture_ios(&dir, &id).await;
                let _ = std::fs::remove_dir_all(&dir);
                raw = outcome?;
                mime = "image/jpeg";
            } else {
                let adb = self.android_binary("adb");
                let result = self.exec(&adb, &["-s", &id, "exec-out", "screencap", "-p"], Run::within(8000).with_buffer(16 * 1024 * 1024)).await;
                if result.code != 0 || result.stdout.is_empty() {
                    return Err(or_said(&result.stderr, "Could not capture Android emulator frame."));
                }
                raw = result.stdout;
                mime = "image/png";
            }
        }

        let mut shown = raw.clone();
        let mut shown_mime = mime;
        if (shown_mime == "image/png" || shown.len() > MAX_FRAME_BYTES || width < 1000.0)
            && let Some(jpeg) = self.compress_to_jpeg(&raw, width, quality).await.filter(|jpeg| !jpeg.is_empty() && jpeg.len() < shown.len())
        {
            shown = jpeg;
            shown_mime = "image/jpeg";
        }
        if shown.len() > MAX_FRAME_BYTES
            && let Some(tighter) = self.compress_to_jpeg(&raw, width.min(540.0), 45.0).await.filter(|tighter| !tighter.is_empty())
        {
            shown = tighter;
            shown_mime = "image/jpeg";
        }
        if shown.len() > MAX_FRAME_BYTES {
            return Err(Error::new(format!("Simulator frame exceeds {MAX_FRAME_BYTES}-byte transport ceiling. Install ffmpeg for JPEG compression.")));
        }
        let original = image_dimensions(&raw);
        let dims = if shown == raw { original } else { image_dimensions(&shown) };
        if original.0 > 0 && original.1 > 0 {
            self.inner.lock().last_dimensions.insert(id.clone(), (f64::from(original.0), f64::from(original.1)));
        }
        let controls = if resolved == "android" {
            let touch = self.supports_android_touch(&id).await;
            json!({"inputMode": if touch { "touch" } else { "actions" }})
        } else {
            self.ios_controls().await
        };
        let mut out = Map::new();
        out.insert("hostId".into(), json!(LOCAL_HOST));
        out.insert("deviceId".into(), json!(id));
        out.insert("platform".into(), json!(resolved));
        if let Some(controls) = controls.as_object() {
            out.extend(controls.clone());
        }
        out.insert("mime".into(), json!(shown_mime));
        out.insert("width".into(), json!(dims.0));
        out.insert("height".into(), json!(dims.1));
        out.insert("bytes".into(), json!(shown.len()));
        out.insert("data".into(), json!(STANDARD.encode(&shown)));
        out.insert("capturedAt".into(), json!(now_ms()));
        out.insert("source".into(), json!(source));
        Ok(Value::Object(out))
    }

    async fn capture_ios(&self, dir: &Path, id: &str) -> Result<Vec<u8>> {
        std::fs::create_dir_all(dir)?;
        let path = dir.join("frame.jpg");
        let path_text = path.to_string_lossy().into_owned();
        let result = self.exec("xcrun", &["simctl", "io", id, "screenshot", "--type=jpeg", &path_text], Run::within(8000)).await;
        if result.code != 0 || !path.exists() {
            return Err(or_said(&result.stderr, "Could not capture iOS simulator frame."));
        }
        let data = std::fs::read(&path)?;
        if data.is_empty() {
            return Err(or_said(&result.stderr, "Could not capture iOS simulator frame."));
        }
        Ok(data)
    }

    /// How an iOS Simulator is controlled from here: by touch, by actions, or not.
    pub async fn ios_controls(&self) -> Value {
        if self.sim_native().await.is_some() {
            return json!({"inputMode": "touch"});
        }
        let tools = self.toolchain().await;
        if tools.agent_device_bin.is_some() {
            return json!({"inputMode": "actions"});
        }
        if tools.installing {
            return json!({"inputMode": "preparing"});
        }
        let native_error = self.inner.lock().native_error.clone();
        let error = [native_error, tools.error.unwrap_or_default()].into_iter().find(|text| !text.is_empty());
        json!({"inputMode": "unavailable", "inputError": error.unwrap_or_else(|| "Install simulator tools in Settings › Bot access on the Mac running this simulator.".into())})
    }

    async fn supports_android_touch(&self, id: &str) -> bool {
        if let Some(cached) = self.inner.lock().android_motion.get(id).filter(|cached| now_ms() - cached.at < ENV_PROBE_TTL_MS) {
            return cached.supported;
        }
        // Older Android versions print usage to stderr and exit nonzero with no arguments.
        let adb = self.android_binary("adb");
        let result = self.exec(&adb, &["-s", id, "shell", "input"], Run::within(4000)).await;
        // Android 36 mentions the MotionEvent class in its preamble before listing the command.
        let all = format!("{}\n{}", result.text(), result.stderr);
        let usage = MOTION.captures(&all).and_then(|found| found.get(1)).map_or("", |found| found.as_str());
        let supported = word(usage, "DOWN") && word(usage, "MOVE") && word(usage, "UP");
        self.inner.lock().android_motion.insert(id.to_owned(), Motion { at: now_ms(), supported, cancel: word(usage, "CANCEL") });
        supported
    }

    async fn android_dimensions(&self, id: &str) -> Result<(f64, f64)> {
        if let Some(dims) = self.inner.lock().last_dimensions.get(id) {
            return Ok(*dims);
        }
        let adb = self.android_binary("adb");
        let result = self.exec(&adb, &["-s", id, "shell", "wm", "size"], Run::within(4000)).await;
        let text = result.text();
        let size = SIZE.captures_iter(&text).last().map(|found| (js::parse_number(&found[1]), js::parse_number(&found[2])));
        match size {
            Some((width, height)) if result.code == 0 && width != 0.0 && height != 0.0 => Ok((width, height)),
            _ => Err(Error::new("Could not determine Android screen size. Open a simulator frame first.")),
        }
    }

    /// The screen in points, turned the way the picture is.
    async fn ios_point_dimensions(&self, id: &str, dims: (f64, f64)) -> Result<(f64, f64)> {
        let known = self.inner.lock().ios_points.get(id).copied();
        let size = match known {
            Some(size) => size,
            None => {
                // XCTest uses points. Recent Xcode versions omit screen dimensions from the device type plist.
                // All three are asked at once, as the JavaScript does, so each is in the record even when the first fails.
                let results = futures_util::future::join_all(["WIDTH", "HEIGHT", "SCALE"].map(|key| async move {
                    let name = format!("SIMULATOR_MAINSCREEN_{key}");
                    self.exec("xcrun", &["simctl", "getenv", id, &name], Run::within(4000)).await
                }))
                .await;
                let mut values = [0.0; 3];
                for (slot, result) in values.iter_mut().zip(&results) {
                    if result.code != 0 {
                        return Err(or_said(&result.stderr, "Could not read iOS simulator screen dimensions."));
                    }
                    *slot = js::parse_number(&result.text());
                }
                let size = (values[0] / values[2], values[1] / values[2]);
                if ![size.0, size.1].iter().all(|v| v.is_finite() && *v >= 1.0) {
                    return Err(Error::new("Invalid iOS simulator screen dimensions."));
                }
                self.inner.lock().ios_points.insert(id.to_owned(), size);
                size
            }
        };
        Ok(if (dims.0 > dims.1) == (size.0 > size.1) { size } else { (size.1, size.0) })
    }

    // ---- the queue of input of one device -------------------------------------------------------

    /// Runs `job` when everything queued before it for this device ended. A move of the same gesture
    /// that still waits is replaced by this one, and both callers get its answer.
    pub(crate) async fn queue_input(self: &Arc<Self>, id: &str, job: Job, move_id: Option<String>) -> Result<Value> {
        let joined = {
            let mut inner = self.inner.lock();
            let tail = inner.queues.get(id).cloned();
            match (&move_id, &tail) {
                (Some(wanted), Some(tail)) if tail.move_id.lock().as_ref() == Some(wanted) => {
                    *tail.job.lock() = Some(job);
                    Err(tail.result.subscribe())
                }
                _ => {
                    let (result, _) = watch::channel(None);
                    let item = Arc::new(QueueItem { job: Mutex::new(Some(job)), move_id: Mutex::new(move_id), result });
                    inner.queues.insert(id.to_owned(), item.clone());
                    Ok((item, tail))
                }
            }
        };
        let (item, previous) = match joined {
            Ok(made) => made,
            Err(waiting) => return Self::await_result(waiting).await,
        };
        let waiting = item.result.subscribe();
        let (me, id, running) = (self.clone(), id.to_owned(), item.clone());
        tokio::spawn(async move {
            if let Some(previous) = previous {
                let _ = Self::await_result(previous.result.subscribe()).await;
            }
            *running.move_id.lock() = None;
            let job = running.job.lock().take();
            let outcome = match job {
                Some(job) => job().await,
                None => Ok(Value::Null),
            };
            {
                let mut inner = me.inner.lock();
                if inner.queues.get(&id).is_some_and(|tail| Arc::ptr_eq(tail, &running)) {
                    inner.queues.remove(&id);
                }
            }
            running.result.send_replace(Some(outcome));
        });
        Self::await_result(waiting).await
    }

    async fn await_result(mut waiting: watch::Receiver<Option<Result<Value>>>) -> Result<Value> {
        match waiting.wait_for(Option::is_some).await {
            Ok(held) => held.clone().unwrap_or(Ok(Value::Null)),
            Err(_) => Err(Error::system("simulator input ended without an answer")),
        }
    }

    // ---- touches ----------------------------------------------------------------------------------

    async fn send_touch(&self, id: &str, contact: &Contact, action: &Value) -> Result<()> {
        if contact.platform == "ios" {
            if !self.send_ios_native_input(id, action, contact.dims).await? {
                return Err(Error::new("iOS touch requires native simulator input."));
            }
            return Ok(());
        }
        let event = match action.text("phase") {
            Some("begin") => "DOWN",
            Some("move") => "MOVE",
            Some("end") => "UP",
            _ if contact.cancel == Some(true) => "CANCEL",
            _ => "UP",
        };
        let (x, y) = (pixel(action.number("x").unwrap_or(0.0), contact.dims.0), pixel(action.number("y").unwrap_or(0.0), contact.dims.1));
        let adb = self.android_binary("adb");
        let result = self.exec(&adb, &["-s", id, "shell", "input", "motionevent", event, &x, &y], Run::within(4000)).await;
        if result.code != 0 || TOUCH_FAILED.is_match(&format!("{}\n{}", result.text(), result.stderr)) {
            let said = if js::trim(&result.stderr).is_empty() { js::trim(&result.text()).to_owned() } else { js::trim(&result.stderr).to_owned() };
            return Err(Error::new(if said.is_empty() { "Android touch failed." } else { &said }));
        }
        Ok(())
    }

    /// Lifts a finger that is down, unless another one took its place.
    pub(crate) async fn cancel_touch(&self, id: &str, contact: Option<Arc<Contact>>) {
        let contact = {
            let mut inner = self.inner.lock();
            let current = inner.touches.get(id).cloned();
            let contact = contact.or(current.clone());
            let Some(contact) = contact else { return };
            if !current.is_some_and(|current| Arc::ptr_eq(&current, &contact)) {
                return;
            }
            inner.touches.remove(id);
            contact
        };
        let (action, timer) = {
            let mut held = contact.held.lock();
            (held.action.clone(), held.timer.take())
        };
        if let Some(timer) = timer {
            timer.abort();
        }
        let cancelled = spread(&action, &[("phase", json!("cancel"))]);
        if let Err(error) = self.send_touch(id, &contact, &cancelled).await {
            self.inner.lock().hids.remove(id);
            tracing::warn!("Could not release simulator touch: {}", error.message());
        }
    }

    /// Lifts every finger that is down, or only the ones on one device. Each waits its turn in the queue.
    pub async fn release_touches(self: &Arc<Self>, device: Option<&str>) {
        let ids: Vec<String> = match device {
            Some(id) => vec![id.to_owned()],
            None => {
                let inner = self.inner.lock();
                let mut ids: Vec<String> = inner.touches.keys().cloned().collect();
                ids.extend(inner.queues.keys().filter(|id| !inner.touches.contains_key(*id)).cloned());
                ids
            }
        };
        futures_util::future::join_all(ids.into_iter().map(|id| {
            let me = self.clone();
            async move {
                let (lift, device) = (me.clone(), id.clone());
                let _ = me
                    .queue_input(
                        &id,
                        Box::new(move || {
                            Box::pin(async move {
                                lift.cancel_touch(&device, None).await;
                                Ok(Value::Null)
                            })
                        }),
                        None,
                    )
                    .await;
            }
        }))
        .await;
    }

    async fn handle_touch(self: &Arc<Self>, id: &str, platform: &str, action: &Value) -> Result<Value> {
        let gesture = action.text("gestureId").unwrap_or_default().to_owned();
        let phase = action.text("phase").unwrap_or_default().to_owned();
        let current = self.inner.lock().touches.get(id).cloned();
        let contact = if phase == "begin" {
            if current.as_ref().is_some_and(|contact| contact.held.lock().action.text("gestureId") == Some(gesture.as_str())) {
                return Err(Error::new("Touch gesture already started."));
            }
            if platform == "android" && !self.supports_android_touch(id).await {
                return Err(Error::new("This Android device does not support touch events."));
            }
            if platform == "ios" && self.sim_native().await.is_none() {
                return Err(Error::new("iOS touch requires native simulator input."));
            }
            let dims = if platform == "android" {
                self.android_dimensions(id).await?
            } else {
                self.inner.lock().last_dimensions.get(id).copied().unwrap_or((390.0, 844.0))
            };
            if current.is_some() {
                self.cancel_touch(id, current).await;
            }
            let cancel = self.inner.lock().android_motion.get(id).map(|motion| motion.cancel);
            let contact =
                Arc::new(Contact { platform: platform.to_owned(), dims, cancel, held: Mutex::new(Held { action: action.clone(), seq: 0, timer: None }) });
            self.inner.lock().touches.insert(id.to_owned(), contact.clone());
            contact
        } else {
            match current {
                Some(contact) if contact.held.lock().action.text("gestureId") == Some(gesture.as_str()) && contact.platform == platform => contact,
                _ => return Err(Error::new("Touch gesture is no longer active.")),
            }
        };
        if let Some(timer) = contact.held.lock().timer.take() {
            timer.abort();
        }
        if let Err(error) = self.send_touch(id, &contact, action).await {
            self.cancel_touch(id, Some(contact)).await;
            self.inner.lock().hids.remove(id);
            return Err(error);
        }
        if phase == "end" || phase == "cancel" {
            self.inner.lock().touches.remove(id);
        } else {
            let seq = {
                let mut held = contact.held.lock();
                held.action = action.clone();
                held.seq += 1;
                held.seq
            };
            let (me, device, held) = (self.clone(), id.to_owned(), contact.clone());
            let timer = tokio::spawn(async move {
                tokio::time::sleep(TOUCH_IDLE).await;
                let (lift, device_id, expected) = (me.clone(), device.clone(), held);
                let _ = me
                    .queue_input(
                        &device,
                        Box::new(move || {
                            Box::pin(async move {
                                if expected.held.lock().seq == seq {
                                    lift.cancel_touch(&device_id, Some(expected)).await;
                                }
                                Ok(Value::Null)
                            })
                        }),
                        None,
                    )
                    .await;
            });
            contact.held.lock().timer = Some(timer);
        }
        Ok(json!({"ok": true, "hostId": LOCAL_HOST, "deviceId": id, "action": action}))
    }

    // ---- input ---------------------------------------------------------------------------------------

    /// `simulators.input`: a touch, tap, swipe, text or hardware key, checked first and sent in order.
    pub async fn input(self: &Arc<Self>, options: &Value) -> Result<Value> {
        self.require_enabled()?;
        // What can be refused without running anything is refused first.
        clean_id(options.at("deviceId"), "deviceId")?;
        clean_platform(options.at("platform"))?;
        let clean = validate_input(options.at("action"))?;
        let target = self.resolve_execution_target(options.at("hostId"), options.at("deviceId"), options.at("platform")).await?;
        let (id, plat) = (target.device_id.clone(), target.platform.clone());

        if target.host_id != LOCAL_HOST {
            let mut payload = Map::new();
            payload.insert("deviceId".into(), json!(id));
            if let Some(plat) = &plat {
                payload.insert("platform".into(), json!(plat));
            }
            payload.insert("input".into(), clean);
            let remote = self.forward_to_node(&target.host_id, "input", Value::Object(payload)).await?;
            return Ok(Self::remote_answer(remote, &target.host_id));
        }
        let is_move = clean.text("type") == Some("touch") && clean.text("phase") == Some("move");
        let move_id = is_move.then(|| format!("{}:{}", plat.as_deref().unwrap_or("undefined"), clean.text("gestureId").unwrap_or_default()));
        let (me, device) = (self.clone(), id.clone());
        self.queue_input(
            &id,
            Box::new(move || {
                Box::pin(async move {
                    let resolved = match plat {
                        Some(plat) => plat,
                        None => me.infer_local_platform(&device).await,
                    };
                    let closing = me.ws.upgrade().is_none_or(|ws| ws.is_closing());
                    if !me.enabled() || closing {
                        return Err(Error::new("Simulator controls are off."));
                    }
                    if clean.text("type") == Some("touch") {
                        return me.handle_touch(&device, &resolved, &clean).await;
                    }
                    me.cancel_touch(&device, None).await;
                    me.send_local_action(&device, &resolved, &clean).await
                })
            }),
            move_id,
        )
        .await
    }

    /// Works a simulator through the native helper. False when there is none, or no action for it.
    async fn send_ios_native_input(&self, id: &str, action: &Value, dims: (f64, f64)) -> Result<bool> {
        let Some(native) = self.sim_native().await else { return Ok(false) };
        let existing = self.inner.lock().hids.get(id).cloned();
        let entry = match existing {
            Some(entry) => entry,
            None => {
                let hid = native.open(id)?;
                hid.set_screen(0).await?;
                let entry = Arc::new(Hid { hid, orientation: Mutex::new(1) });
                self.inner.lock().hids.insert(id.to_owned(), entry.clone());
                entry
            }
        };
        let width = if dims.0 != 0.0 { dims.0 } else { 390.0 };
        let height = if dims.1 != 0.0 { dims.1 } else { 844.0 };
        let kind = action.text("type").unwrap_or_default().to_owned();
        let outcome = self.native_action(&native, &entry, id, action, &kind, width, height).await;
        if outcome.is_err() && kind != "touch" {
            self.inner.lock().hids.remove(id);
        }
        outcome
    }

    async fn swipe(hid: &dyn crate::system::SimHid, from: (f64, f64), to: (f64, f64), ms: f64, size: (f64, f64)) -> Result<()> {
        let steps = 4f64.max(20f64.min(js::round(ms / 25.0)));
        let delay = Duration::from_millis(8f64.max(js::round(ms / steps)) as u64);
        hid.touch("begin", from.0, from.1, size.0, size.1, 0).await?;
        let mut step = 1.0;
        while step < steps {
            tokio::time::sleep(delay).await;
            let t = step / steps;
            hid.touch("move", from.0 + (to.0 - from.0) * t, from.1 + (to.1 - from.1) * t, size.0, size.1, 0).await?;
            step += 1.0;
        }
        tokio::time::sleep(delay).await;
        hid.touch("end", to.0, to.1, size.0, size.1, 0).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn native_action(
        &self,
        native: &Arc<dyn crate::system::SimNative>,
        entry: &Hid,
        id: &str,
        action: &Value,
        kind: &str,
        width: f64,
        height: f64,
    ) -> Result<bool> {
        let hid = &*entry.hid;
        let size = (width, height);
        let n = |key: &str| action.number(key).unwrap_or(0.0);
        match kind {
            "touch" => {
                let phase = action.text("phase").unwrap_or_default();
                hid.touch(if phase == "cancel" { "end" } else { phase }, n("x"), n("y"), width, height, 0).await?;
            }
            "tap" => {
                hid.touch("begin", n("x"), n("y"), width, height, 0).await?;
                tokio::time::sleep(Duration::from_millis(40)).await;
                hid.touch("end", n("x"), n("y"), width, height, 0).await?;
            }
            "swipe" => Self::swipe(hid, (n("x1"), n("y1")), (n("x2"), n("y2")), n("durationMs"), size).await?,
            "text" => {
                for c in action.text("text").unwrap_or_default().chars() {
                    let mapped = if c.is_ascii_uppercase() { hid_usage(c.to_ascii_lowercase()).map(|(usage, _)| (usage, true)) } else { hid_usage(c) };
                    match mapped {
                        Some((usage, shifted)) => {
                            if shifted {
                                hid.key("down", HID_SHIFT).await?;
                            }
                            hid.key("down", usage).await?;
                            hid.key("up", usage).await?;
                            if shifted {
                                hid.key("up", HID_SHIFT).await?;
                            }
                        }
                        None => {
                            if let Some(typed) = native.type_character(id, &c.to_string()).await {
                                typed?;
                            }
                        }
                    }
                }
            }
            "key" => match action.text("key").unwrap_or_default() {
                "home" => hid.button("home").await?,
                "lock" | "power" => hid.button("lock").await?,
                "volume_up" => hid.button_hid(0x0c, 0xe9, "press").await?,
                "volume_down" => hid.button_hid(0x0c, 0xea, "press").await?,
                "enter" => {
                    hid.key("down", 0x28).await?;
                    hid.key("up", 0x28).await?;
                }
                "backspace" => {
                    hid.key("down", 0x2a).await?;
                    hid.key("up", 0x2a).await?;
                }
                "back" => Self::swipe(hid, (0.02, 0.5), (0.65, 0.5), 220.0, size).await?,
                "recents" => Self::swipe(hid, (0.5, 0.99), (0.5, 0.55), 350.0, size).await?,
                "rotate" => {
                    let next = if *entry.orientation.lock() == 1 { 3 } else { 1 };
                    hid.orientation(next).await?;
                    *entry.orientation.lock() = next;
                }
                _ => return Ok(false),
            },
            _ => return Ok(false),
        }
        Ok(true)
    }

    async fn send_local_action(self: &Arc<Self>, id: &str, platform: &str, action: &Value) -> Result<Value> {
        let kind = action.text("type").unwrap_or_default();
        let pointer = kind == "tap" || kind == "swipe";
        let dims = self.inner.lock().last_dimensions.get(id).copied().unwrap_or((390.0, 844.0));
        let done = || json!({"ok": true, "hostId": LOCAL_HOST, "deviceId": id, "action": action});
        let n = |key: &str| action.number(key).unwrap_or(0.0);

        if platform == "android" {
            let adb = self.android_binary("adb");
            let screen = if pointer { Some(self.android_dimensions(id).await?) } else { None };
            let screen = screen.unwrap_or((0.0, 0.0));
            match kind {
                "tap" => {
                    let (x, y) = (pixel(n("x"), screen.0), pixel(n("y"), screen.1));
                    let result = self.exec(&adb, &["-s", id, "shell", "input", "tap", &x, &y], Run::within(6000)).await;
                    if result.code != 0 {
                        return Err(or_said(&result.stderr, "Android tap failed."));
                    }
                    return Ok(done());
                }
                "swipe" => {
                    let (x1, y1, x2, y2) = (pixel(n("x1"), screen.0), pixel(n("y1"), screen.1), pixel(n("x2"), screen.0), pixel(n("y2"), screen.1));
                    let duration = js::number(n("durationMs"));
                    let result = self.exec(&adb, &["-s", id, "shell", "input", "swipe", &x1, &y1, &x2, &y2, &duration], Run::within(8000)).await;
                    if result.code != 0 {
                        return Err(or_said(&result.stderr, "Android swipe failed."));
                    }
                    return Ok(done());
                }
                "text" => {
                    // Spaces and shell characters are escaped for `adb shell input text`.
                    let mut escaped = String::new();
                    for c in action.text("text").unwrap_or_default().chars() {
                        if "\"'\\`$()&|;<>?*[]#~! ".contains(c) {
                            escaped.push('\\');
                        }
                        escaped.push(c);
                    }
                    let result = self.exec(&adb, &["-s", id, "shell", "input", "text", &escaped], Run::within(6000)).await;
                    if result.code != 0 {
                        return Err(or_said(&result.stderr, "Android text input failed."));
                    }
                    return Ok(done());
                }
                "key" => {
                    let key = action.text("key").unwrap_or_default();
                    if key == "rotate" {
                        self.exec(&adb, &["-s", id, "shell", "settings", "put", "system", "accelerometer_rotation", "0"], Run::within(4000)).await;
                        let current = self.exec(&adb, &["-s", id, "shell", "settings", "get", "system", "user_rotation"], Run::within(4000)).await;
                        let next = if parse_int(&current.text()) == 0 { "1" } else { "0" };
                        self.exec(&adb, &["-s", id, "shell", "settings", "put", "system", "user_rotation", next], Run::within(4000)).await;
                        return Ok(done());
                    }
                    let code = match key {
                        "home" => "KEYCODE_HOME",
                        "back" => "KEYCODE_BACK",
                        "recents" => "KEYCODE_APP_SWITCH",
                        "power" | "lock" => "KEYCODE_POWER",
                        "volume_up" => "KEYCODE_VOLUME_UP",
                        "volume_down" => "KEYCODE_VOLUME_DOWN",
                        "enter" => "KEYCODE_ENTER",
                        _ => "KEYCODE_DEL",
                    };
                    let result = self.exec(&adb, &["-s", id, "shell", "input", "keyevent", code], Run::within(6000)).await;
                    if result.code != 0 {
                        return Err(or_said(&result.stderr, "Android key event failed."));
                    }
                    return Ok(done());
                }
                _ => {}
            }
        }

        // The native helper first, with no daemon. A partial swipe or text entry is never replayed by another backend.
        match self.send_ios_native_input(id, action, dims).await {
            Ok(true) => return Ok(done()),
            Ok(false) => {}
            Err(error) => {
                self.inner.lock().hids.remove(id);
                return Err(error);
            }
        }

        // The agent-device program, when it is installed.
        let tools = self.toolchain().await;
        if let Some(agent) = &tools.agent_device_bin {
            let points = if pointer { Some(self.ios_point_dimensions(id, dims).await?) } else { None };
            let mut args: Option<Vec<String>> = None;
            let udid = ["--udid".to_owned(), id.to_owned()];
            if let (Some(points), "tap") = (points, kind) {
                args = Some([udid.to_vec(), vec!["press".into(), pixel(n("x"), points.0), pixel(n("y"), points.1)]].concat());
            } else if let (Some(points), "swipe") = (points, kind) {
                args = Some(
                    [
                        udid.to_vec(),
                        vec!["swipe".into(), pixel(n("x1"), points.0), pixel(n("y1"), points.1), pixel(n("x2"), points.0), pixel(n("y2"), points.1)],
                    ]
                    .concat(),
                );
            } else if kind == "text" {
                args = Some([udid.to_vec(), vec!["type".into(), action.text("text").unwrap_or_default().into()]].concat());
            } else if kind == "key" {
                let mapped = match action.text("key").unwrap_or_default() {
                    "home" => Some("home"),
                    "back" => Some("back"),
                    "recents" => Some("app-switcher"),
                    "enter" => Some("enter"),
                    "backspace" => Some("backspace"),
                    _ => None,
                };
                args = mapped.map(|mapped| [udid.to_vec(), vec![mapped.to_owned()]].concat());
            }
            if let Some(args) = args {
                let refs: Vec<&str> = args.iter().map(String::as_str).collect();
                let result = self.exec(&agent.to_string_lossy(), &refs, Run::within(10_000).with_env(self.mac_env())).await;
                if result.code == 0 {
                    return Ok(done());
                }
                return Err(Error::new(if result.missing {
                    "Simulator input tools are missing on the Mac."
                } else {
                    "The Mac could not send input to this simulator. Check the simulator and try again."
                }));
            }
        }

        // The hub's own input endpoint, when it has one.
        if let Ok(Some(reply)) =
            self.hub_fetch(&format!("/vendor/serve-sim/helper/{}/input", js::encode_component(id)), "POST", Some(action.clone()), Duration::from_secs(6)).await
            && reply.ok()
        {
            return Ok(done());
        }
        let message = self.ios_controls().await.text("inputError").map(str::to_owned);
        Err(Error::new(message.unwrap_or_else(|| "This simulator does not support that control.".into())))
    }
}
