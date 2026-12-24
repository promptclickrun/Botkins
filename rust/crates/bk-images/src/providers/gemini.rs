//! Google Gemini's image models (the "Nano Banana" family) through the Gemini API's Interactions API
//! (`images/gemini.mjs`).
//!
//! What Google's documentation says, and this follows:
//! - `POST https://generativelanguage.googleapis.com/v1beta/interactions`, headers `x-goog-api-key`
//!   and `Api-Revision`, body `{ model, input, response_format }`. `input` is a list of blocks:
//!   text and, to change pictures, `{ type: "image", mime_type, data }` (base64).
//! - `response_format` asks for pictures only, PNG, with an aspect ratio and a size.
//! - The answer is an interaction: `status`, `steps[]` of type "model_output" with `content[]`
//!   blocks, and `errors[]`. "The model won't always follow the exact number of image outputs", so
//!   each picture is its own request.
//! - The docs give no code for a content refusal. A request turned down reads as an error whose
//!   words name safety or policy, or as an answer with text and no picture; both are told apart from
//!   a failure of the service by those words. This is the one inference here.

use base64::Engine as _;
use bk_base::{Json, Value, js, json};

use super::{Ctx, Picture, Req};
use crate::{
    common::{MAX_IMAGE_BYTES, aspect_or, clean_detail, failure, from_base64, sounds_refused},
    error::{ImageError, Kind},
    net::{Body, Request, send},
};

pub const GEMINI_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";
pub const GEMINI_REVISION: &str = "2026-05-20";
pub const GEMINI_DEFAULT_MODEL: &str = "gemini-nano-banana-3";
pub const GEMINI_MODELS: [&str; 6] =
    ["gemini-nano-banana-3", "gemini-nano-banana-2.1", "gemini-3.1-flash-lite-image", "gemini-3.1-flash-image", "gemini-3-pro-image", "gemini-2.5-flash-image"];

fn refused_gemini(json: &Value, text: &str) -> bool {
    let message = json.at("error").at("message");
    sounds_refused(&if message.is_null() { text.to_owned() } else { js::string(message) })
}

fn key_not_valid(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("api key not valid") || lower.contains("api_key_invalid")
}

pub async fn gemini(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    let Some(key) = ctx.key.as_deref().filter(|key| !key.is_empty()) else {
        return Err(ImageError::say(Kind::Setup, "Add a Gemini API key in Settings › Advanced › Image generation."));
    };
    let model = if req.model.is_empty() { GEMINI_DEFAULT_MODEL } else { &req.model };
    let mut input = vec![json!({"type": "text", "text": req.prompt})];
    for image in &req.inputs {
        input.push(json!({"type": "image", "mime_type": image.mime, "data": base64::engine::general_purpose::STANDARD.encode(&image.bytes)}));
    }
    let body = js::stringify(&json!({
        "model": model,
        "input": input,
        "response_format": {"type": "image", "aspect_ratio": aspect_or(&req.aspect), "image_size": "1K", "mime_type": "image/png"},
        "store": false,
    }));
    let secrets = vec![key.to_owned()];
    let limits = ctx.limits(&secrets);
    let mut out = Vec::new();
    for n in 0..req.count {
        if req.count > 1 {
            (ctx.progress)(&format!("Making image {} of {}", n + 1, req.count), Some(n as f64 / req.count as f64));
        }
        let request = Request::post(format!("{GEMINI_BASE}/interactions"), Body::Text(body.clone()))
            .header("x-goog-api-key", key)
            .header("content-type", "application/json")
            .header("api-revision", GEMINI_REVISION);
        let answer = send(&*ctx.transport, request, &limits).await?;
        if !answer.ok() {
            let message = match answer.json().at("error").at("message") {
                Value::Null => String::new(),
                other => js::string(other),
            };
            if key_not_valid(&message) {
                return Err(ImageError::with(
                    Kind::Setup,
                    "Gemini turned down the key. Check it in Settings › Advanced › Image generation.",
                    clean_detail(&message, &secrets),
                ));
            }
            return Err(failure(answer.status, answer.json(), &answer.text, &secrets, refused_gemini, "Gemini"));
        }
        out.extend(pictures_of_interaction(answer.json(), &secrets)?);
    }
    out.truncate(req.count);
    Ok(out)
}

/// The pictures of one interaction, or the error it stands for.
pub fn pictures_of_interaction(json: &Value, secrets: &[String]) -> Result<Vec<Picture>, ImageError> {
    let status = match json.at("status") {
        Value::Null => String::new(),
        other => js::string(other),
    };
    let blocks: Vec<&Value> =
        json.list("steps").iter().filter(|step| step.text("type") == Some("model_output")).flat_map(|step| step.list("content")).collect();
    let mut pictures = Vec::new();
    for block in &blocks {
        if block.text("type") == Some("image")
            && let Some(data) = block.filled("data")
        {
            pictures.push(Picture { bytes: from_base64(data, MAX_IMAGE_BYTES)? });
        }
    }
    if !pictures.is_empty() {
        return Ok(pictures);
    }
    let said = blocks.iter().filter(|block| block.text("type") == Some("text")).filter_map(|block| block.text("text")).collect::<Vec<_>>().join(" ");
    let error = json.list("errors").first();
    let error_message = error.map(|error| error.at("message"));
    let first = error_message.filter(|message| bk_base::json::truthy(message)).map(js::string);
    let fallback = if status.is_empty() { String::new() } else { format!("The interaction ended {status}.") };
    let detail = clean_detail(&first.clone().filter(|text| !text.is_empty()).or_else(|| (!said.is_empty()).then(|| said.clone())).unwrap_or(fallback), secrets);
    let message_text = error_message.map(|message| if message.is_null() { String::new() } else { js::string(message) }).unwrap_or_default();
    if sounds_refused(&said) || sounds_refused(&message_text) {
        return Err(ImageError::with(Kind::Refused, Kind::Refused.words(), detail));
    }
    if status == "failed" || status == "cancelled" {
        return Err(ImageError::with(Kind::Provider, Kind::Provider.words(), detail));
    }
    Err(ImageError::with(Kind::Provider, "Gemini answered without a picture.", detail))
}
