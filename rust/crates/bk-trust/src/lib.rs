//! What the host's outgoing connections trust. Every certificate is checked, against the roots built into
//! the program and also those this computer was told to trust: a company's proxy that opens TLS signs with a
//! certificate of its own, and nothing gets through it otherwise.
//!
//! [`client`] begins a client and [`websocket`] opens a websocket: every connection of the host that leaves
//! this computer starts with one of them. [`certificate_failure`] says in words why a certificate was refused.

use std::{
    error::Error,
    sync::{Arc, OnceLock},
};

use rustls::{
    CertificateError, ClientConfig, RootCertStore,
    pki_types::{CertificateDer, pem::PemObject},
};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream,
    tungstenite::{self, client::IntoClientRequest, handshake::client::Response, protocol::WebSocketConfig},
};

#[cfg(feature = "testing")]
pub mod testing;

/// The certificates this computer was told to trust: those of its own store (or of `SSL_CERT_FILE` and
/// `SSL_CERT_DIR`, as its tools are told) and those of the file `NODE_EXTRA_CA_CERTS` names. Read once.
fn told() -> &'static [CertificateDer<'static>] {
    static TOLD: OnceLock<Vec<CertificateDer<'static>>> = OnceLock::new();
    TOLD.get_or_init(|| {
        let mut found = rustls_native_certs::load_native_certs().certs;
        if let Some(file) = std::env::var_os("NODE_EXTRA_CA_CERTS").filter(|file| !file.is_empty()) {
            match CertificateDer::pem_file_iter(&file) {
                Ok(certificates) => found.extend(certificates.filter_map(Result::ok)),
                Err(error) => tracing::warn!("NODE_EXTRA_CA_CERTS can't be read: {error}"),
            }
        }
        // Stores hold some that can't be used, and one of those would fail the whole client.
        found.retain(|certificate| RootCertStore::empty().add(certificate.clone()).is_ok());
        found
    })
}

/// Reads the computer's certificates on a thread of its own, so that the first request doesn't wait for
/// them: a Mac's keychain takes a moment.
pub fn read_ahead() {
    std::thread::spawn(|| {
        told();
    });
}

/// A client that trusts them besides the certificates built in.
pub fn trusting(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    told()
        .iter()
        .filter_map(|certificate| reqwest::Certificate::from_der(certificate).ok())
        .fold(builder, |builder, certificate| builder.add_root_certificate(certificate))
}

/// How every client of the host that leaves this computer begins.
pub fn client() -> reqwest::ClientBuilder {
    trusting(reqwest::Client::builder())
}

/// The same for a connection that isn't reqwest's: the built-in roots and the ones told.
fn tls() -> Arc<ClientConfig> {
    static TLS: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    TLS.get_or_init(|| {
        let mut roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
        roots.add_parsable_certificates(told().iter().cloned());
        // As the websocket library makes its own when it is given none: with the one provider this program has.
        #[allow(deprecated)]
        let config = ClientConfig::builder().with_root_certificates(roots).with_no_client_auth();
        Arc::new(config)
    })
    .clone()
}

pub type Websocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Opens a websocket. The library's own way of doing it knows the built-in roots only.
pub async fn websocket<R: IntoClientRequest + Unpin>(request: R) -> Result<(Websocket, Response), tungstenite::Error> {
    websocket_with(request, None).await
}

/// [`websocket`] with limits of the caller's own.
pub async fn websocket_with<R: IntoClientRequest + Unpin>(request: R, config: Option<WebSocketConfig>) -> Result<(Websocket, Response), tungstenite::Error> {
    tokio_tungstenite::connect_async_tls_with_config(request, config, false, Some(Connector::Rustls(tls()))).await
}

/// What is wrong with a certificate, however deep the layers put it. An I/O error hands out what it wraps only here.
fn certificate<'a>(error: &'a (dyn Error + 'static)) -> Option<&'a CertificateError> {
    if let Some(rustls::Error::InvalidCertificate(why)) = error.downcast_ref::<rustls::Error>() {
        return Some(why);
    }
    match error.downcast_ref::<std::io::Error>() {
        Some(io) => io.get_ref().and_then(|inner| certificate(inner)),
        None => error.source().and_then(certificate),
    }
}

/// The variables that tell a program which certificates to trust besides its own.
pub const NAMED: [&str; 3] = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];

/// The ones of [`NAMED`] that are set to something for `host`: what a server program that Botkins starts is
/// given besides what it gets anyway. What its own settings say comes after these, and wins.
pub fn named_certificates(host: impl Fn(&str) -> Option<String>) -> impl Iterator<Item = (&'static str, String)> {
    NAMED.into_iter().filter_map(move |name| host(name).filter(|value| !value.is_empty()).map(|value| (name, value)))
}

/// Why a certificate was refused, when that is why nothing came: in words, since a code sends nobody to the right place.
pub fn certificate_failure(error: &(dyn Error + 'static)) -> Option<&'static str> {
    Some(match certificate(error)? {
        CertificateError::Expired | CertificateError::ExpiredContext { .. } => "its certificate has expired",
        CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => "its certificate isn't valid yet; check this computer's clock",
        CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => "its certificate is for another address",
        CertificateError::Revoked => "its certificate has been withdrawn",
        _ => "its certificate isn't trusted on this computer",
    })
}
