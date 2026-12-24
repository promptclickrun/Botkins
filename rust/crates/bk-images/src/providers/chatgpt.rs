//! Pictures on the person's ChatGPT / Codex subscription, with no API key, through the Codex CLI
//! Botkins already runs for the Codex provider (`images/chatgpt.mjs`). Botkins never holds the
//! subscription's tokens: the Codex CLI keeps and refreshes its own sign-in, and this asks its
//! app server for a picture the way the Codex app does.
//!
//! The app server has no call that makes a picture by itself: a picture comes from a turn in which
//! the model calls Codex's image tool. The turn's thread item is
//! `{ type: "imageGeneration", status, failure, savedPath?, result? }`; `result` is the picture in
//! base64 and `savedPath` the file Codex wrote. `failure` is `{ type: "usageLimitExceeded", resetsAt }`
//! when the plan's limit is reached. What is inferred: that the model calls the tool when told to in
//! its instructions (a turn that ends with no picture is a failure with the model's own words), and
//! that a refusal reads as safety or policy words in its reply.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{Json, Value, js, json};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::sync::{Notify, broadcast};

use super::{Ctx, Picture, Req};
use crate::{
    common::{MAX_IMAGE_BYTES, aspect_or, clean_detail, from_base64, sounds_refused},
    error::{ImageError, Kind},
};

const RULES: &str = "You make pictures. For every message, call the image generation tool (image_gen.imagegen) exactly once, with the person's description as the prompt, word for word, and the shape asked for. When pictures are attached, pass their paths as referenced_image_paths. Never ask a question and never answer in text instead. If the tool fails, say why in one short sentence.";
const COULDNT: &str = "Codex couldn't make the picture.";
const START: Duration = Duration::from_secs(30);
const WHOLE: Duration = Duration::from_secs(6 * 60);

fn shape(aspect: &str) -> &'static str {
    match aspect {
        "3:2" => "landscape (3:2)",
        "2:3" => "portrait (2:3)",
        "16:9" => "wide landscape (16:9)",
        "9:16" => "tall portrait (9:16)",
        _ => "square (1:1)",
    }
}

/// Every Codex feature off but the image tool: the thread only makes pictures.
fn features() -> Value {
    json!({
        "shell_tool": false, "unified_exec": false, "apply_patch_freeform": false, "apps": false, "plugins": false, "hooks": false, "codex_hooks": false,
        "multi_agent": false, "js_repl": false, "browser_use": false, "computer_use": false, "image_generation": true, "memories": false,
        "memory_tool": false, "view_image": false, "code_mode": false, "web_search": false, "standalone_web_search": false, "collab": false,
        "multi_agent_v2": false, "goals": false, "tool_search": false, "tool_suggest": false,
    })
}

/// Why a request to the app server got no result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RpcFailure {
    pub message: String,
}

/// A peer of `codex app-server`: JSON-RPC, one message to a line. `bk_plans::rpc::Rpc` is one.
pub trait AppServer: Send + Sync {
    fn request(&self, method: &str, params: Value, timeout: Duration) -> BoxFuture<Result<Value, RpcFailure>>;
    /// A notification with no parameters.
    fn notify(&self, method: &str) -> BoxFuture<()>;
    /// What the server tells, from now on.
    fn notifications(&self) -> broadcast::Receiver<(String, Value)>;
    fn close(&self) -> BoxFuture<()>;
}

/// The person's ChatGPT plan, through Codex.
pub trait Codex: Send + Sync {
    /// Whether Codex is installed and signed in to a ChatGPT plan (an API key there isn't a subscription).
    fn signed_in(&self) -> BoxFuture<bool>;
    /// Starts `codex app-server`.
    fn connect(&self) -> BoxFuture<Result<Arc<dyn AppServer>, ImageError>>;
}

/// What a turn of the app server has told so far.
#[derive(Debug, Default)]
struct Turn {
    thread: Option<String>,
    id: Option<String>,
    item: Option<Value>,
    said: Vec<String>,
    done: Option<Value>,
    error: Option<Value>,
}

/// Words for the plan's limit, with when it resets when Codex says.
pub fn limit_words(failure: &Value, zone: Option<&str>) -> String {
    let at = failure.as_object().and_then(|fields| fields.get("resetsAt")).map_or(f64::NAN, js::to_number);
    let when = if at.is_finite() && at > 0.0 {
        let ms = at * if at < 1e12 { 1000.0 } else { 1.0 };
        format!(" It resets {}.", local_time(ms as i64, zone))
    } else {
        String::new()
    };
    format!("You've reached your ChatGPT plan's limit for pictures.{when}")
}

/// `new Date(ms).toLocaleString()` in English (United States): "12/21/2026, 8:41:55 PM".
fn local_time(ms: i64, zone: Option<&str>) -> String {
    let time = bk_base::time::in_zone(ms, zone);
    let hour = time.hour();
    let (clock, half) = (if hour % 12 == 0 { 12 } else { hour % 12 }, if hour < 12 { "AM" } else { "PM" });
    format!("{}/{}/{}, {clock}:{:02}:{:02}\u{202f}{half}", time.month(), time.day(), time.year(), time.minute(), time.second())
}

pub async fn chatgpt(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    let Some(codex) = ctx.codex.clone() else {
        return Err(ImageError::say(Kind::Setup, "Sign in to ChatGPT in Settings › Model providers › Codex to make pictures on your subscription."));
    };
    if !codex.signed_in().await {
        return Err(ImageError::say(Kind::Setup, "Sign in to ChatGPT in Settings › Model providers › Codex to make pictures on your subscription."));
    }
    if ctx.cancel.is_cancelled() {
        return Err(ImageError::new(Kind::Stopped));
    }
    let folder = Folder::make()?;
    let mut rpc: Option<Arc<dyn AppServer>> = None;
    let made = work(req, ctx, codex.as_ref(), &folder, &mut rpc).await;
    if let Some(rpc) = rpc {
        rpc.close().await;
    }
    drop(folder);
    made
}

/// A folder of its own for one picture, taken away afterwards.
struct Folder(PathBuf);

impl Folder {
    fn make() -> Result<Self, ImageError> {
        let path = std::env::temp_dir().join(format!("botkins-image-{}", bk_base::uuid()));
        std::fs::create_dir_all(&path).map_err(|error| ImageError::with(Kind::Provider, COULDNT, clean_detail(&error.to_string(), &[])))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700));
        }
        Ok(Self(path))
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn unreached(error: &RpcFailure) -> ImageError {
    ImageError::with(Kind::Provider, COULDNT, clean_detail(&error.message, &[]))
}

async fn work(req: &Req, ctx: &Ctx, codex: &dyn Codex, folder: &Folder, held: &mut Option<Arc<dyn AppServer>>) -> Result<Vec<Picture>, ImageError> {
    let rpc = codex.connect().await?;
    *held = Some(rpc.clone());
    let turn = Arc::new(Mutex::new(Turn::default()));
    let settled = Arc::new(Notify::new());
    let listener = tokio::spawn(listen(rpc.notifications(), turn.clone(), settled.clone(), ctx.progress.clone()));
    let made = pictures(req, ctx, &*rpc, folder, &turn, &settled).await;
    listener.abort();
    match made {
        Err(error) if error.kind == Kind::Provider && error.message == COULDNT && ctx.cancel.is_cancelled() => Err(ImageError::new(Kind::Stopped)),
        other => other,
    }
}

/// Takes the app server's notifications as they come.
async fn listen(mut notices: broadcast::Receiver<(String, Value)>, turn: Arc<Mutex<Turn>>, settled: Arc<Notify>, progress: super::Progress) {
    loop {
        let (method, params) = match notices.recv().await {
            Ok(notice) => notice,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => return,
        };
        let mut turn = turn.lock();
        if let (Some(from), Some(thread)) = (params.text("threadId").filter(|id| !id.is_empty()), turn.thread.as_deref())
            && from != thread
        {
            continue;
        }
        let item = params.at("item");
        let kind = item.text("type");
        if (method == "item/started" || method == "item/completed") && kind == Some("imageGeneration") {
            if method == "item/started" {
                progress("Making the image", None);
            } else {
                turn.item = Some(item.clone());
            }
        } else if method == "item/completed" && kind == Some("agentMessage") && item.text("text").is_some() {
            turn.said.push(item.text("text").unwrap_or_default().to_owned());
        } else if method == "error" && bk_base::json::truthy(params.at("error")) {
            turn.error = Some(params.at("error").clone());
        } else if method == "turn/completed" && (turn.id.is_none() || params.at("turn").text("id") == turn.id.as_deref()) {
            turn.done = Some(if params.at("turn").is_null() { json!({}) } else { params.at("turn").clone() });
            settled.notify_waiters();
        }
    }
}

async fn pictures(
    req: &Req,
    ctx: &Ctx,
    rpc: &dyn AppServer,
    folder: &Folder,
    turn: &Arc<Mutex<Turn>>,
    settled: &Arc<Notify>,
) -> Result<Vec<Picture>, ImageError> {
    let call = |method: &'static str, params: Value, timeout: Duration| async move { rpc.request(method, params, timeout).await };
    call(
        "initialize",
        json!({"clientInfo": {"name": "botkins-images", "title": "Botkins images", "version": "1"}, "capabilities": {"experimentalApi": true}}),
        START,
    )
    .await
    .map_err(|error| unreached(&error))?;
    rpc.notify("initialized").await;
    let config = call("config/read", json!({"includeLayers": false}), Duration::from_secs(15)).await.ok();
    let servers: Vec<String> =
        config.as_ref().and_then(|config| config.at("config").at("mcp_servers").as_object()).map(|fields| fields.keys().cloned().collect()).unwrap_or_default();
    let mcp: bk_base::Map = servers.iter().map(|server| (server.clone(), json!({"enabled": false}))).collect();
    let started = call(
        "thread/start",
        json!({
            "cwd": folder.0.to_string_lossy(),
            "ephemeral": true,
            "persistSession": false,
            "sandbox": "read-only",
            "approvalPolicy": "never",
            "baseInstructions": RULES,
            "config": {"web_search": "disabled", "mcp_servers": mcp, "features": features(), "agents": {"enabled": false}},
        }),
        START,
    )
    .await
    .map_err(|error| unreached(&error))?;
    let thread = started.at("thread").text("id").filter(|id| !id.is_empty()).map(str::to_owned);
    let Some(thread) = thread else {
        return Err(ImageError::say(Kind::Provider, "Codex didn't start."));
    };
    turn.lock().thread = Some(thread.clone());
    let mut inputs = Vec::new();
    for (index, image) in req.inputs.iter().take(5).enumerate() {
        let path = folder.0.join(format!("input-{}.{}", index + 1, image.mime.split('/').nth(1).filter(|ext| !ext.is_empty()).unwrap_or("png")));
        write_private(&path, &image.bytes).map_err(|error| ImageError::with(Kind::Provider, COULDNT, clean_detail(&error.to_string(), &[])))?;
        inputs.push(json!({"type": "localImage", "path": path.to_string_lossy()}));
    }
    let mut out = Vec::new();
    for n in 0..req.count {
        if req.count > 1 {
            (ctx.progress)(&format!("Making image {} of {}", n + 1, req.count), Some(n as f64 / req.count as f64));
        }
        *turn.lock() = Turn { thread: Some(thread.clone()), ..Turn::default() };
        let text = format!("Make this picture, {}:\n\n{}", shape(aspect_or(&req.aspect)), req.prompt);
        let mut input = vec![json!({"type": "text", "text": text, "text_elements": []})];
        input.extend(inputs.iter().cloned());
        let begun = call("turn/start", json!({"threadId": thread, "input": input}), START).await.map_err(|error| unreached(&error))?;
        turn.lock().id = begun.at("turn").text("id").map(str::to_owned).filter(|id| !id.is_empty());
        let how = wait_done(ctx, turn, settled).await;
        if let Some(kind) = how {
            let id = turn.lock().id.clone();
            let _ = call("turn/interrupt", json!({"threadId": thread, "turnId": id}), Duration::from_secs(10)).await;
            return Err(ImageError::new(kind));
        }
        out.push(picture_of_turn(turn).await?);
    }
    Ok(out)
}

/// Waits for the turn to end: nothing when it did, else why it was given up.
async fn wait_done(ctx: &Ctx, turn: &Arc<Mutex<Turn>>, settled: &Arc<Notify>) -> Option<Kind> {
    let deadline = tokio::time::sleep(ctx.timeout.unwrap_or(WHOLE));
    tokio::pin!(deadline);
    loop {
        let notified = settled.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if turn.lock().done.is_some() {
            return None;
        }
        tokio::select! {
            () = &mut notified => {}
            () = ctx.cancel.cancelled() => return Some(Kind::Stopped),
            () = &mut deadline => return Some(Kind::Timeout),
        }
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(bytes)
}

async fn picture_of_turn(turn: &Arc<Mutex<Turn>>) -> Result<Picture, ImageError> {
    let (item, said, error, done) = {
        let turn = turn.lock();
        (turn.item.clone(), turn.said.clone(), turn.error.clone(), turn.done.clone())
    };
    picture_of(item.as_ref(), &said, error.as_ref(), done.as_ref(), None).await
}

/// The picture a finished turn made, or the error it ended with.
pub async fn picture_of(item: Option<&Value>, said: &[String], error: Option<&Value>, done: Option<&Value>, zone: Option<&str>) -> Result<Picture, ImageError> {
    let null = Value::Null;
    let (item, error, done) = (item.unwrap_or(&null), error.unwrap_or(&null), done.unwrap_or(&null));
    let said = clean_detail(&said.join(" "), &[]);
    let optional = |text: &str| if text.is_empty() { String::new() } else { text.to_owned() };
    if item.text("status") == Some("completed") {
        if let Some(result) = item.filled("result") {
            return Ok(Picture { bytes: from_base64(result, MAX_IMAGE_BYTES)? });
        }
        if let Some(path) = item.filled("savedPath") {
            return Ok(Picture { bytes: tokio::fs::read(path).await.unwrap_or_default() });
        }
        return Err(ImageError::with(Kind::Invalid, Kind::Invalid.words(), "Codex finished with no picture."));
    }
    if item.at("failure").text("type") == Some("usageLimitExceeded") {
        return Err(ImageError::with(Kind::Provider, limit_words(item.at("failure"), zone), "usageLimitExceeded"));
    }
    let info = js::stringify(&if error.at("codexErrorInfo").is_null() { Value::from("") } else { error.at("codexErrorInfo").clone() }).to_ascii_lowercase();
    if info.contains("usage") || info.contains("limit") || info.contains("rate") {
        return Err(ImageError::with(
            Kind::Provider,
            "Your ChatGPT plan's limit was reached. Try again later.",
            clean_detail(&message_text(error.at("message")), &[]),
        ));
    }
    if bk_base::json::truthy(error.at("message")) && said.is_empty() {
        let text = js::string(error.at("message"));
        let refused = sounds_refused(&text);
        let kind = if refused { Kind::Refused } else { Kind::Provider };
        return Err(ImageError::with(kind, kind.words(), clean_detail(&text, &[])));
    }
    if sounds_refused(&said) {
        return Err(ImageError::with(Kind::Refused, Kind::Refused.words(), said));
    }
    if item.text("status") == Some("failed") {
        return Err(ImageError::with(Kind::Provider, Kind::Provider.words(), optional(&said)));
    }
    if done.text("status") == Some("failed") {
        let from_turn = clean_detail(&message_text(done.at("error").at("message")), &[]);
        let detail = if from_turn.is_empty() { said } else { from_turn };
        return Err(ImageError::with(Kind::Provider, Kind::Provider.words(), detail));
    }
    Err(ImageError::with(Kind::Provider, "ChatGPT answered without making a picture.", said))
}

/// `String(value ?? "")` for a message.
fn message_text(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}
