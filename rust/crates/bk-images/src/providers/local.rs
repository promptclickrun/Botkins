//! Image servers on this computer or the private network that don't speak the OpenAI Images API:
//! the AUTOMATIC1111 / Forge web UI API, and ComfyUI (`images/local.mjs`). A local server that does
//! speak it, such as LocalAI, goes through `compatible`.
//!
//! AUTOMATIC1111 / Forge (the web UI must run with `--api`):
//! - `POST /sdapi/v1/txt2img` `{ prompt, width, height, batch_size, override_settings }` answers
//!   `{ images: [base64] }`; `POST /sdapi/v1/img2img` takes the same plus `init_images`.
//! - `GET /sdapi/v1/progress` answers `{ progress }` while a picture is made: that is the progress.
//! - `POST /sdapi/v1/interrupt` stops the picture being made (the turn's Stop).
//!
//! ComfyUI:
//! - `POST /prompt` queues a graph, `GET /history/<id>` holds the finished run, `GET /view` is the
//!   picture, `POST /interrupt` and `POST /queue { delete }` stop it.
//! - The graph is ComfyUI's own default text-to-image workflow, with the model setting as the
//!   checkpoint. Only new pictures are made.

use std::time::Duration;

use bk_base::{Json, Value, js, json};
use regex::Regex;
use tokio::time::Instant;

use super::{Ctx, Picture, Req};
use crate::{
    common::{MAX_IMAGE_BYTES, PIXEL_SIZES, by_aspect, clean_detail, failure, from_base64, never_refused},
    error::{ImageError, Kind},
    net::{Body, Limits, Request, fire, send},
};

const POLL: Duration = Duration::from_millis(1500);
const COMFY_LIMIT: Duration = Duration::from_secs(10 * 60);

pub async fn a1111(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    if ctx.base.is_empty() {
        return Err(ImageError::say(Kind::Setup, "Add the web UI's address in Settings › Advanced › Image generation."));
    }
    let base = ctx.base.clone();
    let (width, height) = by_aspect(&PIXEL_SIZES, &req.aspect);
    let mut body = json!({"prompt": req.prompt, "width": width, "height": height, "batch_size": req.count});
    if !req.model.is_empty() {
        body["override_settings"] = json!({"sd_model_checkpoint": req.model});
    }
    let editing = !req.inputs.is_empty();
    if editing {
        use base64::Engine as _;
        body["init_images"] =
            Value::Array(req.inputs.iter().map(|image| Value::from(base64::engine::general_purpose::STANDARD.encode(&image.bytes))).collect());
        body["denoising_strength"] = json!(0.75);
    }
    let route = if editing { "/sdapi/v1/img2img" } else { "/sdapi/v1/txt2img" };
    let poll = ctx.poll.unwrap_or(POLL);

    let finished = tokio_util::sync::CancellationToken::new();
    let watch = {
        let (transport, cancel, progress, base, finished) = (ctx.transport.clone(), ctx.cancel.clone(), ctx.progress.clone(), base.clone(), finished.clone());
        tokio::spawn(async move {
            tokio::time::sleep(poll).await;
            while !finished.is_cancelled() && !cancel.is_cancelled() {
                let limits = Limits { cancel: Some(cancel.clone()), timeout: Some(Duration::from_secs(10)), ..Limits::default() };
                let seen = send(&*transport, Request::get(format!("{base}/sdapi/v1/progress?skip_current_image=true")), &limits).await.ok();
                let share = seen.and_then(|seen| seen.json().as_object().and_then(|fields| fields.get("progress")).map(js::to_number)).unwrap_or(f64::NAN);
                if !finished.is_cancelled() && share.is_finite() && share > 0.0 {
                    progress(&format!("Making the image · {}%", js::number(js::round(share * 100.0))), Some(share));
                }
                tokio::time::sleep(poll).await;
            }
        })
    };
    let interrupt = {
        let (transport, cancel, finished, base) = (ctx.transport.clone(), ctx.cancel.clone(), finished.clone(), base.clone());
        tokio::spawn(async move {
            tokio::select! {
                () = cancel.cancelled() => fire(&transport, Request::post(format!("{base}/sdapi/v1/interrupt"), Body::None)),
                () = finished.cancelled() => {}
            }
        })
    };
    let made = async {
        let request = Request::post(format!("{base}{route}"), Body::Text(js::stringify(&body))).header("content-type", "application/json");
        let answer = send(&*ctx.transport, request, &ctx.limits(&[])).await?;
        if answer.status == 404 {
            return Err(ImageError::with(Kind::Setup, "The web UI's API isn't on. Start it with --api.", "HTTP 404"));
        }
        if !answer.ok() {
            return Err(failure(answer.status, answer.json(), &answer.text, &[], never_refused, "The web UI"));
        }
        let images: Vec<&str> = answer.json().list("images").iter().filter_map(Value::as_str).filter(|image| !image.is_empty()).collect();
        if images.is_empty() {
            return Err(ImageError::with(Kind::Invalid, Kind::Invalid.words(), "The web UI answered with no picture."));
        }
        // With several in a batch the web UI may put a grid of them first: the last `count` are the pictures.
        let mut out = Vec::new();
        for image in &images[images.len().saturating_sub(req.count)..] {
            out.push(Picture { bytes: from_base64(image, MAX_IMAGE_BYTES)? });
        }
        Ok(out)
    }
    .await;
    finished.cancel();
    watch.abort();
    interrupt.abort();
    made
}

/// ComfyUI's default text-to-image graph, filled in.
pub fn comfy_graph(prompt: &str, checkpoint: &str, width: u32, height: u32, count: usize, seed: u32) -> Value {
    json!({
        "3": {"class_type": "KSampler", "inputs": {"cfg": 8, "denoise": 1, "latent_image": ["5", 0], "model": ["4", 0], "negative": ["7", 0], "positive": ["6", 0], "sampler_name": "euler", "scheduler": "normal", "seed": seed, "steps": 20}},
        "4": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": checkpoint}},
        "5": {"class_type": "EmptyLatentImage", "inputs": {"batch_size": count, "height": height, "width": width}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["4", 1], "text": prompt}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["4", 1], "text": ""}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["4", 2]}},
        "9": {"class_type": "SaveImage", "inputs": {"filename_prefix": "Botkins", "images": ["8", 0]}},
    })
}

/// What a value's members are: the values of an object or the items of a list.
fn members(value: &Value) -> Vec<&Value> {
    match value {
        Value::Object(fields) => fields.values().collect(),
        Value::Array(items) => items.iter().collect(),
        _ => Vec::new(),
    }
}

pub async fn comfyui(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    if ctx.base.is_empty() {
        return Err(ImageError::say(Kind::Setup, "Add ComfyUI's address in Settings › Advanced › Image generation."));
    }
    if req.model.is_empty() {
        return Err(ImageError::say(
            Kind::Setup,
            "Name the ComfyUI checkpoint to use (a file in its models/checkpoints folder) in Settings › Advanced › Image generation.",
        ));
    }
    if !req.inputs.is_empty() {
        return Err(ImageError::say(Kind::Setup, "ComfyUI here makes new pictures only. Choose another image provider to change a picture."));
    }
    let base = ctx.base.as_str();
    let (width, height) = by_aspect(&PIXEL_SIZES, &req.aspect);
    let seed = ctx.seed.unwrap_or_else(|| u32::from_le_bytes(bk_base::random_bytes::<4>()) & 0x7fff_ffff);
    let graph = comfy_graph(&req.prompt, &req.model, width, height, req.count, seed);
    let body = js::stringify(&json!({"prompt": graph, "client_id": bk_base::uuid()}));
    let queue_limits = Limits { timeout: Some(Duration::from_secs(30)), ..ctx.limits(&[]) };
    let queued =
        send(&*ctx.transport, Request::post(format!("{base}/prompt"), Body::Text(body)).header("content-type", "application/json"), &queue_limits).await?;
    let prompt_id = queued.json().at("prompt_id");
    if !queued.ok() || !bk_base::json::truthy(prompt_id) {
        let nodes = members(queued.json().at("node_errors"))
            .into_iter()
            .flat_map(|node| node.list("errors"))
            .map(|error| if bk_base::json::truthy(error.at("details")) { error.at("details") } else { error.at("message") })
            .filter(|said| bk_base::json::truthy(said))
            .map(js::string)
            .collect::<Vec<_>>()
            .join("; ");
        let nodes = if bk_base::json::truthy(queued.json().at("node_errors")) { nodes } else { String::new() };
        let message = queued.json().at("error").at("message");
        let said = [if bk_base::json::truthy(message) { js::string(message) } else { String::new() }, nodes]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(": ");
        let detail = clean_detail(&if said.is_empty() { format!("HTTP {}", queued.status) } else { said }, &[]);
        let missing = Regex::new(r"(?i-u:ckpt_name|value not in list)").is_ok_and(|pattern| pattern.is_match(&detail));
        return Err(if missing {
            ImageError::with(Kind::Setup, "ComfyUI doesn't have that checkpoint.", detail)
        } else {
            ImageError::with(Kind::Provider, Kind::Provider.words(), detail)
        });
    }
    let id = prompt_id.clone();
    let id_text = js::string(&id);
    let stop = {
        let (transport, base, id) = (ctx.transport.clone(), base.to_owned(), id.clone());
        move || {
            fire(
                &transport,
                Request::post(format!("{base}/queue"), Body::Text(js::stringify(&json!({"delete": [id.clone()]})))).header("content-type", "application/json"),
            );
            fire(
                &transport,
                Request::post(format!("{base}/interrupt"), Body::Text(js::stringify(&json!({"prompt_id": id.clone()}))))
                    .header("content-type", "application/json"),
            );
        }
    };
    let on_abort = {
        let (cancel, stop) = (ctx.cancel.clone(), stop.clone());
        let finished = tokio_util::sync::CancellationToken::new();
        (
            tokio::spawn({
                let finished = finished.clone();
                async move {
                    tokio::select! {
                        () = cancel.cancelled() => stop(),
                        () = finished.cancelled() => {}
                    }
                }
            }),
            finished,
        )
    };
    let made = watch_history(req, ctx, &id_text, queued.json().at("number"), &stop).await;
    on_abort.1.cancel();
    on_abort.0.abort();
    made
}

async fn watch_history(req: &Req, ctx: &Ctx, id: &str, number: &Value, stop: &(impl Fn() + Send + Sync)) -> Result<Vec<Picture>, ImageError> {
    let base = ctx.base.as_str();
    let started = Instant::now();
    let limit = ctx.limit.unwrap_or(COMFY_LIMIT);
    let poll = ctx.poll.unwrap_or(POLL);
    (ctx.progress)(if js::to_number(number) > 0.0 { "In queue" } else { "Making the image" }, None);
    let history_limits = Limits { timeout: Some(Duration::from_secs(15)), ..ctx.limits(&[]) };
    loop {
        if ctx.cancel.is_cancelled() {
            return Err(ImageError::new(Kind::Stopped));
        }
        if started.elapsed() > limit {
            stop();
            return Err(ImageError::new(Kind::Timeout));
        }
        tokio::time::sleep(poll).await;
        let history = send(&*ctx.transport, Request::get(format!("{base}/history/{}", js::encode_component(id))), &history_limits).await?;
        let entry = history.json().at(id);
        if !bk_base::json::truthy(entry) {
            continue;
        }
        (ctx.progress)("Making the image", None);
        if entry.at("status").text("status_str") == Some("error") {
            let said = entry
                .at("status")
                .list("messages")
                .iter()
                .map(|message| message.as_array().and_then(|pair| pair.get(1)).map_or(&Value::Null, |second| second.at("exception_message")))
                .filter(|said| bk_base::json::truthy(said))
                .map(js::string)
                .collect::<Vec<_>>()
                .join("; ");
            return Err(ImageError::with(
                Kind::Provider,
                Kind::Provider.words(),
                clean_detail(if said.is_empty() { "ComfyUI reported an error." } else { &said }, &[]),
            ));
        }
        let files: Vec<&Value> = members(entry.at("outputs"))
            .into_iter()
            .flat_map(|output| output.list("images"))
            .filter(|file| file.text("type") == Some("output") && file.text("filename").is_some())
            .collect();
        if files.is_empty() {
            if bk_base::json::truthy(entry.at("status").at("completed")) {
                return Err(ImageError::with(Kind::Invalid, Kind::Invalid.words(), "ComfyUI finished with no picture."));
            }
            continue;
        }
        let mut out = Vec::new();
        for file in files.into_iter().take(req.count) {
            let subfolder = if file.at("subfolder").is_null() { String::new() } else { js::string(file.at("subfolder")) };
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("filename", file.text("filename").unwrap_or_default())
                .append_pair("subfolder", &subfolder)
                .append_pair("type", "output")
                .finish();
            let picture = send(&*ctx.transport, Request::get(format!("{base}/view?{query}")), &ctx.limits(&[])).await?;
            if !picture.ok() {
                return Err(ImageError::with(Kind::Provider, "Couldn't read the picture from ComfyUI.", format!("HTTP {}", picture.status)));
            }
            out.push(Picture { bytes: picture.bytes });
        }
        return Ok(out);
    }
}
