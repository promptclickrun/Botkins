//! The calls of the plans and keys: the handlers of `runtime.mjs` for the model providers, with the same
//! names, the same places for each argument, the same checks and the same answers and sentences.
//!
//! [`install`] puts the plans in the host: the feature, the calls and the field `providers` that the
//! apps see (`{ revision, cliUpdates? }`, from `Workspace.snapshot`).

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Call, Registry, Workspace};

use crate::{
    plans::{Config, Plans},
    provider::{Provider, ServiceOptions},
    registry::Providers,
    resolver::provider_cli_setup,
    signin::PHONE_PATIENCE_MS,
};

/// Puts the plans in the host with the usual set-up: the data folder of the workspace, the real web.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Plans> {
    match install_with(ws, registry, Config::new(ws.dir().to_path_buf(), ws.version())) {
        Ok(plans) => plans,
        Err(error) => {
            // Without any provider there is nothing to show; the calls would answer with this.
            tracing::error!("Model plans: {error}");
            std::process::abort()
        }
    }
}

/// Puts the plans in the host with the set-up given.
pub fn install_with(ws: &Arc<Workspace>, registry: &mut Registry, config: Config) -> Result<Arc<Plans>> {
    let plans = Plans::new(ws, config)?;
    {
        let (enabled_ws, changed) = (Arc::downgrade(ws), plans.clone());
        plans.providers().configure(
            Some(Arc::new(move |provider| {
                let Some(ws) = enabled_ws.upgrade() else { return provider.default_enabled() };
                let state = ws.read();
                Providers::enabled_in(state.settings(), provider)
            })),
            // A provider that was slow to start has answered: the page looks at the providers and models again.
            Some(Arc::new(move || changed.revision_changed())),
        );
    }
    ws.add_feature(plans.clone());
    ws.put_plans(plans.clone());
    ws.services.put(plans.clone());
    register(&plans, registry);
    let shown = plans.clone();
    registry.show("providers", &["providers", "settings"], move |_, state| {
        let mut out = Map::new();
        out.put("revision", shown.revision());
        let updates = shown.updates_summary(Some(state.settings()));
        if !updates.is_empty() {
            out.put("cliUpdates", updates);
        }
        Value::Object(out)
    });
    Ok(plans)
}

/// What a call to the option `key` of an options object says, when it is text.
fn text_option(options: &Value, key: &str) -> Option<String> {
    options.at(key).as_str().map(str::to_owned)
}

fn id_of(call: &Call, at: usize) -> String {
    call.args.string(at)
}

fn register(plans: &Arc<Plans>, registry: &mut Registry) {
    // The account behind a model provider. Without an id these act on the default provider.
    let me = plans.clone();
    registry.call("auth", move |call| {
        let provider = me.providers().get(call.args.text(0).unwrap_or("")).clone();
        async move { provider.auth().await }
    });
    let me = plans.clone();
    registry.call("signIn", move |call| {
        let me = me.clone();
        async move {
            let provider = me.providers().get(call.args.text(0).unwrap_or("")).clone();
            let outcome = async {
                provider.sign_in(me.sign_in_way()).await?;
                if provider.id() == "copilot" {
                    me.enable(provider.id()).await;
                }
                Ok::<(), Error>(())
            }
            .await;
            // Also after a failure: a sign-in the person finished elsewhere still counts.
            me.provider_changed(Some(provider.id())).await;
            outcome?;
            Ok(Value::Null)
        }
    });
    let me = plans.clone();
    registry.call("cancelSignIn", move |call| {
        let provider = me.providers().get(call.args.text(0).unwrap_or("")).clone();
        async move {
            provider.cancel_sign_in(None).await;
            Ok(Value::Null)
        }
    });
    // A token kept for the provider goes too (signIns.signOut), then the provider's own sign-in.
    let me = plans.clone();
    registry.call("signOut", move |call| {
        let (me, id) = (me.clone(), me.providers().get(call.args.text(0).unwrap_or("")).id().to_owned());
        async move {
            me.signins().sign_out(&id).await?;
            Ok(Value::Null)
        }
    });
    // Every model provider with its status, and how a phone can sign each in (signInWays), and
    // switching one on or off (Settings › Model providers).
    let me = plans.clone();
    registry.call("providers", move |call| {
        let me = me.clone();
        async move {
            let statuses = me.statuses(call.args.at(0) == &Value::Bool(true)).await;
            Ok(Value::Array(
                statuses
                    .into_iter()
                    .map(|mut status| {
                        let provider = status.text("id").and_then(|id| me.providers().list().iter().find(|provider| provider.id() == id)).cloned();
                        let Some(provider) = provider.filter(|_| status.truthy("installed")) else { return status };
                        let signed_out = status.truthy("signOut") || me.signins().has_token(provider.id());
                        status.put("signInWays", me.signins().ways(provider.as_ref()));
                        status.put("signOut", signed_out);
                        status
                    })
                    .collect(),
            ))
        }
    });
    // The harnesses that are programs of their own, and whether each is installed, for Settings › Harness.
    let me = plans.clone();
    registry.call("harnesses", move |_| {
        let me = me.clone();
        async move { Ok(Value::Array(me.providers().harness_statuses().await)) }
    });
    // the sign-in or the install command is this computer's own (desktop/terminal/signin.mjs).
    let me = plans.clone();
    registry.call("providerSignInStart", move |call| {
        let me = me.clone();
        async move {
            let options = call.args.at(1);
            me.signins().start(&id_of(&call, 0), text_option(options, "service"), text_option(options, "method"), Some(PHONE_PATIENCE_MS)).await
        }
    });
    let me = plans.clone();
    registry.call("providerSignInRead", move |call| {
        let me = me.clone();
        async move {
            let after = js::to_number(call.args.at(1));
            let after = if after.is_nan() || after < 0.0 { 0 } else { after as u64 };
            me.signins().read(&id_of(&call, 0), after, 10_000).await
        }
    });
    let me = plans.clone();
    registry.call("providerSignInInput", move |call| {
        let me = me.clone();
        async move {
            me.signins().input(&id_of(&call, 0), call.args.at(1))?;
            Ok(Value::Null)
        }
    });
    let me = plans.clone();
    registry.call("providerSignInCancel", move |call| {
        let me = me.clone();
        async move { Ok(Value::Bool(me.signins().cancel(&id_of(&call, 0)).await)) }
    });
    let me = plans.clone();
    registry.call("providerUseToken", move |call| {
        let me = me.clone();
        async move {
            let service = text_option(call.args.at(2), "service");
            me.signins().use_token(&id_of(&call, 0), call.args.at(1), service.as_deref()).await
        }
    });
    let me = plans.clone();
    registry.call("installProvider", move |call| {
        let me = me.clone();
        async move { me.signins().install(&id_of(&call, 0), Some(PHONE_PATIENCE_MS)).await }
    });
    let me = plans.clone();
    registry.call("providerCliSetup", move |call| {
        let me = me.clone();
        async move { me.cli_setup(call.args.at(0), call.args.at(1)).await }
    });
    let me = plans.clone();
    registry.call("updateProviderCli", move |call| {
        let me = me.clone();
        async move {
            let channel = text_option(call.args.at(1), "channel");
            me.updates().update(&id_of(&call, 0), false, channel.as_deref()).await
        }
    });
    let me = plans.clone();
    registry.call("setProviderEnabled", move |call| {
        let me = me.clone();
        async move {
            me.set_provider_enabled(call.args.at(0), call.args.at(1)).await?;
            Ok(Value::Null)
        }
    });
    // The settings of OpenRouter, Azure Foundry or an OpenAI endpoint (their whole settings are replaced), answered with the provider's new status.
    // The key itself goes through providerUseToken. A provider whose settings and key are complete is switched on.
    let me = plans.clone();
    registry.call("providerConfigure", move |call| {
        let me = me.clone();
        async move { me.configure(call.args.at(0), call.args.at(1)).await }
    });
    // A provider that holds several model services (OpenCode): look one up, connect it, remove it.
    let me = plans.clone();
    registry.call("providerServices", move |call| {
        let provider = require(&me, call.args.at(0));
        let query = call.args.at(1).as_str().map(|query| js::head(query, 100).to_owned()).unwrap_or_default();
        async move { provider?.services(&query).await }
    });
    let me = plans.clone();
    registry.call("connectProviderService", move |call| {
        let me = me.clone();
        async move {
            let provider = require(&me, call.args.at(0))?;
            let options = call.args.at(2);
            let options = ServiceOptions { key: text_option(options, "key"), method: text_option(options, "method"), open: Some(me.open_sign_in()) };
            let result = provider.connect_service(&id_of(&call, 1), options).await?;
            if result.truthy("done") {
                me.provider_changed(Some(provider.id())).await;
            }
            Ok(result)
        }
    });
    let me = plans.clone();
    registry.call("finishProviderService", move |call| {
        let me = me.clone();
        async move {
            let provider = require(&me, call.args.at(0))?;
            let result = provider.finish_service(&id_of(&call, 1), &id_of(&call, 2), call.args.at(3)).await?;
            me.provider_changed(Some(provider.id())).await;
            Ok(result)
        }
    });
    let me = plans.clone();
    registry.call("cancelProviderService", move |call| {
        let provider = require(&me, call.args.at(0));
        async move {
            provider?.cancel_service(&id_of(&call, 1)).await?;
            Ok(Value::Null)
        }
    });
    let me = plans.clone();
    registry.call("disconnectProviderService", move |call| {
        let me = me.clone();
        async move {
            let provider = require(&me, call.args.at(0))?;
            provider.disconnect_service(&id_of(&call, 1)).await?;
            me.provider_changed(Some(provider.id())).await;
            Ok(Value::Null)
        }
    });
    // Plans and limits, for the Usage page, the model picker and a paired phone.
    let me = plans.clone();
    registry.call("providerUsage", move |call| {
        let me = me.clone();
        async move { Ok(Value::Array(me.usage_list(call.args.options(0).at("refresh") == &Value::Bool(true)).await)) }
    });
    // Redeem a ChatGPT (Codex) banked reset credit (owner-only, "chatgpt-banked-resets-v1").
    let me = plans.clone();
    registry.call("consumeProviderResetCredit", move |call| {
        let me = me.clone();
        async move {
            let options = call.args.at(0);
            let options = if options.is_object() { options } else { &Value::Null };
            let provider = options.text("provider").map(js::trim).unwrap_or("");
            if provider != "codex" {
                return Err(Error::new("Choose a provider that supports banked resets."));
            }
            me.consume_provider_reset_credit(provider, options.at("creditId"), options.at("idempotencyKey")).await
        }
    });
}

/// The provider with this id, or the refusal every call gives for one that isn't there.
fn require(plans: &Plans, id: &Value) -> Result<Arc<dyn Provider>> {
    match id.as_str() {
        Some(id) => plans.providers().require(id).cloned(),
        None => Err(crate::provider::unknown_provider()),
    }
}

impl Plans {
    /// Switches a provider on when it is off (a key provider whose key and settings are complete).
    pub(crate) async fn enable(self: &Arc<Self>, id: &str) {
        if let Ok(provider) = self.providers().require(id).cloned()
            && !self.providers().is_enabled(provider.as_ref())
        {
            let _ = self.set_provider_enabled(&json!(id), &json!(true)).await;
        }
    }

    /// The owner's way to look at, choose or expose a provider's command.
    async fn cli_setup(self: &Arc<Self>, id: &Value, request: &Value) -> Result<Value> {
        let provider = require(self, id)?;
        let resolver = provider.cli();
        let action = request.text("action");
        let Some(resolver) = resolver else {
            return if action == Some("scan") { Ok(Value::Null) } else { Err(Error::new("Choose a provider command and an action.")) };
        };
        let id = provider.id().to_owned();
        let busy = {
            let (me, id, provider) = (self.clone(), id.clone(), provider.clone());
            move || me.signins().open(&id).is_some() || me.updates().has_job(&id) || me.is_provider_busy(&id) || provider.is_busy()
        };
        let stop = {
            let provider = provider.clone();
            || async move { provider.stop().await }
        };
        let changed = {
            let (me, id) = (self.clone(), id.clone());
            || async move {
                me.updates().forget(&id);
                me.provider_changed(Some(&id)).await;
            }
        };
        provider_cli_setup(&resolver, busy, stop, changed, request, self.internals()).await
    }

    /// The settings of a provider that has some (their whole settings are replaced), answered with its new status.
    async fn configure(self: &Arc<Self>, id: &Value, config: &Value) -> Result<Value> {
        let provider = require(self, id)?;
        match provider.configure(config) {
            Some(done) => {
                done?;
            }
            None => return Err(Error::new(format!("{} has no settings.", provider.name()))),
        }
        let status = provider.status().await?;
        if status.truthy("connected") && !self.providers().is_enabled(provider.as_ref()) {
            self.set_provider_enabled(&json!(provider.id()), &json!(true)).await?;
        } else {
            self.provider_changed(Some(provider.id())).await;
        }
        // Sessions open on the old settings are let go: the next message uses the new ones.
        self.release(provider.id()).await;
        let statuses = self.statuses(true).await;
        let now = statuses.into_iter().find(|entry| entry.text("id") == Some(provider.id()));
        let mut out = now.as_ref().and_then(Value::as_object).cloned().unwrap_or_default();
        out.put("signInWays", self.signins().ways(provider.as_ref()));
        out.put("signOut", now.as_ref().is_some_and(|now| now.truthy("signOut")) || self.signins().has_token(provider.id()));
        Ok(Value::Object(out))
    }
}
