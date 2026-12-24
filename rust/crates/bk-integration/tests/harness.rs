//! HTTP on the listener Next uses, with no production providers or external traffic.
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

use bk_base::json;
use bk_gateway::{Gateway, GatewayOptions, HttpClient, HttpFuture, HttpRequest, HttpResponse};
use bk_integration::harness::{BillingUpdate, configure};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Upstream(Mutex<Vec<Option<String>>>);

impl HttpClient for Upstream {
    fn send(&self, request: HttpRequest, _: CancellationToken) -> HttpFuture {
        self.0.lock().unwrap().push(request.headers.get("authorization").cloned());
        Box::pin(async {
            Ok(HttpResponse {
                status: 200,
                headers: Default::default(),
                body: Box::pin(futures_util::stream::once(async { Ok(bytes::Bytes::from_static(b"{}")) })),
            })
        })
    }
}

#[tokio::test]
async fn one_gateway_observes_rotation_revocation_and_local_billing() -> anyhow::Result<()> {
    let root = tempfile::tempdir()?;
    let upstream = Arc::new(Upstream::default());
    let gateway = Gateway::start_with(GatewayOptions { codex_home: Some(root.path().to_owned()), ..Default::default() }, upstream.clone(), None).await?;
    let generation = Arc::new(AtomicUsize::new(0));
    let key = generation.clone();
    let updates = Arc::new(Mutex::new(Vec::new()));
    let received = updates.clone();
    configure(
        &gateway,
        Arc::new(move |id| {
            assert!(matches!(id, "openrouter" | "openai-api"));
            ["first", "second", ""].get(key.load(Ordering::SeqCst)).map(|s| s.to_string())
        }),
        Arc::new(|_, _, _| None),
        None,
        None,
        None,
        Arc::new(move |update| received.lock().unwrap().push(update)),
    );
    let client = reqwest::Client::builder().no_proxy().build()?;
    let send = |id| {
        client
            .post(format!("{}/key/{id}/chat/completions", gateway.base_url()))
            .bearer_auth(gateway.secret())
            .json(&json!({"model":"m","messages":[{"role":"user","content":"hello"}],"stream":false}))
            .send()
    };
    for (index, status) in [200, 200, 503].into_iter().enumerate() {
        generation.store(index, Ordering::SeqCst);
        assert_eq!(send("openrouter").await?.status(), status);
    }
    for (url, local) in [("http://127.0.0.1:11434/v1", true), ("https://example.com/v1", false)] {
        gateway.keyed().settings.configure("openai-api", &json!({"baseUrl":url,"models":[{"id":"m"}]}))?;
        if !local {
            assert_eq!(send("openai-api").await?.status(), 503);
            generation.store(1, Ordering::SeqCst);
        }
        assert_eq!(send("openai-api").await?.status(), 200);
        assert_eq!(updates.lock().unwrap().pop(), Some(BillingUpdate::Local { provider: "openai-api".into(), local }));
    }
    assert_eq!(*upstream.0.lock().unwrap(), [Some("Bearer first".into()), Some("Bearer second".into()), None, Some("Bearer second".into())]);
    gateway.shutdown().await;
    Ok(())
}
