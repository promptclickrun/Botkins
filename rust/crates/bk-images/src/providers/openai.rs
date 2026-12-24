//! The OpenAI Images API (`POST /images/generations` and `/images/edits`), for OpenAI itself and for
//! any server that speaks it at a base address: LocalAI, LM Studio-style and vLLM-style gateways,
//! xAI, Together, and the like. Azure sends its requests through the same function
//! (`images/openai.mjs`).
//!
//! What the API's documentation says, and this follows:
//! - Generations take JSON `{ model, prompt, n, size, output_format, … }`. GPT Image models always
//!   answer base64 (`data[].b64_json`); a server that answers `data[].url` is read from there.
//! - Edits take JSON with `images: [{ image_url }]` (a `data:` address works). Servers that only
//!   know the older form take multipart with `image[]` files; [`EditForm::Multipart`] sends that.
//! - A content refusal is `error.code = "moderation_blocked"`; it must not be retried as it is.
//!
//! Only model, prompt, n and size are sent to a server that isn't OpenAI: each differs in what else
//! it takes.

use bk_base::{Json, Value, js, json};

use super::{Ctx, Picture, Req};
use crate::{
    common::{CLASSIC_SIZES, MAX_IMAGE_BYTES, OPENAI_SIZES, by_aspect, clean_detail, data_url, download, failure, from_base64, sounds_refused},
    error::{ImageError, Kind},
    net::{Body, Limits, Part, Request, Transport, send},
};

pub const OPENAI_BASE: &str = "https://api.openai.com/v1";
pub const OPENAI_DEFAULT_MODEL: &str = "gpt-image-2.6-flare";
pub const OPENAI_MODELS: [&str; 7] =
    ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini"];

/// OpenAI's and Azure's codes for a content refusal, and plain words where a server has no code.
pub fn refused_openai(json: &Value, text: &str) -> bool {
    let error = json.at("error");
    let code = js::string(&null_as(error.at("code"), "")).to_lowercase();
    if ["moderation_blocked", "contentfilter", "content_filter", "content_policy_violation"].contains(&code.as_str()) {
        return true;
    }
    if error.text("type") == Some("image_generation_user_error") {
        let said = if error.at("code").is_null() { error.at("message") } else { error.at("code") };
        if js::string(&null_as(said, "")).to_ascii_lowercase().contains("moderat") {
            return true;
        }
    }
    if error.at("innererror").text("code") == Some("ResponsibleAIPolicyViolation") {
        return true;
    }
    !bk_base::json::truthy(error.at("code"))
        && sounds_refused(&js::string(&if error.at("message").is_null() { Value::from(text) } else { error.at("message").clone() }))
}

/// `value ?? fallback` for a value that may be null.
fn null_as(value: &Value, fallback: &str) -> Value {
    if value.is_null() { Value::from(fallback) } else { value.clone() }
}

/// The pictures in an Images API answer, as bytes.
pub async fn pictures_of(
    json: &Value,
    transport: &dyn Transport,
    limits: &Limits,
    local: Option<&str>,
    secrets: &[String],
    name: &str,
) -> Result<Vec<Picture>, ImageError> {
    let invalid = |detail: String| ImageError::with(Kind::Invalid, Kind::Invalid.words(), detail);
    let data = json.list("data");
    if data.is_empty() {
        let said = json.at("error").at("message");
        let said = if bk_base::json::truthy(said) { js::string(said) } else { format!("{name} answered with no picture.") };
        return Err(invalid(clean_detail(&said, secrets)));
    }
    let mut out = Vec::new();
    for entry in data {
        if let Some(b64) = entry.filled("b64_json") {
            out.push(Picture { bytes: from_base64(b64, MAX_IMAGE_BYTES)? });
        } else if let Some(url) = entry.filled("url") {
            out.push(Picture { bytes: download(transport, url, local, limits).await? });
        }
    }
    if out.is_empty() {
        return Err(invalid(format!("{name} answered with no picture.")));
    }
    Ok(out)
}

/// Which sizes an API takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sizes {
    /// OpenAI's own, with the newer custom sizes.
    Openai,
    /// The three every server takes.
    Classic,
}

/// How a server wants pictures to change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditForm {
    Json,
    Multipart,
}

/// Where an Images API is and how it is spoken to.
pub struct ApiRequest<'a> {
    pub base: &'a str,
    pub headers: Vec<(String, String)>,
    pub name: &'a str,
    pub secrets: Vec<String>,
    /// The address of the server when it is on this computer or the private network.
    pub local: Option<&'a str>,
    pub sizes: Sizes,
    /// Fields only OpenAI itself takes.
    pub extras: Vec<(&'a str, Value)>,
    /// Added to each address.
    pub query: &'a str,
    /// Where edits go, when not `<base>/images/edits`.
    pub edit_url: Option<String>,
    /// Added to the address of an edit sent as a form, when not `query`.
    pub edit_query: Option<String>,
    pub edit_form: EditForm,
}

/// Makes `req.count` pictures (or changes `req.inputs`) through an Images API.
pub async fn images_api(req: &Req, ctx: &Ctx, api: &ApiRequest<'_>) -> Result<Vec<Picture>, ImageError> {
    let sizes = if api.sizes == Sizes::Openai { &OPENAI_SIZES } else { &CLASSIC_SIZES };
    let size = by_aspect(sizes, &req.aspect);
    let mut common = vec![];
    if !req.model.is_empty() {
        common.push(("model", Value::from(req.model.as_str())));
    }
    common.push(("prompt", Value::from(req.prompt.as_str())));
    common.push(("n", Value::from(req.count)));
    common.push(("size", Value::from(size)));
    common.extend(api.extras.iter().cloned());
    let object = |extra: Option<(&str, Value)>| {
        let mut map = bk_base::Map::new();
        for (key, value) in &common {
            map.insert((*key).to_owned(), value.clone());
        }
        if let Some((key, value)) = extra {
            map.insert(key.to_owned(), value);
        }
        Value::Object(map)
    };
    let limits = ctx.limits(&api.secrets);
    let with_json = || {
        let mut headers = api.headers.clone();
        headers.push(("content-type".into(), "application/json".into()));
        headers
    };
    let editing = !req.inputs.is_empty();
    let json_request = |url: String, body: &Value| Request { headers: with_json(), ..Request::post(url, Body::Text(js::stringify(body))) };
    let answer = if !editing {
        send(&*ctx.transport, json_request(format!("{}/images/generations{}", api.base, api.query), &object(None)), &limits).await?
    } else if api.edit_form == EditForm::Json {
        let images: Vec<Value> = req.inputs.iter().map(|image| json!({"image_url": data_url(&image.mime, &image.bytes)})).collect();
        let url = format!("{}{}", api.edit_url.clone().unwrap_or_else(|| format!("{}/images/edits", api.base)), api.query);
        send(&*ctx.transport, json_request(url, &object(Some(("images", Value::Array(images))))), &limits).await?
    } else {
        let mut parts: Vec<Part> = common.iter().map(|(key, value)| Part::Field { name: (*key).to_owned(), value: js::string(value) }).collect();
        let field = if req.inputs.len() > 1 { "image[]" } else { "image" };
        for (index, image) in req.inputs.iter().enumerate() {
            let filename = if image.name.is_empty() {
                format!("image-{}.{}", index + 1, image.mime.split('/').nth(1).filter(|ext| !ext.is_empty()).unwrap_or("png"))
            } else {
                image.name.clone()
            };
            parts.push(Part::File { name: field.into(), filename, mime: image.mime.clone(), bytes: image.bytes.clone() });
        }
        let query = api.edit_query.as_deref().unwrap_or(api.query);
        let url = format!("{}{query}", api.edit_url.clone().unwrap_or_else(|| format!("{}/images/edits", api.base)));
        send(&*ctx.transport, Request::post(url, Body::Form(parts)).headers(&api.headers), &limits).await?
    };
    if !answer.ok() {
        return Err(failure(answer.status, answer.json(), &answer.text, &api.secrets, refused_openai, api.name));
    }
    pictures_of(answer.json(), &*ctx.transport, &limits, api.local, &api.secrets, api.name).await
}

/// OpenAI itself: the newer sizes, PNG out, and the provider's standard moderation.
pub async fn openai(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    let Some(key) = ctx.key.as_deref().filter(|key| !key.is_empty()) else {
        return Err(ImageError::say(Kind::Setup, "Add an OpenAI key in Settings › Advanced › Image generation."));
    };
    let req = Req { model: if req.model.is_empty() { OPENAI_DEFAULT_MODEL.into() } else { req.model.clone() }, ..req.clone() };
    let api = ApiRequest {
        base: OPENAI_BASE,
        headers: vec![("authorization".into(), format!("Bearer {key}"))],
        name: "OpenAI",
        secrets: vec![key.to_owned()],
        local: None,
        sizes: Sizes::Openai,
        extras: vec![("output_format", Value::from("png"))],
        query: "",
        edit_url: None,
        edit_query: None,
        edit_form: EditForm::Json,
    };
    images_api(&req, ctx, &api).await
}

/// Any server that speaks the Images API at `ctx.base` (with `/v1` or whatever its root is), with a
/// key or, on this computer or the private network, without one.
pub async fn compatible(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    if ctx.base.is_empty() {
        return Err(ImageError::say(Kind::Setup, "Add the image server's address in Settings › Advanced › Image generation."));
    }
    if req.model.is_empty() {
        return Err(ImageError::say(Kind::Setup, "Name the model the image server should use in Settings › Advanced › Image generation."));
    }
    let key = ctx.key.as_deref().filter(|key| !key.is_empty());
    let api = ApiRequest {
        base: &ctx.base,
        headers: key.map(|key| vec![("authorization".to_owned(), format!("Bearer {key}"))]).unwrap_or_default(),
        name: "The image server",
        secrets: key.map(|key| vec![key.to_owned()]).unwrap_or_default(),
        local: ctx.local_base(),
        sizes: Sizes::Classic,
        extras: vec![],
        query: "",
        edit_url: None,
        edit_query: None,
        edit_form: EditForm::Multipart,
    };
    images_api(req, ctx, &api).await
}
