//! GitHub over the relay. The Botkins app on GitHub knows this computer by its room there: through it
//! come what happened in the repositories that are watched, and the tokens that the app writes with.
//!
//! Follows the GitHub wiring of desktop/desktop/runtime.mjs.

use std::sync::{Arc, Weak};

use bk_base::{Error, Json, Result, Value, json, now_ms};
use bk_core::BoxFuture;
use bk_gate::relay::Relay;
use bk_github::{
    feature::GithubFeature,
    relay::{Claim, GithubRelay, Token},
};
use bk_relay::relay::{Hooks, RelayHost, wire::github::install_url};

use super::Around;

struct OverRelay {
    relay: Weak<Relay>,
    around: Arc<Around>,
}

impl OverRelay {
    fn host(&self) -> Option<Arc<RelayHost>> {
        self.relay.upgrade()?.host()
    }
}

impl GithubRelay for OverRelay {
    fn is_connected(&self) -> bool {
        self.host().is_some_and(|host| host.connected())
    }

    fn installation_token(&self, repo: &str, permissions: Option<&Value>) -> BoxFuture<Result<Option<Token>>> {
        let (host, repo, permissions) = (self.host(), repo.to_owned(), permissions.cloned());
        Box::pin(async move {
            let Some(host) = host else { return Ok(None) };
            Ok(host.get_github_installation_token(&repo, permissions).await.as_deref().and_then(Token::new))
        })
    }

    fn claim_delivery(&self, delivery: &str) -> BoxFuture<Result<Claim>> {
        let (host, delivery) = (self.host(), delivery.to_owned());
        Box::pin(async move {
            let Some(host) = host else { return Ok(Claim::Lost) };
            Ok(if host.claim_github_delivery(&delivery).await.yes("claimed") { Claim::Won } else { Claim::Lost })
        })
    }

    fn create_install_url(&self, slug: &str) -> BoxFuture<Result<Value>> {
        let (host, link, slug) = (self.host(), self.around.link(), slug.to_owned());
        Box::pin(async move {
            if let Some(host) = host {
                return host.create_github_install_url(Some(slug)).await;
            }
            // The room is this computer's own, whether the relay is there now or not.
            let link = link.ok_or_else(|| Error::new("Botkins is closing"))?;
            install_url(&link.store.relay_key(), &slug, now_ms())
        })
    }

    fn list_installations(&self) -> BoxFuture<Result<Value>> {
        let host = self.host();
        Box::pin(async move {
            match host {
                Some(host) => host.list_github_installations().await,
                None => Ok(json!({"ok": false, "appSlug": "botkins-agent", "installations": []})),
            }
        })
    }

    fn unbind_installation(&self, installation: i64) -> BoxFuture<Result<Value>> {
        let host = self.host();
        Box::pin(async move {
            let host = host.ok_or_else(|| Error::new("Relay is not connected."))?;
            host.unbind_github_installation(&json!(installation)).await
        })
    }

    fn repos_changed(&self, repos: &[String]) {
        if let Some(host) = self.host() {
            host.set_github_repos(repos.iter().map(|repo| repo.as_str().into()).collect());
        }
    }

    fn user_token_fallback_changed(&self, allow: bool) {
        if let Some(host) = self.host() {
            host.set_github_allow_user_token_proof(allow);
        }
    }
}

/// What the relay says of GitHub goes to the feature.
struct Told {
    github: Weak<GithubFeature>,
    runtime: tokio::runtime::Handle,
}

impl Told {
    fn soon<F: Future<Output = ()> + Send + 'static>(&self, work: impl FnOnce(Arc<GithubFeature>) -> F) {
        if let Some(github) = self.github.upgrade() {
            self.runtime.spawn(work(github));
        }
    }
}

impl Hooks for Told {
    fn changed(&self, connected: bool) {
        // The installations are asked for before the repositories are said: only a room without one
        // may offer the person's own sign-in.
        self.soon(move |github| async move {
            github.on_relay_state(connected);
            if connected {
                github.ask_installations().await;
            }
        });
    }

    fn github_delivery(&self, frame: &Value) {
        let frame = frame.clone();
        self.soon(|github| async move {
            github.on_delivery(&frame).await;
        });
    }

    fn github_installations(&self, info: &Value) {
        let info = info.clone();
        self.soon(|github| async move { github.on_installations(&info) });
    }

    fn has_github_proof(&self) -> bool {
        self.github.strong_count() > 0
    }

    fn github_proof(&self, _repos: Vec<String>) -> Option<std::pin::Pin<Box<dyn Future<Output = Option<Value>> + Send>>> {
        let github = self.github.upgrade()?;
        Some(Box::pin(async move { github.auth.get_auth_token().await.map(|token| json!({"githubToken": token.expose()})) }))
    }
}

/// Joins GitHub and the relay.
pub fn join(around: &Arc<Around>, relay: &Arc<Relay>, github: &Arc<GithubFeature>) {
    github.set_relay(Arc::new(OverRelay { relay: Arc::downgrade(relay), around: around.clone() }));
    relay.set_hooks(Arc::new(Told { github: Arc::downgrade(github), runtime: tokio::runtime::Handle::current() }));
    let known = Arc::downgrade(github);
    // A new connection with the relay is told anew what is watched here.
    relay.on_new(move |host| {
        let Some(github) = known.upgrade() else { return };
        host.set_github_installations(github.known_installations());
        host.set_github_allow_user_token_proof(github.falls_back_to_the_person());
        host.set_github_repos(github.subscribed_repos().into_iter().map(Value::from).collect());
    });
}
