//! What the GitHub parts ask of the relay (desktop/desktop/runtime.mjs wires `link.getGithubInstallationToken`, `claimGithubDelivery`,
//! `createGithubInstallUrl`, `listGithubInstallations` and `unbindGithubInstallation` to the Link; `link/server.mjs` holds the bridge).
//!
//! A small trait with an answer for a host without a relay: whoever wires the host puts the real one in. A token is a secret and
//! is kept in a type that never prints.

use bk_base::{Error, Result, Value};
use bk_core::BoxFuture;

/// A GitHub token. It is shown to nobody: not by `Debug`, not in an error, not in a log. Only [`Token::expose`] gives it, to put in a header.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl Token {
    /// A token from text; nothing when the text is blank (as `token.trim()` is in JavaScript).
    pub fn new(text: &str) -> Option<Self> {
        let trimmed = bk_base::js::trim(text);
        (!trimmed.is_empty()).then(|| Self(trimmed.to_owned()))
    }

    /// The secret itself. Only for the one place that sends it.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(…)")
    }
}

/// How the relay answered a claim on a delivery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Claim {
    /// This computer holds the claim and may answer.
    Won,
    /// Another computer holds it.
    Lost,
}

/// The relay's side of GitHub, as the host uses it.
pub trait GithubRelay: Send + Sync {
    /// Whether the relay is switched on and connected.
    fn is_connected(&self) -> bool {
        false
    }

    /// An installation token for a repository, or nothing when the app is not installed there or there is no relay. `permissions` names
    /// what the token may do (`{ issues: "write", metadata: "read" }`); none: what the app has.
    fn installation_token(&self, _repo: &str, _permissions: Option<&Value>) -> BoxFuture<Result<Option<Token>>> {
        Box::pin(async { Ok(None) })
    }

    /// Claims a delivery so that only one of the owner's computers answers it.
    fn claim_delivery(&self, _delivery_id: &str) -> BoxFuture<Result<Claim>> {
        Box::pin(async { Ok(Claim::Won) })
    }

    /// A signed link, good for ten minutes, where the app (`app_slug`) is installed and bound to this computer.
    fn create_install_url(&self, _app_slug: &str) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("Relay is not enabled on this host. Enable remote access first.")) })
    }

    /// The installations the relay knows now: `{ ok, appSlug?, installations }`, or nothing when it cannot say.
    fn list_installations(&self) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }

    /// Ends an installation's binding on the relay: `{ ok, installations }`.
    fn unbind_installation(&self, _installation_id: i64) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }

    /// The repositories the workflows watch changed: tell the relay.
    fn repos_changed(&self, _repos: &[String]) {}

    /// Whether comments may fall back to the person's own sign-in changed: tell the relay.
    fn user_token_fallback_changed(&self, _allow: bool) {}
}

/// The relay of a host without one.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoRelay;

impl GithubRelay for NoRelay {}
