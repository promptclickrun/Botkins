//! The engine's own HTTP API on the loopback, as the driver uses it.

use std::{fmt, time::Duration};

use reqwest::Method;
use serde_json::Value;
use url::Url;

use crate::wording::{BRAND, botkins_wording};

/// How long an ordinary call may take. A turn is never one call: it runs over the event stream.
pub const CALL: Duration = Duration::from_secs(60);
const MAX_RESPONSE: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct ApiError {
    /// The HTTP status, or `None` when no answer came.
    pub status: Option<u16>,
    pub tag: Option<String>,
    pub message: String,
}

impl fmt::Display for ApiError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}

impl std::error::Error for ApiError {}

impl ApiError {
    fn unanswered(message: impl Into<String>) -> Self {
        Self { status: None, tag: None, message: message.into() }
    }

    /// The engine doesn't hold what was asked for. A timeout or a server error is something else:
    /// starting a new conversation over it would leave the real one behind.
    pub fn is_missing(&self) -> bool {
        self.status == Some(404)
    }

    /// The engine is still loading a folder.
    fn is_starting(&self) -> bool {
        self.status == Some(503)
            || self.tag.as_deref() == Some("ServiceUnavailableError")
            || self.message.to_ascii_lowercase().contains("did not finish activating")
    }
}

pub struct EngineApi {
    http: reqwest::Client,
    base: String,
    password: String,
}

/// Plain HTTP on this computer only. Neither the engine nor the model
/// gateway should send local credentials to an environment proxy.
pub(crate) fn loopback_client() -> reqwest::ClientBuilder {
    reqwest::Client::builder().no_proxy()
}

impl EngineApi {
    pub fn new(base: String, password: String) -> Result<Self, crate::failure::Failure> {
        let http = loopback_client().build().map_err(|error| crate::failure::Failure::new(error.to_string()))?;
        Ok(Self { http, base, password })
    }

    pub async fn call(&self, method: Method, path: &str, body: Option<&Value>, folder: Option<&str>, limit: Duration) -> Result<Value, ApiError> {
        let mut url =
            Url::parse(&format!("{}{path}", self.base)).map_err(|error| ApiError::unanswered(format!("{BRAND} was asked for a bad address: {error}")))?;
        if let Some(folder) = folder.filter(|folder| !folder.is_empty()) {
            url.query_pairs_mut().append_pair("location[directory]", folder);
        }
        let mut request = self.http.request(method, url).basic_auth("opencode", Some(&self.password)).timeout(limit);
        if let Some(body) = body {
            request = request.json(body);
        }
        let mut response = request.send().await.map_err(no_answer)?;
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(no_answer)? {
            if bytes.len() + chunk.len() > MAX_RESPONSE {
                return Err(ApiError::unanswered(format!("{BRAND} gave an answer that is too large (over 32 MiB). Start a new chat or reduce the file size.")));
            }
            bytes.extend_from_slice(&chunk);
        }
        let data: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if status.is_success() {
            return Ok(data);
        }
        let said = data.get("message").and_then(Value::as_str).filter(|message| !message.is_empty()).map(botkins_wording);
        Err(ApiError {
            status: Some(status.as_u16()),
            tag: data.get("_tag").and_then(Value::as_str).map(str::to_owned),
            message: said.unwrap_or_else(|| format!("{BRAND} answered {}.", status.as_u16())),
        })
    }

    /// A read. An engine that has just started answers "not ready yet" while a folder loads: a read waits for it.
    pub async fn get(&self, path: &str, folder: Option<&str>, limit: Duration) -> Result<Value, ApiError> {
        let deadline = tokio::time::Instant::now() + limit;
        let mut wait = Duration::from_secs(1);
        loop {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now()).max(Duration::from_secs(5));
            match self.call(Method::GET, path, None, folder, left).await {
                Err(error) if error.is_starting() && tokio::time::Instant::now() + wait <= deadline => {
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(8));
                }
                answer => return answer,
            }
        }
    }

    pub async fn post(&self, path: &str, body: Option<&Value>, folder: Option<&str>, limit: Duration) -> Result<Value, ApiError> {
        self.call(Method::POST, path, body, folder, limit).await
    }

    pub async fn put(&self, path: &str, body: &Value, folder: Option<&str>) -> Result<Value, ApiError> {
        self.call(Method::PUT, path, Some(body), folder, CALL).await
    }

    pub async fn patch(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.call(Method::PATCH, path, Some(body), None, CALL).await
    }

    pub async fn delete(&self, path: &str, folder: Option<&str>) -> Result<Value, ApiError> {
        self.call(Method::DELETE, path, None, folder, CALL).await
    }

    /// The engine's event stream. It has no time limit: it lasts as long as someone listens.
    pub async fn events(&self) -> Result<reqwest::Response, ApiError> {
        let response = self.http.get(format!("{}/api/event", self.base)).basic_auth("opencode", Some(&self.password)).send().await.map_err(no_answer)?;
        if !response.status().is_success() {
            return Err(ApiError {
                status: Some(response.status().as_u16()),
                tag: None,
                message: format!("{BRAND} refused its event stream ({}).", response.status().as_u16()),
            });
        }
        Ok(response)
    }
}

fn no_answer(error: reqwest::Error) -> ApiError {
    // The error's own text can carry the address with its port: it helps nobody who reads it.
    ApiError::unanswered(if error.is_timeout() { format!("{BRAND} didn't answer in time.") } else { format!("{BRAND} stopped answering.") })
}

/// One part of a path, with everything but plain characters escaped.
pub fn segment(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// The answer's `data`, where the engine puts what was asked for.
pub fn data(answer: Value) -> Value {
    match answer {
        Value::Object(mut fields) => fields.remove("data").unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_part_never_leaves_its_place() {
        assert_eq!(segment("sh_29a.b-c"), "sh_29a.b-c");
        assert_eq!(segment("../x y"), "..%2Fx%20y");
    }

    #[test]
    fn only_not_found_means_a_conversation_is_gone() {
        let error = |status| ApiError { status, tag: None, message: "x".into() };
        assert!(error(Some(404)).is_missing());
        assert!(!error(Some(500)).is_missing() && !error(None).is_missing());
        assert!(error(Some(503)).is_starting() && !error(Some(500)).is_starting());
    }
}
