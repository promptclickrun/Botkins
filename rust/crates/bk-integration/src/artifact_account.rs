//! Claude artifacts use the same selected program, sign-in and environment as Plans.
use crate::claude_artifacts::ClaudeLinks;
use bk_base::{Error, Json, Result, Value};
use bk_claude::command::Env;
use bk_claude_artifacts::{Account, ClaudeArtifacts, Options};
use bk_core::{BoxFuture, Event, Feature, Registry, Workspace};
use bk_plans::{Plans, provider::Provider, providers::claude::Claude, registry::Providers};
use std::sync::{Arc, Mutex, Weak};
use tokio::{sync::Notify, task::JoinHandle};

struct Installed {
    providers: Weak<Providers>,
    provider: Claude,
}

impl Account for Installed {
    fn present(&self) -> bool {
        self.providers.upgrade().is_some_and(|providers| providers.require("claude").is_ok_and(|p| providers.is_enabled(p.as_ref())))
    }
    fn locate(&self) -> BoxFuture<Result<Option<String>>> {
        let cli = self.provider.cli();
        Box::pin(async move {
            match cli {
                Some(cli) => cli.locate().await,
                None => Ok(None),
            }
        })
    }
    fn status(&self) -> BoxFuture<Result<Value>> {
        if !self.present() {
            return Box::pin(async { Err(Error::new("Claude is unavailable.")) });
        }
        self.provider.status()
    }
    fn metered(&self) -> bool {
        self.provider.metered()
    }
    fn known_status(&self) -> Option<Value> {
        self.providers.upgrade()?.known_status("claude")
    }
    fn environment(&self) -> BoxFuture<Env> {
        let provider = self.provider.clone();
        Box::pin(async move { provider.env().await })
    }
}

// One in-flight refresh, with a single pending notification for changes
// received while probing. No polling and no account requests for an excluded provider.
struct Refresh {
    artifacts: Weak<ClaudeArtifacts>,
    changed: Arc<Notify>,
    running: Mutex<Option<JoinHandle<()>>>,
}

impl Feature for Refresh {
    fn start(&self, ws: &Arc<Workspace>) {
        let mut slot = self.running.lock().unwrap();
        if slot.is_some() {
            return;
        }
        let (changed, artifacts, stop) = (self.changed.clone(), self.artifacts.clone(), ws.closing().clone());
        *slot = Some(tokio::spawn(async move {
            loop {
                let Some(feature) = artifacts.upgrade() else { break };
                tokio::select! {
                    biased;
                    _ = stop.cancelled() => break,
                    _ = feature.check_availability(false) => {}
                }
                tokio::select! {
                    biased;
                    _ = stop.cancelled() => break,
                    // The event already invalidated the cache synchronously.
                    // A probe crossing that event may have refreshed it since.
                    _ = changed.notified() => {}
                }
            }
        }));
    }

    fn stop(&self, _: &Arc<Workspace>) -> BoxFuture<()> {
        let running = self.running.lock().unwrap().take();
        Box::pin(async move {
            if let Some(job) = running {
                job.abort();
                let _ = job.await;
            }
        })
    }
}

pub fn install(ws: &Arc<Workspace>, registry: &mut Registry, plans: &Plans, links: Arc<ClaudeLinks>) -> Arc<ClaudeArtifacts> {
    let account = Installed { providers: Arc::downgrade(plans.providers()), provider: plans.claude() };
    let feature = bk_claude_artifacts::install(ws, registry, Options { links, ..Options::new(Arc::new(account)) });
    ws.add_feature(watch(ws, &feature));
    feature
}

fn watch(ws: &Arc<Workspace>, feature: &Arc<ClaudeArtifacts>) -> Arc<Refresh> {
    let artifacts = Arc::downgrade(feature);
    let changed = Arc::new(Notify::new());
    let refresh = Arc::new(Refresh { artifacts: artifacts.clone(), changed: changed.clone(), running: Mutex::new(None) });
    let _ = ws.events.on(move |_, event| {
        if let Event::Told { name: "provider.changed", about } = event
            && matches!(about.text("provider"), None | Some("claude"))
            && let Some(artifacts) = artifacts.upgrade()
        {
            artifacts.invalidate();
            changed.notify_one();
        }
    });
    refresh
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    use bk_core::{Headless, Opening};
    use tokio::sync::{mpsc, oneshot};

    struct Probe(mpsc::Sender<oneshot::Sender<bool>>);

    impl Account for Probe {
        fn locate(&self) -> BoxFuture<Result<Option<String>>> {
            Box::pin(async { Ok(Some("fixture".into())) })
        }
        fn status(&self) -> BoxFuture<Result<Value>> {
            let sender = self.0.clone();
            Box::pin(async move {
                let (reply, account) = oneshot::channel();
                sender.send(reply).await.unwrap();
                let connected = account.await.unwrap();
                Ok(json!({"installed":true,"connected":connected,"plan":"Claude Pro"}))
            })
        }
        fn metered(&self) -> bool {
            false
        }
        fn environment(&self) -> BoxFuture<Env> {
            Box::pin(async { Env::new() })
        }
    }

    #[tokio::test]
    async fn provider_changes_hide_old_tools_immediately_and_coalesce_during_a_probe() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().join("data"),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: Default::default(),
        })
        .unwrap();
        let (send, mut asks) = mpsc::channel(1);
        let feature = bk_claude_artifacts::install(&ws, &mut Registry::default(), Options::new(Arc::new(Probe(send))));
        let refresh = watch(&ws, &feature);
        let change = |id: &str| ws.tell(Event::Told { name: "provider.changed", about: json!({"provider":id}) });
        let probe = || async { tokio::time::timeout(std::time::Duration::from_secs(5), feature.check_availability(false)).await.unwrap() };
        refresh.start(&ws);
        let mut next = async || tokio::time::timeout(std::time::Duration::from_secs(5), asks.recv()).await.unwrap().unwrap();
        next().await.send(true).unwrap();
        assert!(probe().await.available);
        change("copilot");
        assert!(feature.is_available_sync());
        change("claude");
        assert!(!feature.is_available_sync());
        let old = next().await;
        for _ in 0..10 {
            change("claude");
        }
        old.send(true).unwrap();
        next().await.send(false).unwrap();
        assert!(!probe().await.available);
        assert!(!feature.is_available_sync());
        change("claude");
        let pending = next().await;
        refresh.stop(&ws).await;
        assert!(pending.is_closed());
        assert!(asks.try_recv().is_err());
    }
}
