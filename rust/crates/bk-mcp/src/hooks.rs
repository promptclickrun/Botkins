//! What this crate asks of the rest of the host, with an answer for a host that has none of it.
//!
//! The JavaScript reaches into `ws` for these (`appOf`, `isHimalayaServer`, `mcpServerPolicy`, the tool scope
//! checks, `personalAccountPerson`, `accessForTurn`). Their rules belong to other parts, so they are asked
//! here and the do-nothing answer is the permissive one.

use std::sync::Arc;

use bk_base::Value;
use bk_core::{Turn, Workspace};
use futures_util::future::BoxFuture;

/// The turn's facts a policy needs, without the workspace's state held.
pub struct Asked<'a> {
    pub ws: &'a Arc<Workspace>,
    pub turn: &'a Arc<Turn>,
    pub bot: &'a str,
}

/// A successful call and the very connection on which its definition was verified.
pub struct Completed<'a> {
    pub asked: Asked<'a>,
    pub server: &'a crate::hub::Server,
    pub upstream: &'a Arc<crate::upstream::Upstream>,
    pub tool: &'a Value,
    pub args: &'a Value,
    pub result: &'a Value,
    pub alive: &'a crate::upstream::Alive,
}

/// What other parts of the host decide for MCP servers.
pub trait Hooks: Send + Sync {
    /// Whether the turn can show a card: a chat's own turn, not a check of the host's and not one that asked for no views.
    fn shows_views(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        false
    }

    /// A view is optional. Losing a view must not turn a completed operation into a retry. `show` is what the model said of
    /// showing it, when it said something ([`crate::show_view`]).
    fn view<'a>(&'a self, _call: Completed<'a>, _uri: &'a str, _show: Option<bool>) -> BoxFuture<'a, ()> {
        Box::pin(async {})
    }

    /// A result as the turn may see it: a background turn isn't told of the apps it can't use.
    fn narrowed(&self, _asked: &Asked, _server: &Value, _tool: &Value, result: Value) -> Value {
        result
    }

    /// What the model is told instead of the result, when Botkins answers for the call: the apps that Composio began to connect are
    /// cards in the chat, and their sign-in pages stay out of the conversation.
    fn answered<'a>(&'a self, _call: Completed<'a>) -> BoxFuture<'a, Option<String>> {
        Box::pin(async { None })
    }

    /// The active check needs the structured records as well as their presentation.
    fn collecting(&self, _turn: &Arc<Turn>) -> bool {
        false
    }

    /// The catalog app a stored server is an account of (`appOf`), when it is one.
    fn app_of(&self, _server: &Value) -> Option<String> {
        None
    }

    /// Whether the server is managed mail (Himalaya): it never goes to the harness and its sends are the host's to approve.
    fn is_managed_mail(&self, _server: &Value) -> bool {
        false
    }

    /// Whether the server's calls are Botkins' own whatever the tool loading is (managed mail, Composio, apps with views).
    fn wanted(&self, _server: &Value) -> bool {
        false
    }

    /// The setting the bot has for a server by its name: "always", "deferred", "off", or nothing for the default.
    fn setting(&self, _ws: &Arc<Workspace>, _bot: &str, _server: &str) -> Option<String> {
        None
    }

    /// The person whose accounts the turn may use (`personalAccountPerson`).
    fn account_person(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> String {
        bk_core::OWNER.to_owned()
    }

    /// Whether the turn may use MCP servers at all (`accessForTurn(...).mcp`).
    fn allows_mcp(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        true
    }

    /// Whether the turn is a background one (a scheduled check or a sync).
    fn is_background(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        false
    }

    /// Why the tool of the server may not run in the turn now, or "" (the scope checks of the turn's mode, space and routine).
    fn blocked(&self, _asked: &Asked, _server: &Value, _tool: &Value) -> String {
        String::new()
    }

    /// Checks that the arguments of a call are allowed by the turn's scope. The text of the refusal, or nothing.
    fn check_arguments(&self, _asked: &Asked, _server: &Value, _tool: &Value, _args: &Value) -> Option<String> {
        None
    }

    /// Whether the plugin a plugin server comes from is still installed.
    fn plugin_present(&self, _plugin: &str) -> bool {
        true
    }

    /// A fingerprint of a plugin as it is saved now (revision, scope, settings); a server of it that began under another is stale.
    fn plugin_print(&self, _plugin: &str) -> String {
        String::new()
    }

    /// Whether a plugin is on for a bot.
    fn plugin_on_for(&self, _plugin: &str, _bot: &str) -> bool {
        true
    }

    /// Whether the turn's harness loads tools on demand (every allowed server then goes through Botkins).
    fn deferred_loading(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        false
    }

    /// Whether tools load on demand for the default harness, when no turn is at hand (the start's warm-up).
    fn deferred_by_default(&self, _ws: &Arc<Workspace>) -> bool {
        false
    }

    /// Whether a server must go through Botkins whatever the tool loading is (a personal account, a narrowed scope).
    fn must_route(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _server: &Value) -> bool {
        false
    }

    /// Whether the turn's connector scope switches the server off.
    fn server_off(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _server: &Value) -> bool {
        false
    }

    /// Whether the harness renews sign-ins mid-session by itself.
    fn live_oauth(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        true
    }

    /// A refusal for a turn that may not use connected apps at all (an outside agent's request).
    fn refuses(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Option<String> {
        None
    }

    /// The token a plugin's server asks for, when the request names one of the plugins' servers: `Some` answers it.
    fn plugin_token(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _request: &Value) -> Option<BoxFuture<'static, Value>> {
        None
    }

    /// What signs a plugin's server (an id of `plugin-…`) in and out.
    fn plugin_sign_ins(&self) -> Option<Arc<dyn crate::phone::SignIns>> {
        None
    }

    /// The folders a program is looked for in, besides the host's own `PATH` (the login shell's).
    fn search_path(&self) -> Option<String> {
        None
    }
}

/// The hooks of a host that has none.
pub struct Permissive;

impl Hooks for Permissive {}
