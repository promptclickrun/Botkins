//! The network, as the care of the host needs it: one request, one answer. Tests give their own
//! (a listener on this computer); the real one is [`Net`].

use std::{collections::BTreeMap, sync::OnceLock, time::Duration};

use bk_core::BoxFuture;
use rustls::{
    CertificateError, RootCertStore,
    pki_types::{CertificateDer, pem::PemObject},
};

/// A request. Redirects are followed only when `follow` says so; otherwise the answer is the
/// redirect itself, as `fetch(url, { redirect: "manual" })` gives it.
#[derive(Clone, Debug)]
pub struct WebRequest {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub follow: bool,
    pub timeout: Duration,
}

impl WebRequest {
    pub fn new(method: &'static str, url: impl Into<String>, timeout: Duration) -> Self {
        Self { method, url: url.into(), headers: Vec::new(), body: None, follow: true, timeout }
    }
}

/// An answer, with header names in lower case.
#[derive(Clone, Debug, Default)]
pub struct WebResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

impl WebResponse {
    /// Whether the status is one of success (`response.ok`).
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

/// Why nothing came: what JavaScript's `error.cause?.code ?? error.name` would say ("ECONNREFUSED",
/// "TimeoutError"), or in words what is wrong with a certificate. It is for a person to read in a
/// sentence, and for nothing else.
pub type WebFailure = String;

/// Sends requests.
pub trait Web: Send + Sync {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>>;
}

/// The real network.
pub struct Net {
    client: reqwest::Client,
}

const MOST_REDIRECTS: usize = 20;

impl Net {
    pub fn new() -> Self {
        let client = trusting(reqwest::Client::builder()).redirect(reqwest::redirect::Policy::none()).user_agent("Botkins").build().unwrap_or_default();
        Self { client }
    }
}

impl Default for Net {
    fn default() -> Self {
        Self::new()
    }
}

/// The certificates this computer was told to trust: those of its own store (or of `SSL_CERT_FILE` and
/// `SSL_CERT_DIR`, as its tools are told) and those of the file `NODE_EXTRA_CA_CERTS` names. Read once.
fn told() -> &'static [reqwest::Certificate] {
    static TOLD: OnceLock<Vec<reqwest::Certificate>> = OnceLock::new();
    TOLD.get_or_init(|| {
        let mut found = rustls_native_certs::load_native_certs().certs;
        if let Some(file) = std::env::var_os("NODE_EXTRA_CA_CERTS").filter(|file| !file.is_empty()) {
            match CertificateDer::pem_file_iter(&file) {
                Ok(certificates) => found.extend(certificates.filter_map(Result::ok)),
                Err(error) => tracing::warn!("NODE_EXTRA_CA_CERTS can't be read: {error}"),
            }
        }
        // Stores hold some that can't be used, and one of those would fail the whole client.
        found
            .into_iter()
            .filter(|certificate| RootCertStore::empty().add(certificate.clone()).is_ok())
            .filter_map(|certificate| reqwest::Certificate::from_der(&certificate).ok())
            .collect()
    })
}

/// A client that trusts those besides the certificates built in. A company's proxy that opens TLS signs with
/// one of its own, and nothing gets through it otherwise. Every certificate is still checked.
pub fn trusting(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    told().iter().fold(builder, |builder, certificate| builder.add_root_certificate(certificate.clone()))
}

/// What is wrong with a certificate, however deep the layers put it. An I/O error hands out what it wraps only here.
fn certificate<'a>(error: &'a (dyn std::error::Error + 'static)) -> Option<&'a CertificateError> {
    if let Some(rustls::Error::InvalidCertificate(why)) = error.downcast_ref::<rustls::Error>() {
        return Some(why);
    }
    match error.downcast_ref::<std::io::Error>() {
        Some(io) => io.get_ref().and_then(|inner| certificate(inner)),
        None => error.source().and_then(certificate),
    }
}

/// Why a certificate was refused, when that is why nothing came: in words, since a code sends nobody to the right place.
pub fn certificate_failure(error: &reqwest::Error) -> Option<&'static str> {
    Some(match certificate(error)? {
        CertificateError::Expired | CertificateError::ExpiredContext { .. } => "its certificate has expired",
        CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => "its certificate isn't valid yet; check this computer's clock",
        CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => "its certificate is for another address",
        CertificateError::Revoked => "its certificate has been withdrawn",
        _ => "its certificate isn't trusted on this computer",
    })
}

fn failure(error: &reqwest::Error) -> WebFailure {
    if error.is_timeout() {
        return "TimeoutError".into();
    }
    if let Some(why) = certificate_failure(error) {
        return why.into();
    }
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(next) = source {
        if let Some(io) = next.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
                std::io::ErrorKind::ConnectionReset => "ECONNRESET",
                std::io::ErrorKind::TimedOut => "ETIMEDOUT",
                _ => "ENOTFOUND",
            }
            .into();
        }
        source = next.source();
    }
    if error.is_connect() { "ENOTFOUND".into() } else { "TypeError".into() }
}

impl Web for Net {
    fn send(&self, request: WebRequest) -> BoxFuture<Result<WebResponse, WebFailure>> {
        let client = self.client.clone();
        Box::pin(async move {
            let mut url = request.url.clone();
            for _ in 0..=MOST_REDIRECTS {
                let method = reqwest::Method::from_bytes(request.method.as_bytes()).unwrap_or(reqwest::Method::GET);
                let mut builder = client.request(method, &url).timeout(request.timeout);
                for (name, value) in &request.headers {
                    builder = builder.header(name, value);
                }
                if let Some(body) = &request.body {
                    builder = builder.body(body.clone());
                }
                let response = builder.send().await.map_err(|error| failure(&error))?;
                let status = response.status().as_u16();
                let headers: BTreeMap<String, String> =
                    response.headers().iter().filter_map(|(name, value)| Some((name.as_str().to_owned(), value.to_str().ok()?.to_owned()))).collect();
                if request.follow
                    && (300..400).contains(&status)
                    && let Some(location) = headers.get("location")
                {
                    match reqwest::Url::parse(&url).and_then(|base| base.join(location)) {
                        Ok(next) => {
                            url = next.to_string();
                            continue;
                        }
                        Err(_) => return Err("ERR_INVALID_URL".into()),
                    }
                }
                let body = if request.method == "HEAD" { Vec::new() } else { response.bytes().await.map_err(|error| failure(&error))?.to_vec() };
                return Ok(WebResponse { status, headers, body });
            }
            Err("ERR_TOO_MANY_REDIRECTS".into())
        })
    }
}
