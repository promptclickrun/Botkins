//! fal's model APIs through its queue: submit, follow the status (its queue position is the item's
//! progress), read the result, and cancel when the turn is stopped (`images/fal.mjs`).
//!
//! What fal's documentation says, and this follows:
//! - Submit: `POST https://queue.fal.run/<model id>` with `Authorization: Key <key>` and the model's
//!   input as JSON. The answer has `status_url`, `response_url` and `cancel_url`.
//! - Status: `GET <status_url>`: IN_QUEUE (with a position), IN_PROGRESS or COMPLETED, with `error`
//!   and `error_type` on a completed request that failed.
//! - Result: `GET <response_url>`: `{ images: [{ url, … }], has_nsfw_concepts: [bool] }`.
//! - Cancel: `PUT <cancel_url>`.
//! - A refusal has type `content_policy_violation`. A model with its safety checker on returns
//!   flagged pictures black and says so in `has_nsfw_concepts`: all of them flagged is a refusal.
//!
//! The key is sent only to queue.fal.run: a status or result address on any other host is refused.

use std::time::Duration;

use bk_base::{Json, Value, js, json};
use tokio::time::Instant;

use super::{Ctx, Picture, Req};
use crate::{
    common::{PIXEL_SIZES, by_aspect, clean_detail, data_url, download, failure, sounds_refused},
    error::{ImageError, Kind},
    net::{Body, Limits, Request, send},
    settings::fal_model_id,
};

pub const FAL_QUEUE: &str = "https://queue.fal.run";
pub const FAL_DEFAULT_MODEL: &str = "fal-ai/flux/dev";
pub const FAL_MODELS: [&str; 3] = ["fal-ai/flux/dev", "fal-ai/flux/schnell", "fal-ai/flux-pro/v1.1"];
const QUEUE_LIMIT: Duration = Duration::from_secs(10 * 60);

fn refused_fal(json: &Value, _: &str) -> bool {
    json.list("detail").iter().any(|detail| detail.text("type") == Some("content_policy_violation"))
}

/// True for an address on fal's queue host, where the key may go.
fn on_queue(address: &Value) -> bool {
    let text = js::string(address);
    url::Url::parse(&text).is_ok_and(|url| url.scheme() == "https" && url.host_str() == Some("queue.fal.run") && url.port().is_none())
}

pub async fn fal(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    let Some(key) = ctx.key.as_deref().filter(|key| !key.is_empty()) else {
        return Err(ImageError::say(Kind::Setup, "Add a fal key in Settings › Advanced › Image generation."));
    };
    let model = if req.model.is_empty() { FAL_DEFAULT_MODEL } else { &req.model };
    if !fal_model_id(model) {
        return Err(ImageError::say(Kind::Setup, "A fal model is named like fal-ai/flux/dev."));
    }
    let secrets = vec![key.to_owned()];
    let auth = format!("Key {key}");
    let (width, height) = by_aspect(&PIXEL_SIZES, &req.aspect);
    let mut input = json!({"prompt": req.prompt, "image_size": {"width": width, "height": height}, "num_images": req.count});
    if !req.inputs.is_empty() {
        input["image_urls"] = Value::Array(req.inputs.iter().map(|image| Value::from(data_url(&image.mime, &image.bytes))).collect());
    }
    let limits = ctx.limits(&secrets);
    let submit = Request::post(format!("{FAL_QUEUE}/{model}"), Body::Text(js::stringify(&input)))
        .header("authorization", auth.clone())
        .header("content-type", "application/json");
    let submitted = send(&*ctx.transport, submit, &limits).await?;
    if !submitted.ok() {
        return Err(failure(submitted.status, submitted.json(), &submitted.text, &secrets, refused_fal, "fal"));
    }
    let (status_url, response_url, cancel_url) = (submitted.json().at("status_url"), submitted.json().at("response_url"), submitted.json().at("cancel_url"));
    if !on_queue(status_url) || !on_queue(response_url) {
        return Err(ImageError::with(Kind::Provider, Kind::Provider.words(), "fal's answer named an address off its queue."));
    }
    let (status_url, response_url) = (js::string(status_url), js::string(response_url));
    let cancel = async {
        if on_queue(cancel_url) {
            let request = Request { method: "PUT", ..Request::get(js::string(cancel_url)) }.header("authorization", auth.clone());
            let _ = tokio::time::timeout(Duration::from_secs(10), ctx.transport.send(request)).await;
        }
    };
    let polling = poll(ctx, &status_url, &auth, &secrets).await;
    if let Err(error) = polling {
        if matches!(error.kind, Kind::Stopped | Kind::Timeout) {
            cancel.await;
        }
        return Err(error);
    }
    let result = send(&*ctx.transport, Request::get(&response_url).header("authorization", auth.clone()), &limits).await?;
    if !result.ok() {
        return Err(failure(result.status, result.json(), &result.text, &secrets, refused_fal, "fal"));
    }
    let images = result.json().list("images");
    let flagged = result.json().list("has_nsfw_concepts");
    if !images.is_empty() && flagged.len() == images.len() && flagged.iter().all(bk_base::json::truthy) {
        return Err(ImageError::with(Kind::Refused, Kind::Refused.words(), "fal's safety checker flagged the picture."));
    }
    let kept: Vec<&str> =
        images.iter().enumerate().filter(|(at, _)| flagged.get(*at) != Some(&Value::Bool(true))).filter_map(|(_, image)| image.text("url")).collect();
    if kept.is_empty() {
        return Err(ImageError::with(Kind::Invalid, Kind::Invalid.words(), "fal answered with no picture."));
    }
    let mut out = Vec::new();
    for url in kept.into_iter().take(req.count) {
        out.push(Picture { bytes: download(&*ctx.transport, url, None, &limits).await? });
    }
    Ok(out)
}

/// Follows the request in the queue until it is completed.
async fn poll(ctx: &Ctx, status_url: &str, auth: &str, secrets: &[String]) -> Result<(), ImageError> {
    let started = Instant::now();
    let limit = ctx.limit.unwrap_or(QUEUE_LIMIT);
    let mut wait = ctx.poll.unwrap_or(Duration::from_millis(1000));
    let status_limits = Limits { timeout: Some(Duration::from_secs(30)), ..ctx.limits(secrets) };
    loop {
        if ctx.cancel.is_cancelled() {
            return Err(ImageError::new(Kind::Stopped));
        }
        if started.elapsed() > limit {
            return Err(ImageError::new(Kind::Timeout));
        }
        let polled = send(&*ctx.transport, Request::get(status_url).header("authorization", auth), &status_limits).await?;
        let state = polled.json().text("status");
        if polled.status >= 400 && polled.status != 202 {
            return Err(failure(polled.status, polled.json(), &polled.text, secrets, refused_fal, "fal"));
        }
        match state {
            Some("IN_QUEUE") => {
                let ahead = polled.json().as_object().and_then(|fields| fields.get("queue_position")).map_or(f64::NAN, js::to_number);
                (ctx.progress)(&if ahead.is_finite() && ahead > 0.0 { format!("In queue · {} ahead", js::number(ahead)) } else { "In queue".to_owned() }, None);
            }
            Some("IN_PROGRESS") => (ctx.progress)("Making the image", None),
            Some("COMPLETED") => {
                let error = polled.json().at("error");
                if bk_base::json::truthy(error) {
                    let detail = clean_detail(&js::string(error), secrets);
                    let kind = match polled.json().at("error_type") {
                        Value::Null => String::new(),
                        other => js::string(other),
                    };
                    if kind.contains("timeout") {
                        return Err(ImageError::with(Kind::Timeout, Kind::Timeout.words(), detail));
                    }
                    let refused = sounds_refused(&detail);
                    let kind = if refused { Kind::Refused } else { Kind::Provider };
                    return Err(ImageError::with(kind, kind.words(), detail));
                }
                return Ok(());
            }
            _ => {}
        }
        tokio::time::sleep(wait).await;
        wait = wait.mul_f64(1.5).min(Duration::from_millis(3000));
    }
}
