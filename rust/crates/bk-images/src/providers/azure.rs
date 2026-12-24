//! Azure AI Foundry / Azure OpenAI image models, on the endpoint and key of the Azure Foundry model
//! provider (`images/azure.mjs`). A model here is a deployment's name.
//!
//! What Microsoft's documentation says, and this follows:
//! - GPT Image deployments and FLUX deployments go through the Image API:
//!   `POST <origin>/openai/v1/images/generations?api-version=preview` with an `api-key` header and
//!   `model` set to the deployment's name. The three sizes every deployment takes are sent, and PNG
//!   is asked for.
//! - Edits: `POST <origin>/openai/deployments/<deployment>/images/edits?api-version=<version>` as
//!   multipart with `image[]` files.
//! - A content refusal is `error.code = "contentFilter"`.
//! - MAI image models have their own route: `POST <origin>/mai/v1/images/generations` with
//!   `{ model, prompt, width, height }`; edits are multipart to `<origin>/mai/v1/images/edits` with
//!   `image` repeated, up to five pictures. There is no `n`, so several pictures are several requests.

use std::sync::LazyLock;

use bk_base::{Value, js, json};
use regex::Regex;

use super::{
    Ctx, Picture, Req,
    openai::{ApiRequest, EditForm, Sizes, images_api, pictures_of, refused_openai},
};
use crate::{
    common::{PIXEL_SIZES, by_aspect, failure},
    error::{ImageError, Kind},
    net::{Body, Part, Request, send},
};

/// The api version edits use when the Foundry provider has none of its own.
pub const AZURE_EDIT_VERSION: &str = "2025-04-01-preview";

/// Which route a deployment takes: "mai" for MAI image models (by name, or as the person set it), else the Image API.
pub fn azure_route(deployment: &str, route: &str) -> &'static str {
    static MAI: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(^|[-_.\t\n\x0B\x0C\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}])(?i-u:mai)[-_.]?(?i-u:image)")
            .unwrap_or_else(|error| panic!("a pattern of this crate is wrong: {error}"))
    });
    if route == "mai" || route == "images" {
        return if route == "mai" { "mai" } else { "images" };
    }
    if MAI.is_match(deployment) { "mai" } else { "images" }
}

/// The resource's origin from the Foundry provider's endpoint.
pub fn azure_origin(endpoint: &str) -> String {
    url::Url::parse(endpoint).map(|url| url.origin().ascii_serialization()).unwrap_or_default()
}

pub async fn azure(req: &Req, ctx: &Ctx) -> Result<Vec<Picture>, ImageError> {
    let origin = azure_origin(&ctx.endpoint);
    let key = ctx.key.as_deref().filter(|key| !key.is_empty());
    let (Some(key), false) = (key, origin.is_empty()) else {
        return Err(ImageError::say(Kind::Setup, "Set up Azure Foundry in Settings › Model providers first (its endpoint and key)."));
    };
    if req.model.is_empty() {
        return Err(ImageError::say(Kind::Setup, "Name the image deployment of your Azure resource in Settings › Advanced › Image generation."));
    }
    let headers = vec![("api-key".to_owned(), key.to_owned())];
    let secrets = vec![key.to_owned()];
    if azure_route(&req.model, &ctx.route) == "mai" {
        return mai(req, ctx, &origin, &headers, &secrets).await;
    }
    let api = ApiRequest {
        base: &format!("{origin}/openai/v1"),
        headers,
        name: "Azure",
        secrets,
        local: None,
        sizes: Sizes::Classic,
        extras: vec![("output_format", Value::from("png"))],
        query: "?api-version=preview",
        edit_url: Some(format!("{origin}/openai/deployments/{}/images/edits", js::encode_component(&req.model))),
        edit_query: Some(format!("?api-version={}", js::encode_component(if ctx.api_version.is_empty() { AZURE_EDIT_VERSION } else { &ctx.api_version }))),
        edit_form: EditForm::Multipart,
    };
    images_api(req, ctx, &api).await
}

async fn mai(req: &Req, ctx: &Ctx, origin: &str, headers: &[(String, String)], secrets: &[String]) -> Result<Vec<Picture>, ImageError> {
    let (width, height) = by_aspect(&PIXEL_SIZES, &req.aspect);
    let limits = ctx.limits(secrets);
    let mut out = Vec::new();
    for _ in 0..req.count {
        let answer = if req.inputs.is_empty() {
            let body = json!({"model": req.model, "prompt": req.prompt, "width": width, "height": height});
            let request = Request::post(format!("{origin}/mai/v1/images/generations"), Body::Text(js::stringify(&body)))
                .headers(headers)
                .header("content-type", "application/json");
            send(&*ctx.transport, request, &limits).await?
        } else {
            let mut parts =
                vec![Part::Field { name: "model".into(), value: req.model.clone() }, Part::Field { name: "prompt".into(), value: req.prompt.clone() }];
            for (index, image) in req.inputs.iter().take(5).enumerate() {
                let filename = if image.name.is_empty() { format!("image-{}", index + 1) } else { image.name.clone() };
                parts.push(Part::File { name: "image".into(), filename, mime: image.mime.clone(), bytes: image.bytes.clone() });
            }
            send(&*ctx.transport, Request::post(format!("{origin}/mai/v1/images/edits"), Body::Form(parts)).headers(headers), &limits).await?
        };
        if !answer.ok() {
            return Err(failure(answer.status, answer.json(), &answer.text, secrets, refused_openai, "Azure"));
        }
        out.extend(pictures_of(answer.json(), &*ctx.transport, &limits, None, secrets, "Azure").await?.into_iter().take(1));
    }
    Ok(out)
}
