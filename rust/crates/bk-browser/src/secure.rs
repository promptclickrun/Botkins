//! The secret lock of a tab and the engine's side of a secure fill: binding a tab to an approved
//! origin and filling it from the host, so that the secret never reaches the page's own scripts.
//!
//! Follows `_refreshSecretLock`, `_isSecretTarget`, `bindTab` and `secureFill` of
//! `desktop/desktop/browser/native-engine.mjs`. The page-side function `secureFillIsolatedFn` is
//! the checkout package's (`secure-fill-dom.mjs`): its source is handed in by the caller of
//! [`NativeBrowserEngine::bind_tab`] and [`NativeBrowserEngine::secure_fill`]. Both are meant to
//! run inside the checkout's credential access.

use std::{sync::atomic::Ordering, time::Duration};

use bk_base::{Error, Json, Map, Value, js, json, now_ms};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::{
    cdp::CdpError,
    engine::{NativeBrowserEngine, SecretLock, Tab},
    execution::StepError,
    guard::{ArmOptions, SubmitGuard},
    policy::extract_secret_needles,
    scripts,
};

fn truthy(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

/// Why a secure fill or a bind didn't happen: the sentence a bot is told, and what a caller reads.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SecureError {
    pub message: String,
    pub secure_code: Option<String>,
    pub live_origin: Option<String>,
    pub live_url: Option<String>,
    pub submit_refused: Option<Value>,
    pub ambiguous_role: Option<String>,
    pub field_keys: Option<Vec<String>>,
    pub tab_id: Option<u64>,
    /// The request the guard stopped, `{url, method, resourceType, reason}`.
    pub blocked: Option<Value>,
    /// The browser says the tab was protected while it worked on it.
    pub secret_tab_protected: bool,
}

impl SecureError {
    fn plain(message: impl Into<String>) -> Self {
        Self { message: message.into(), ..Self::default() }
    }
}

impl From<Error> for SecureError {
    fn from(error: Error) -> Self {
        Self::plain(error.message())
    }
}

impl From<StepError> for SecureError {
    fn from(error: StepError) -> Self {
        Self::plain(error.message)
    }
}

impl From<CdpError> for SecureError {
    fn from(error: CdpError) -> Self {
        Self::plain(error.message)
    }
}

impl From<SecureError> for Error {
    fn from(error: SecureError) -> Self {
        match error.secure_code {
            Some(code) => Error::coded(code, error.message),
            None => Error::new(error.message),
        }
    }
}

/// What a secure fill is asked for.
#[derive(Clone, Debug, Default)]
pub struct FillOptions<'a> {
    /// The page-side `secureFillIsolatedFn` source.
    pub script: &'a str,
    pub cancel: Option<&'a CancellationToken>,
}

impl NativeBrowserEngine {
    /// Checks, in the page, whether the lock still holds something, and lifts it when the page went
    /// elsewhere. A check that can't finish leaves the lock on.
    pub async fn refresh_secret_lock(&self, tab: &Tab, cancel: Option<&CancellationToken>) -> Option<SecretLock> {
        let lock = tab.secret_lock()?;
        let url = tab.url();
        if let Ok(live) = Url::parse(&url) {
            let origin = live.origin().ascii_serialization();
            if !origin.is_empty() && origin != "null" && origin != lock.origin {
                tab.with(|state| state.secret_lock = None);
                return None;
            }
        }
        let status = async {
            let (context, _) = self.get_isolated_world(tab, cancel).await.ok()?;
            let answer = self
                .send(
                    tab,
                    "Runtime.callFunctionOn",
                    json!({
                        "executionContextId": context,
                        "functionDeclaration": scripts::SECRET_STATUS,
                        "arguments": [{"value": {"docToken": lock.doc_token}}],
                        "returnByValue": true,
                    }),
                    cancel,
                    Some(2500),
                )
                .await
                .ok()?;
            Some(answer.at("result").at("value").clone())
        }
        .await;
        if let Some(status) = status
            && status.yes("ok")
        {
            tab.with(|state| {
                if state.secret_lock.as_ref().is_some_and(|held| held.serial == lock.serial) {
                    let gone = !status.yes("sameDoc") || status.no("active") || status.filled("origin").is_some_and(|origin| origin != lock.origin);
                    if gone {
                        state.secret_lock = None;
                    } else if let Some(held) = state.secret_lock.as_mut() {
                        held.has_visible_secret = truthy(status.at("hasVisibleSecret"));
                    }
                }
            });
        }
        tab.secret_lock()
    }

    /// Whether the target of an action is a field the secure fill holds. A check that fails counts as yes.
    pub async fn is_secret_target(
        &self,
        tab: &Tab,
        reference: &Value,
        selector: &Value,
        check_active_element: bool,
        cancel: Option<&CancellationToken>,
    ) -> bool {
        if tab.secret_lock().is_none() {
            return false;
        }
        let mut resolved: Option<String> = None;
        let checked = async {
            let (context, _) = self.get_isolated_world(tab, cancel).await.map_err(|_| ())?;
            let mut payload = Map::new();
            if truthy(selector) {
                payload.insert("selector".into(), selector.clone());
            }
            payload.insert("checkActiveElement".into(), json!(check_active_element));
            let mut arguments = vec![json!({"value": payload})];
            if truthy(reference) {
                let entry = tab.with(|state| state.ref_map.get(js::trim(&js::string(reference))).cloned());
                if let Some(entry) = entry.filter(|entry| entry.backend_node_id != 0) {
                    let node = self
                        .send(tab, "DOM.resolveNode", json!({"backendNodeId": entry.backend_node_id, "executionContextId": context}), cancel, Some(2000))
                        .await
                        .map_err(|_| ())?;
                    resolved = node.at("object").filled("objectId").map(str::to_owned);
                    if let Some(object) = &resolved {
                        arguments.push(json!({"objectId": object}));
                    }
                }
            }
            let answer = self
                .send(
                    tab,
                    "Runtime.callFunctionOn",
                    json!({"executionContextId": context, "functionDeclaration": scripts::IS_SECRET_ELEMENT, "arguments": arguments, "returnByValue": true}),
                    cancel,
                    Some(2000),
                )
                .await
                .map_err(|_| ())?;
            Ok::<bool, ()>(answer.at("result").at("value") == &Value::Bool(true))
        }
        .await;
        if let Some(object) = resolved {
            let _ = self.send(tab, "Runtime.releaseObject", json!({"objectId": object}), None, Some(1000)).await;
        }
        checked.unwrap_or(true)
    }

    /// The lock of a tab (the active one when none is named), without checking the page.
    pub fn get_secret_lock(&self, tab_id: Option<u64>) -> Option<SecretLock> {
        let tab = match tab_id {
            Some(id) => self.tab(id),
            None => self.active_tab(),
        };
        tab.and_then(|tab| tab.secret_lock())
    }

    /// `withCredentialAccess`: the browser must be free of a payment, and counts as in use while a call that
    /// carries a credential runs.
    pub async fn with_credential_access<T>(&self, work: impl std::future::Future<Output = Result<T, SecureError>>) -> Result<T, SecureError> {
        let _call = self.admit(|| self.payments().assert_available().map_err(SecureError::from))?;
        work.await
    }

    /// Binds a tab to the origin the person approved, in the isolated world. Gives
    /// `{tabId, url, origin, title, docToken}`.
    pub async fn bind_tab(&self, tab_id: &Value, expected_origin: &Value, allow_local_http: bool, options: FillOptions<'_>) -> Result<Value, SecureError> {
        let cancel = options.cancel;
        let tab = self.resolve_tab(tab_id, cancel).await?;
        let (context, _) = self.get_isolated_world(&tab, cancel).await?;
        let answer = self
            .send(
                &tab,
                "Runtime.callFunctionOn",
                json!({
                    "executionContextId": context,
                    "functionDeclaration": options.script,
                    "arguments": [{"value": {"action": "bind", "expectedOrigin": expected_origin, "allowLocalHttp": allow_local_http}}],
                    "returnByValue": true,
                }),
                cancel,
                Some(5000),
            )
            .await?;
        let value = answer.at("result").at("value");
        if !value.yes("ok") {
            let code = value.filled("secureCode").unwrap_or("origin_mismatch");
            let live = if truthy(value.at("liveUrl")) { js::string(value.at("liveUrl")) } else { js::string(value.at("liveOrigin")) };
            let message = if value.text("secureCode") == Some("origin_mismatch") {
                format!("Tab {} redirected to {live}. Re-call use_credential with destination: \"{}\".", tab.id, js::string(value.at("liveOrigin")))
            } else {
                "Could not bind secure fill to this browser tab.".to_owned()
            };
            return Err(SecureError {
                message,
                secure_code: Some(code.to_owned()),
                live_origin: value.text("liveOrigin").map(str::to_owned),
                live_url: value.text("liveUrl").map(str::to_owned),
                tab_id: Some(tab.id),
                ..SecureError::default()
            });
        }
        tab.with(|state| {
            if let Some(url) = value.filled("url") {
                state.url = url.to_owned();
            }
            state.doc_token = value.filled("docToken").map(str::to_owned);
        });
        Ok(json!({"tabId": tab.id, "url": value.at("url"), "origin": value.at("origin"), "title": tab.title(), "docToken": value.at("docToken")}))
    }

    async fn resolve_for_fill(
        &self,
        tab: &Tab,
        reference: &Value,
        context: i64,
        objects: &mut Vec<String>,
        cancel: Option<&CancellationToken>,
    ) -> Option<usize> {
        let entry = tab.with(|state| state.ref_map.get(js::trim(&js::string(reference))).cloned())?;
        if entry.backend_node_id == 0 {
            return None;
        }
        let node =
            self.send(tab, "DOM.resolveNode", json!({"backendNodeId": entry.backend_node_id, "executionContextId": context}), cancel, Some(2500)).await.ok()?;
        let object = node.at("object").filled("objectId")?.to_owned();
        objects.push(object);
        Some(objects.len() - 1)
    }

    /// Fills a page's fields from the host, in the isolated world. `payload` is `{tabId, origin,
    /// fields, submit, autoMap, docToken, allowLocalHttp, guardSettleMs, submitSettleMs}`; while it
    /// runs and for a moment after, a request that would carry a secret to another origin is stopped.
    pub async fn secure_fill(&self, payload: &Value, options: FillOptions<'_>) -> Result<Value, SecureError> {
        let cancel = options.cancel;
        let tab = self.resolve_tab(payload.at("tabId"), cancel).await?;
        self.touch();
        let expected_origin = js::trim(&if truthy(payload.at("origin")) { js::string(payload.at("origin")) } else { String::new() }).to_owned();
        if expected_origin.is_empty() {
            return Err(SecureError::plain("secureFill requires an approved origin."));
        }
        let allow_local_http = payload.yes("allowLocalHttp");
        let raw_fields: Vec<Value> = payload.list("fields").to_vec();
        let wants_submit = truthy(payload.at("submit"));
        let (context, frame_id) = self.get_isolated_world(&tab, cancel).await?;
        let mut objects: Vec<String> = Vec::new();
        let mut submit_guard = None;
        let mut settle = 0.0;
        let mut keep_armed = false;

        let outcome = async {
            let mut prepared = Vec::with_capacity(raw_fields.len());
            for field in &raw_fields {
                let mut item = Map::new();
                for key in ["key", "name", "id", "selector", "ref", "kind", "source"] {
                    if truthy(field.at(key)) {
                        item.insert(key.into(), field.at(key).clone());
                    }
                }
                if field.yes("autoMap") {
                    item.insert("autoMap".into(), json!(true));
                }
                if let Some(value) = field.get("value") {
                    item.insert("value".into(), value.clone());
                }
                if truthy(field.at("ref"))
                    && let Some(index) = self.resolve_for_fill(&tab, field.at("ref"), context, &mut objects, cancel).await
                {
                    item.insert("nodeIndex".into(), json!(index));
                }
                prepared.push(Value::Object(item));
            }
            let mut submit = payload.get("submit").cloned().unwrap_or(Value::Null);
            if submit.is_object()
                && truthy(submit.at("ref"))
                && let Some(index) = self.resolve_for_fill(&tab, submit.at("ref"), context, &mut objects, cancel).await
                && let Some(fields) = submit.as_object_mut()
            {
                fields.insert("nodeIndex".into(), json!(index));
            }

            // Watch where requests go from now, so that a page handler can't send what was just
            // filled to another origin.
            let mut formless = false;
            if let Some(guard) = tab.guard() {
                let asked = js::to_number(payload.at("guardSettleMs"));
                settle = (if asked.is_nan() || asked == 0.0 { if wants_submit { 2500.0 } else { 800.0 } } else { asked }).clamp(500.0, 5000.0);
                let armed = guard.arm_submit_guard(ArmOptions {
                    expected_origin: Value::String(expected_origin.clone()),
                    allow_local_http,
                    settle_ms: Some(settle),
                    main_frame_id: Some(frame_id.clone()),
                    secrets: extract_secret_needles(&Value::Array(raw_fields.clone())),
                    on_submit_blocked: None,
                    card_fill_only: !wants_submit && raw_fields.iter().any(|field| field.text("kind") == Some("card-number")),
                    processor_origins: Vec::new(),
                })?;
                formless = wants_submit && guard.is_submit_guard_armed();
                submit_guard = Some(armed);
            }

            let mut isolated = Map::new();
            isolated.insert("action".into(), json!("secure_fill"));
            isolated.insert("expectedOrigin".into(), json!(expected_origin));
            isolated.insert("allowLocalHttp".into(), json!(allow_local_http));
            if truthy(payload.at("docToken")) {
                isolated.insert("docToken".into(), payload.at("docToken").clone());
            }
            if payload.yes("autoMap") {
                isolated.insert("autoMap".into(), json!(true));
            }
            isolated.insert("fields".into(), Value::Array(prepared));
            if wants_submit {
                isolated.insert("submit".into(), submit);
            }
            isolated.insert("allowFormlessSubmit".into(), json!(formless));
            let mut arguments = vec![json!({"value": isolated})];
            arguments.extend(objects.iter().map(|object| json!({"objectId": object})));
            let answer = self
                .send(
                    &tab,
                    "Runtime.callFunctionOn",
                    json!({"executionContextId": context, "functionDeclaration": options.script, "arguments": arguments, "returnByValue": true}),
                    cancel,
                    Some(10_000),
                )
                .await?;
            if truthy(answer.at("exceptionDetails")) {
                return Err(SecureError::plain("Secure fill failed in isolated browser context."));
            }
            let out = answer.at("result").at("value").clone();
            if !out.yes("ok") {
                return Err(self.refusal(&tab, &out));
            }

            tab.with(|state| {
                if let Some(token) = out.filled("docToken") {
                    state.doc_token = Some(token.to_owned());
                }
            });
            if truthy(out.at("hasSecret")) {
                let serial = self.serial.fetch_add(1, Ordering::SeqCst) + 1;
                tab.with(|state| {
                    state.secret_lock = Some(SecretLock {
                        origin: expected_origin.clone(),
                        doc_token: out.filled("docToken").map(str::to_owned),
                        has_visible_secret: truthy(out.at("hasVisibleSecret")),
                        filled_at: now_ms(),
                        serial,
                    });
                });
            }
            let submitted = truthy(out.at("submitted"));
            if let Some(armed) = &submit_guard
                && ((wants_submit && submitted) || truthy(out.at("hasSecret")))
            {
                let default_wait = if wants_submit && submitted { 250.0 } else { 120.0 };
                let asked = js::to_number(payload.at("submitSettleMs"));
                let wait = (if asked.is_nan() || asked == 0.0 { default_wait } else { asked }).clamp(50.0, 2000.0);
                let mut blocked = armed.wait_for_block(Some(wait), cancel).await;
                if blocked.is_none() {
                    // The page may have sent it without the browser having come to it. What is still undecided at the end is stopped when
                    // the browser comes to it: the watch goes on for that.
                    keep_armed = !self.settled(&tab, armed, settle, cancel).await;
                    blocked = armed.blocked();
                }
                if blocked.is_some() || keep_armed {
                    return Err(SecureError {
                        message: "Blocked cross-origin credential submission at the browser boundary.".into(),
                        secure_code: Some("cross_site_submit".into()),
                        blocked,
                        tab_id: Some(tab.id),
                        ..SecureError::default()
                    });
                }
                // The guard stays armed until the page navigates or its own timer ends it.
                keep_armed = true;
            }
            if submitted && tab.secret_lock().is_some() {
                // A single-page submit may have removed the form.
                self.refresh_secret_lock(&tab, cancel).await;
            }
            let mut done = Map::new();
            done.insert("filled".into(), if out.at("filled").is_array() { out.at("filled").clone() } else { json!([]) });
            done.insert("missing".into(), if out.at("missing").is_array() { out.at("missing").clone() } else { json!([]) });
            done.insert("submitted".into(), json!(submitted));
            if submit_guard.as_ref().is_some_and(crate::guard::SubmitGuard::background_request_blocked) {
                done.insert("backgroundRequestBlocked".into(), json!(true));
            }
            for key in ["submitRefused", "stepHint"] {
                if truthy(out.at(key)) {
                    done.insert(key.into(), out.at(key).clone());
                }
            }
            if out.has("docToken") {
                done.insert("docToken".into(), out.at("docToken").clone());
            }
            done.insert("tabId".into(), json!(tab.id));
            done.insert("origin".into(), if truthy(out.at("origin")) { out.at("origin").clone() } else { json!(expected_origin) });
            Ok::<Value, SecureError>(Value::Object(done))
        }
        .await;
        if outcome.is_err() && tab.secret_lock().is_some() {
            self.refresh_secret_lock(&tab, cancel).await;
        }
        if let Some(armed) = &submit_guard
            && !keep_armed
        {
            armed.disarm();
        }
        for object in &objects {
            let _ = self.send(&tab, "Runtime.releaseObject", json!({"objectId": object}), None, Some(1000)).await;
        }
        outcome
    }

    /// Waits until the browser has decided about what the page sent to another site up to now. False when that takes too long.
    ///
    /// The browser's messages come in order, so an answer of the page comes after the news of all it did before. A page that is leaving, or
    /// shows a dialog, does not answer: nobody waits for it, nor for any page longer than the watch lasts (`watch_ms`).
    async fn settled(&self, tab: &Tab, armed: &SubmitGuard, watch_ms: f64, cancel: Option<&CancellationToken>) -> bool {
        if tab.pending_dialog().is_none() {
            tokio::select! {
                // An error is an answer too: the document that was asked is gone.
                _ = self.send(tab, "Runtime.evaluate", json!({"expression": "0", "silent": true}), cancel, Some(watch_ms as u64)) => {}
                () = armed.leaves() => {}
            }
        }
        let stopped = async {
            match cancel {
                Some(cancel) => cancel.cancelled().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            () = armed.decided() => true,
            () = tokio::time::sleep(Duration::from_secs(5)) => false,
            () = stopped => false,
        }
    }

    /// The error for a secure fill the page refused, with the sentence for its reason.
    fn refusal(&self, tab: &Tab, out: &Value) -> SecureError {
        let code = out.filled("secureCode").or_else(|| out.filled("reason")).unwrap_or("unavailable").to_owned();
        let keys: Vec<String> =
            out.list("availableFieldKeys").iter().filter_map(Value::as_str).filter(|key| !key.is_empty()).take(64).map(str::to_owned).collect();
        let shown = |value: &Value, fallback: &str| if truthy(value) { js::string(value) } else { fallback.to_owned() };
        let message = match code.as_str() {
            "origin_mismatch" => format!(
                "Tab {} redirected to {}. Re-call use_credential with destination: \"{}\".",
                tab.id,
                if truthy(out.at("liveUrl")) { js::string(out.at("liveUrl")) } else { shown(out.at("liveOrigin"), "another origin") },
                shown(out.at("liveOrigin"), "")
            ),
            "cross_site_action" | "destination-denied" => {
                "Refused secure fill: the form submits to a different origin than the approved page. Nothing was filled.".to_owned()
            }
            "https_required" => "Refused secure fill: the page is not served over HTTPS.".to_owned(),
            "password_type_mismatch" => "Refused secure fill: the target field for a password is not a masked password input.".to_owned(),
            "ambiguous_field" => format!(
                "Refused auto-mapping: multiple matching {} inputs found. Re-call use_credential with explicit fields{}.",
                shown(out.at("ambiguousRole"), "form"),
                if keys.is_empty() { String::new() } else { format!(" using available fieldKeys: {}", keys.join(", ")) }
            ),
            "no_matching_field" => format!(
                "Refused auto-mapping: no matching input found on the page.{}",
                if keys.is_empty() { String::new() } else { format!(" Available fieldKeys: {}.", keys.join(", ")) }
            ),
            _ => "Secure fill could not complete on the target page.".to_owned(),
        };
        SecureError {
            message,
            secure_code: Some(if code == "destination-denied" { "cross_site_action".to_owned() } else { code.clone() }),
            live_origin: truthy(out.at("liveOrigin")).then(|| js::string(out.at("liveOrigin"))),
            live_url: truthy(out.at("liveUrl")).then(|| js::string(out.at("liveUrl"))),
            submit_refused: truthy(out.at("submitRefused")).then(|| out.at("submitRefused").clone()),
            ambiguous_role: truthy(out.at("ambiguousRole")).then(|| js::string(out.at("ambiguousRole"))),
            field_keys: (!keys.is_empty() || code == "ambiguous_field" || code == "no_matching_field").then_some(keys),
            tab_id: Some(tab.id),
            blocked: None,
            secret_tab_protected: false,
        }
    }
}
