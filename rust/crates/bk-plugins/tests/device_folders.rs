//! A folder that a paired device names is checked before the plugins feature reads it, however the path starts.

use std::sync::{Arc, Mutex};

use bk_base::{Error, Result, json};
use bk_core::{Args, Call, Caller, Device, Headless, Opening, Registry, Workspace};
use bk_plugins::feature::{self, services::Extras};
use tokio_util::sync::CancellationToken;

/// A folder browser that shows nothing, and remembers what it was asked.
#[derive(Default)]
struct Closed(Mutex<Vec<String>>);

#[async_trait::async_trait]
impl Extras for Closed {
    async fn allowed_folder(&self, path: &str) -> Result<String> {
        self.0.lock().unwrap().push(path.to_owned());
        Err(Error::new("That folder can't be chosen."))
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_marketplace_folder_that_a_device_names_is_checked_first() {
    let dir = tempfile::tempdir().unwrap();
    let opening =
        Opening { dir: dir.path().into(), version: "1.0.0".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() };
    let ws = Workspace::open(opening).unwrap();
    let closed = Arc::new(Closed::default());
    ws.services.put::<dyn Extras>(closed.clone());
    let mut registry = Registry::default();
    feature::install(&ws, &mut registry).unwrap();
    ws.set_registry(registry);

    // Windows reads the second from the current drive: it is a folder to the handler, so it is one to the check.
    let named: &[&str] = if cfg!(windows) { &["/no/such/folder", r"\no\such\folder"] } else { &["/no/such/folder"] };
    for path in named {
        let caller = Caller { person: "owner".into(), device: Some(Device { id: "d".into(), kind: "phone".into() }) };
        let call = Call { ws: ws.clone(), method: "plugins.addMarketplace".into(), args: Args(vec![json!(path)]), caller, cancel: CancellationToken::new() };
        let refused = ws.call(call).await.unwrap_err();
        assert_eq!(refused.message(), "That folder can't be chosen.", "{path}");
    }
    assert_eq!(closed.0.lock().unwrap().as_slice(), named.iter().map(|path| (*path).to_owned()).collect::<Vec<String>>().as_slice());
}
