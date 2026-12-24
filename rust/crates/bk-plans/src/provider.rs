//! What a model provider is to the rest of the host. Follows `ModelProvider` in
//! `desktop/desktop/providers/provider.mjs`, cut to the plan side: a provider here has no sessions,
//! tools or events, only an account (status, sign-in, sign-out), models, usage, settings and the
//! command-line tool behind it.

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Result, Value};
use bk_core::BoxFuture;

use crate::{resolver::ProviderCli, updates::Install};

/// An answer that is ready.
pub fn ready<T: Send + 'static>(value: T) -> BoxFuture<T> {
    Box::pin(async move { value })
}

/// How a provider's command-line tool is found, installed and updated.
#[derive(Clone, Debug, Default)]
pub struct CliInfo {
    /// The program's name.
    pub command: String,
    /// The tool comes inside the app: nothing is updated here.
    pub bundled: bool,
    pub install: Install,
    /// The arguments that make the tool print its version.
    pub version_args: Vec<String>,
}

/// Opens a sign-in page in the person's browser on this computer.
pub type Open = Arc<dyn Fn(String) -> BoxFuture<Result<()>> + Send + Sync>;
/// Shows a one-time code and the page the person types it on.
pub type Device = Arc<dyn Fn(String, String) -> BoxFuture<()> + Send + Sync>;

/// How a sign-in reaches the person.
#[derive(Clone, Default)]
pub struct SignInWay {
    /// The page opens in a browser on this computer.
    pub open: Option<Open>,
    /// A host with no browser shows a code and a page to open on any device.
    pub device: Option<Device>,
    /// Who started it, so that only they can cancel it.
    pub owner: Option<String>,
}

/// What is given to connect one model service of a provider that holds several (OpenCode).
#[derive(Clone, Default)]
pub struct ServiceOptions {
    pub key: Option<String>,
    pub method: Option<String>,
    pub open: Option<Open>,
}

/// A model provider.
pub trait Provider: Send + Sync {
    fn id(&self) -> &str;
    fn name(&self) -> String;
    fn description(&self) -> String;

    /// Whether the provider is on until the person says otherwise.
    fn default_enabled(&self) -> bool {
        true
    }
    /// A harness runs other providers' models and has none of its own.
    fn harness(&self) -> bool {
        false
    }

    /// The account: `{ installed, connected, signIn, signOut, … }`.
    fn status(&self) -> BoxFuture<Result<Value>>;
    /// The person asked for the providers anew: what one remembers of its status is asked again.
    fn forget_status(&self) {}
    /// What a provider that is switched off still says without being asked anything (a key
    /// provider's settings), or none.
    fn dormant(&self) -> Option<Value> {
        None
    }
    /// The models, as `{ id, name, … }` entries.
    fn models(&self) -> BoxFuture<Result<Vec<Value>>>;
    /// Called before the models are asked for again after an explicit refresh.
    fn refresh_models(&self) -> BoxFuture<Result<()>> {
        ready(Ok(()))
    }
    /// The agents the person has with this provider already, as Botkins could make bots of them:
    /// `{ name, title, description, instructions, model?, modelName?, missingModel?, file?, ownTools }`.
    fn agents(&self) -> BoxFuture<Result<Vec<Value>>> {
        ready(Ok(Vec::new()))
    }
    /// How much of the plan is used, or none when the provider has no such thing.
    fn usage(&self) -> BoxFuture<Result<Option<Value>>> {
        ready(Ok(None))
    }
    /// The account as the provider knows it: `{ connected, type? }`.
    fn auth(&self) -> BoxFuture<Result<Value>> {
        let status = self.status();
        Box::pin(async move {
            let status = status.await?;
            let connected = status.get("connected").cloned().unwrap_or(Value::Null);
            Ok(match status.get("plan").filter(|plan| !plan.is_null()) {
                Some(plan) => bk_base::json!({ "connected": connected, "type": plan }),
                None => bk_base::json!({ "connected": connected }),
            })
        })
    }
    /// Signs in through the person's browser, or with a one-time code. Returns when it is over.
    fn sign_in(&self, _way: SignInWay) -> BoxFuture<Result<()>> {
        Box::pin(async move { Err(unsupported("signing in from Botkins")) })
    }
    /// The command of the provider's own program that signs in (`grok login`), which runs in a
    /// terminal. None when signing in isn't done that way.
    fn sign_in_command(&self) -> Option<String> {
        None
    }
    /// Ends a sign-in that is open. `owner` is who asks; none means anyone.
    fn cancel_sign_in(&self, _owner: Option<&str>) -> BoxFuture<()> {
        ready(())
    }
    /// Removes the saved sign-in of an account that Botkins can't sign out the usual way. The
    /// function removes the token Botkins itself kept and says whether it did.
    fn disconnect_account(&self, _remove_token: Box<dyn FnOnce() -> bool + Send>) -> BoxFuture<Result<()>> {
        let name = self.name();
        Box::pin(async move { Err(Error::new(format!("{name} has no account to disconnect."))) })
    }
    /// The model services of a provider that holds several, found by `query`.
    fn services(&self, _query: &str) -> BoxFuture<Result<Value>> {
        ready(Ok(Value::Array(Vec::new())))
    }
    /// Connects one model service.
    fn connect_service(&self, _service: &str, _options: ServiceOptions) -> BoxFuture<Result<Value>> {
        Box::pin(async move { Err(unsupported("connecting model services")) })
    }
    /// Finishes a service's sign-in with the code the person copied.
    fn finish_service(&self, _service: &str, _attempt: &str, _code: &Value) -> BoxFuture<Result<Value>> {
        Box::pin(async move { Err(unsupported("connecting model services")) })
    }
    /// Ends the sign-in of a service that is open.
    fn cancel_service(&self, _service: &str) -> BoxFuture<Result<()>> {
        ready(Ok(()))
    }
    /// Removes a service.
    fn disconnect_service(&self, _service: &str) -> BoxFuture<Result<()>> {
        Box::pin(async move { Err(unsupported("connecting model services")) })
    }
    /// Signs out. A provider that can't says so.
    fn sign_out(&self) -> BoxFuture<Result<()>> {
        Box::pin(async move { Err(unsupported("signing out from Botkins")) })
    }
    /// Work of its own is running (a sign-in, a turn): a command change or an update waits for it.
    fn is_busy(&self) -> bool {
        false
    }
    /// The provider's settings were given. None when it has none.
    fn configure(&self, _config: &Value) -> Option<Result<Value>> {
        None
    }
    /// Stops what the provider keeps running.
    fn stop(&self) -> BoxFuture<()> {
        ready(())
    }
    /// The finder of its command-line tool, when it has one.
    fn cli(&self) -> Option<Arc<ProviderCli>> {
        None
    }
    fn cli_info(&self) -> Option<CliInfo> {
        None
    }
    /// The version of the tool as the provider itself reports it, before asking the program.
    fn tool_version(&self, _binary: Option<&str>) -> BoxFuture<Option<String>> {
        ready(None)
    }
    /// The tool is a runtime the provider chooses itself (Copilot's), told of beside it in Settings.
    fn has_runtime(&self) -> bool {
        false
    }
    /// That runtime: the one running, else the one that would be. None when there is nothing to say.
    fn runtime(&self) -> BoxFuture<Option<Value>> {
        ready(None)
    }
    /// What is said of the one running now. None when none runs.
    fn running_runtime(&self) -> Option<Option<Value>> {
        None
    }
    /// The folder the provider keeps its own files in, for the sign-in code to look at.
    fn home(&self) -> Option<PathBuf> {
        None
    }
}

/// What the base provider says to what it can't do (`unsupported` in providers/provider.mjs).
pub fn unsupported(what: &str) -> Error {
    Error::new(format!("This model provider doesn't support {what}."))
}

/// A refusal in the words the JavaScript host uses for a provider that doesn't exist.
pub fn unknown_provider() -> Error {
    Error::new("Unknown model provider")
}
