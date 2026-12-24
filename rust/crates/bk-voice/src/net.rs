//! The network boundary of voice: one request to a provider, and what comes back.
//!
//! A test puts its own [`Http`] here, or points the real one at a listener on this computer; nothing
//! else of the crate reaches the network. A request never follows a redirect, so a key is sent only
//! to the address the person chose.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use bk_core::BoxFuture;

/// A part of a multipart form: text, or a file with its name and type.
#[derive(Clone, Debug, PartialEq)]
pub enum Field {
    Text { name: String, value: String },
    File { name: String, file: String, mime: String, bytes: Vec<u8> },
}

/// What `FormData` is for the providers: fields in the order they were put in.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Form(pub Vec<Field>);

impl Form {
    pub fn text(&mut self, name: &str, value: &str) {
        self.0.push(Field::Text { name: name.to_owned(), value: value.to_owned() });
    }

    pub fn file(&mut self, name: &str, file: &str, mime: &str, bytes: &[u8]) {
        self.0.push(Field::File { name: name.to_owned(), file: file.to_owned(), mime: mime.to_owned(), bytes: bytes.to_vec() });
    }

    /// The body as a browser's `FormData` writes it (undici's: its boundary, its escapes, CRLF line
    /// ends in text), with this `boundary`.
    pub fn encode(&self, boundary: &str) -> Vec<u8> {
        let escape = |name: &str| name.replace('\n', "%0A").replace('\r', "%0D").replace('"', "%22");
        let mut out = Vec::new();
        for field in &self.0 {
            out.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
            match field {
                Field::Text { name, value } => {
                    out.extend_from_slice(format!("Content-Disposition: form-data; name=\"{}\"\r\n\r\n", escape(name)).as_bytes());
                    out.extend_from_slice(crlf(value).as_bytes());
                }
                Field::File { name, file, mime, bytes } => {
                    out.extend_from_slice(
                        format!("Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: {mime}\r\n\r\n", escape(name), escape(file))
                            .as_bytes(),
                    );
                    out.extend_from_slice(bytes);
                }
            }
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
        out
    }
}

/// Line ends in a text field are CRLF whatever they were.
fn crlf(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("\r\n");
            }
            '\n' => out.push_str("\r\n"),
            other => out.push(other),
        }
    }
    out
}

/// A boundary as undici makes one: a zero and eleven digits after its name.
pub fn boundary() -> String {
    let number = u64::from_le_bytes(bk_base::random_bytes::<8>()) % 100_000_000_000;
    format!("----formdata-undici-0{number:011}")
}

/// What a request carries.
#[derive(Clone, Debug, PartialEq)]
pub enum Body {
    Empty,
    Text(String),
    Bytes(Vec<u8>),
    Form(Form),
}

/// A request to a provider. `headers` are the ones the caller sets: a form's `Content-Type` comes
/// with its boundary when the request is sent. Its `Debug` shows no header and no body: a key and
/// a recording are in them.
#[derive(Clone, PartialEq)]
pub struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Body,
}

impl std::fmt::Debug for Request {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Request({} {})", self.method, self.url)
    }
}

/// What a provider answered.
#[derive(Clone, Debug, Default)]
pub struct Response {
    pub status: u16,
    /// Names in lower case.
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
    /// False when the body stopped before it finished.
    pub complete: bool,
}

impl Response {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

/// Reaching a provider failed: nothing answered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Unreachable;

/// Sends requests. Dropping the future cancels the request.
pub trait Http: Send + Sync {
    fn send(&self, request: Request) -> BoxFuture<Result<Response, Unreachable>>;
}

/// The real network, through `reqwest`.
pub struct Network {
    client: reqwest::Client,
}

impl Network {
    pub fn new() -> Result<Arc<Self>, bk_base::Error> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|error| bk_base::Error::system(format!("the HTTP client could not start: {error}")))?;
        Ok(Arc::new(Self { client }))
    }
}

/// More than any answer of a provider is: a body past it is cut and read as too much.
const READ_LIMIT: usize = crate::rules::MAX_ANSWER + 1;

impl Http for Network {
    fn send(&self, request: Request) -> BoxFuture<Result<Response, Unreachable>> {
        let client = self.client.clone();
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| Unreachable)?;
            let mut builder = client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            builder = match request.body {
                Body::Empty => builder,
                Body::Text(text) => builder.body(text),
                Body::Bytes(bytes) => builder.body(bytes),
                Body::Form(form) => {
                    let boundary = boundary();
                    builder.header("content-type", format!("multipart/form-data; boundary={boundary}")).body(form.encode(&boundary))
                }
            };
            let mut response = builder.send().await.map_err(|_| Unreachable)?;
            let status = response.status().as_u16();
            let headers = response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
            let mut body = Vec::new();
            let mut complete = true;
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        body.extend_from_slice(&chunk);
                        if body.len() > READ_LIMIT {
                            body.truncate(READ_LIMIT);
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        complete = false;
                        break;
                    }
                }
            }
            Ok(Response { status, headers, body, complete })
        })
    }
}
