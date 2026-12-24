//! A company's proxy opens TLS and signs with a certificate of its own, which the computer was told to trust. What
//! asks GitHub about updates gets through behind one, trusts nothing else, and says what is wrong when it can't.
#![cfg(unix)]

use std::{sync::Arc, time::Duration};

use bk_care::web::{Net, Web, WebRequest};
use bk_service::{
    helper::{HttpPage, Page},
    release::{Fetch, Http},
};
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

    /// A server whose certificate this one signed for `name`. Answers its address.
    async fn serve(&self, name: &str, expired: bool) -> String {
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
        let address = format!("https://{}/", listener.local_addr().expect("an address"));
        let acceptor = TlsAcceptor::from(Arc::new(config));
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                // A client that refuses the certificate ends it here.
                let Ok(mut stream) = acceptor.accept(stream).await else { continue };
                let _ = stream.read(&mut [0; 4096]).await;
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nlocation: /there\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok").await;
                let _ = stream.shutdown().await;
            }
        });
        address
    }
}

/// What each of the three that ask about updates says of an address: what came, or why nothing did.
async fn asked(address: &str, folder: &std::path::Path) -> [Result<String, String>; 3] {
    let request = WebRequest::new("GET", address, Duration::from_secs(10));
    let check = Net::new().send(request).await.map(|answer| answer.status.to_string());
    let file = folder.join(bk_base::random_bytes::<8>().map(|byte| format!("{byte:02x}")).concat());
    let download = Http::new("Botkins").get(address, &file).await.map(|status| status.to_string());
    let page = HttpPage::default().location(address).await;
    [check, download, page]
}

#[test]
fn an_update_trusts_what_the_computer_was_told_to_trust_and_nothing_else() {
    let (store, named, stranger) = (Authority::new("in the store"), Authority::new("named by the person"), Authority::new("nobody was told"));
    let folder = tempfile::tempdir().expect("a folder");
    let (in_store, in_file) = (folder.path().join("store.pem"), folder.path().join("extra.pem"));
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
            let address = authority.serve("127.0.0.1", false).await;
            assert_eq!(asked(&address, folder.path()).await, [Ok("200".to_owned()), Ok("200".to_owned()), Ok("/there".to_owned())]);
        }
        for (address, why) in [
            (stranger.serve("127.0.0.1", false).await, "its certificate isn't trusted on this computer"),
            (named.serve("elsewhere.example", false).await, "its certificate is for another address"),
            (named.serve("127.0.0.1", true).await, "its certificate has expired"),
        ] {
            assert_eq!(asked(&address, folder.path()).await, [Err(why.to_owned()), Err(why.to_owned()), Err(why.to_owned())]);
        }
    });
}
