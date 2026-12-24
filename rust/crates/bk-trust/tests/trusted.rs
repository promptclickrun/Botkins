//! A client gets through to what the built-in roots, the computer's store or `NODE_EXTRA_CA_CERTS` vouch for,
//! to nothing else, and says what is wrong with a certificate it refuses.
#![cfg(unix)]

use std::sync::Arc;

use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, date_time_ymd};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        ServerConfig,
        crypto::ring,
        pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer},
    },
};

struct Authority {
    pem: String,
    issuer: Issuer<'static, KeyPair>,
}

impl Authority {
    fn new(name: &str) -> Self {
        let key = KeyPair::generate().expect("a key");
        let mut params = CertificateParams::default();
        params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        params.distinguished_name.push(DnType::CommonName, name);
        let pem = params.self_signed(&key).expect("signed").pem();
        Self { pem, issuer: Issuer::new(params, key) }
    }

    /// A server whose certificate this one signed for `name`. Answers its address, after the `https://`.
    async fn serve(&self, name: &str, expired: bool, websocket: bool) -> String {
        let key = KeyPair::generate().expect("a key");
        let mut params = CertificateParams::new(vec![name.to_owned()]).expect("a name");
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        if expired {
            (params.not_before, params.not_after) = (date_time_ymd(2001, 1, 1), date_time_ymd(2002, 1, 1));
        }
        let certificate = params.signed_by(&key, &self.issuer).expect("signed");
        // The test's own server. rustls calls its ring library old, and it is the one this workspace builds.
        #[allow(deprecated)]
        let config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("the versions")
            .with_no_client_auth()
            .with_single_cert(vec![certificate.der().clone()], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.serialize_der())))
            .expect("the pair");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a port");
        let address = listener.local_addr().expect("an address").to_string();
        let acceptor = TlsAcceptor::from(Arc::new(config));
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                // A client that refuses the certificate ends it here.
                let Ok(mut stream) = acceptor.accept(stream).await else { continue };
                if websocket {
                    drop(tokio_tungstenite::accept_async(stream).await);
                    continue;
                }
                let _ = stream.read(&mut [0; 4096]).await;
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok").await;
                let _ = stream.shutdown().await;
            }
        });
        address
    }
}

/// What a request and a websocket to `address` come to: the status of each, or why its certificate was refused.
async fn asked(authority: &Authority, name: &str, expired: bool) -> [Result<u16, &'static str>; 2] {
    let client = bk_trust::client().build().expect("a client");
    let request = match client.get(format!("https://{}/", authority.serve(name, expired, false).await)).send().await {
        Ok(answer) => Ok(answer.status().as_u16()),
        Err(error) => Err(bk_trust::certificate_failure(&error).expect("a certificate failure")),
    };
    let socket = match bk_trust::websocket(format!("wss://{}/", authority.serve(name, expired, true).await)).await {
        Ok((_, answer)) => Ok(answer.status().as_u16()),
        Err(error) => Err(bk_trust::certificate_failure(&error).expect("a certificate failure")),
    };
    [request, socket]
}

#[test]
fn a_client_trusts_what_the_computer_was_told_to_trust_and_nothing_else() {
    let (store, named, stranger) = (Authority::new("in the store"), Authority::new("named by the person"), Authority::new("nobody was told"));
    let folder = std::env::temp_dir().join(format!("bk-trust-{}", std::process::id()));
    std::fs::create_dir_all(&folder).expect("a folder");
    let (in_store, in_file) = (folder.join("store.pem"), folder.join("extra.pem"));
    std::fs::write(&in_store, &store.pem).expect("written");
    // With something in it that is no certificate, as stores have: that one is left out, not everything.
    std::fs::write(&in_file, format!("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n{}", named.pem)).expect("written");
    // SAFETY: this file holds this one test, and nothing else reads or writes the environment yet.
    unsafe {
        // How the system's own tools are told of another store than the computer's.
        std::env::set_var("SSL_CERT_FILE", &in_store);
        std::env::remove_var("SSL_CERT_DIR");
        std::env::set_var("NODE_EXTRA_CA_CERTS", &in_file);
        for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] {
            std::env::remove_var(name);
        }
    }
    tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime").block_on(async {
        for authority in [&store, &named] {
            assert_eq!(asked(authority, "127.0.0.1", false).await, [Ok(200), Ok(101)]);
        }
        for (authority, name, expired, why) in [
            (&stranger, "127.0.0.1", false, "its certificate isn't trusted on this computer"),
            (&named, "elsewhere.example", false, "its certificate is for another address"),
            (&named, "127.0.0.1", true, "its certificate has expired"),
        ] {
            assert_eq!(asked(authority, name, expired).await, [Err(why), Err(why)]);
        }
    });
    let _ = std::fs::remove_dir_all(folder);
}
