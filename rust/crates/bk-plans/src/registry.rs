//! The model providers, the answers asked of them and how long those are kept. Follows `Providers`
//! in `desktop/desktop/providers/index.mjs`.
//!
//! The first provider registered is the default: the provider of a model selection that names none.
//! The pickers ask often and a provider built on a command-line tool can take seconds to answer,
//! so a status is kept 30 seconds and a model list a minute, and an answer that is slow to come is
//! reported as "starting" while it is looked for, then announced through `changed`.

use std::{collections::HashMap, future::Future, sync::Arc, time::Duration};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, time::now_ms};
use bk_core::BoxFuture;
use bk_models::{friendly_name, note_model_alias};
use parking_lot::{Mutex, RwLock};
use tokio::sync::watch;

use crate::provider::{Provider, unknown_provider};

/// The three providers a person is offered first, in the order they are shown.
pub const SETUP_ORDER: [&str; 3] = ["codex", "claude", "copilot"];

const STATUS_FRESH: i64 = 30_000;
const MODELS_FRESH: i64 = 60_000;

/// An error as it is kept: its code and message.
#[derive(Clone, Debug)]
pub struct Failure {
    pub code: Option<String>,
    pub message: String,
}

impl Failure {
    fn of(error: &Error) -> Self {
        Self { code: error.code().map(str::to_owned), message: error.message().to_owned() }
    }

    fn error(&self) -> Error {
        match &self.code {
            Some(code) => Error::coded(code.clone(), self.message.clone()),
            None => Error::new(self.message.clone()),
        }
    }
}

/// A request that is under way. It ends with what it said, for whoever waits for it.
type Loading<T> = watch::Receiver<Option<std::result::Result<T, Failure>>>;

struct Slot<T> {
    time: i64,
    value: Option<T>,
    error: Option<Failure>,
    loading: Option<Loading<T>>,
}

impl<T: Clone> Slot<T> {
    /// With what the request said that was waited for. It counts for whoever waited also when it was cleared meanwhile:
    /// the cache has nothing then, and nothing would read as a provider that isn't installed.
    fn answered(mut self) -> Self {
        let said = self.loading.as_ref().and_then(|loading| loading.borrow().clone());
        match said {
            Some(Ok(value)) => (self.value, self.error, self.loading) = (Some(value), None, None),
            Some(Err(error)) => (self.error, self.loading) = (Some(error), None),
            None => {}
        }
        self
    }

    /// Whether the request is still under way. One that ended without an answer is asked again.
    fn is_loading(&self) -> bool {
        self.loading.as_ref().is_some_and(|loading| loading.has_changed().is_ok())
    }
}

impl<T: Clone> Clone for Slot<T> {
    fn clone(&self) -> Self {
        Self { time: self.time, value: self.value.clone(), error: self.error.clone(), loading: self.loading.clone() }
    }
}

/// Answers kept by provider, with one request shared by everyone waiting for it.
struct Cache<T> {
    slots: Arc<Mutex<HashMap<String, Slot<T>>>>,
}

impl<T: Clone + Send + Sync + 'static> Cache<T> {
    fn new() -> Self {
        Self { slots: Arc::new(Mutex::new(HashMap::new())) }
    }

    fn clear(&self, id: Option<&str>) {
        let mut slots = self.slots.lock();
        match id {
            Some(id) => {
                slots.remove(id);
            }
            None => slots.clear(),
        }
    }

    /// What is kept is old: it is asked for again at the next look, and stands until that is answered.
    fn outdate(&self, id: &str) {
        if let Some(slot) = self.slots.lock().get_mut(id) {
            (slot.time, slot.loading) = (0, None);
        }
    }

    fn peek(&self, id: &str) -> Option<Slot<T>> {
        self.slots.lock().get(id).cloned()
    }

    fn put(&self, id: &str, slot: Slot<T>) {
        self.slots.lock().insert(id.to_owned(), slot);
    }

    /// The kept answer while it is fresh or being looked for, else a new request.
    fn get<F: Future<Output = Result<T>> + Send + 'static>(&self, id: &str, fresh: i64, load: impl FnOnce() -> F) -> Slot<T> {
        let mut slots = self.slots.lock();
        let previous = slots.get(id);
        if let Some(entry) = previous
            && (entry.is_loading() || now_ms() - entry.time < fresh)
        {
            return entry.clone();
        }
        let (done, loading) = watch::channel(None);
        let next =
            Slot { time: previous.map_or(0, |entry| entry.time), value: previous.and_then(|entry| entry.value.clone()), error: None, loading: Some(loading) };
        slots.insert(id.to_owned(), next.clone());
        drop(slots);
        let work = load();
        let (kept, own) = (self.slots.clone(), next.loading.clone());
        let id = id.to_owned();
        tokio::spawn(async move {
            let answer = work.await.map_err(|error| Failure::of(&error));
            {
                let mut slots = kept.lock();
                // A clear while the request ran means the answer is already out of date, also when it was asked again since.
                let same = |slot: &&mut Slot<T>| slot.loading.as_ref().zip(own.as_ref()).is_some_and(|(held, own)| held.same_channel(own));
                if let Some(slot) = slots.get_mut(&id).filter(same) {
                    match &answer {
                        Ok(value) => {
                            slot.value = Some(value.clone());
                            slot.error = None;
                        }
                        Err(error) => slot.error = Some(error.clone()),
                    }
                    slot.time = now_ms();
                    slot.loading = None;
                }
            }
            let _ = done.send(Some(answer));
        });
        next
    }
}

/// Waits for a request, up to `ms`. False when it took longer.
async fn arrives<T>(mut loading: Loading<T>, ms: u64) -> bool {
    let wait = async {
        while loading.borrow_and_update().is_none() {
            if loading.changed().await.is_err() {
                break;
            }
        }
    };
    tokio::time::timeout(Duration::from_millis(ms), wait).await.is_ok()
}

type Enabled = Arc<dyn Fn(&dyn Provider) -> bool + Send + Sync>;
type Changed = Arc<dyn Fn() + Send + Sync>;

/// How long a status or a model list may take before the answer is "still starting".
#[derive(Clone, Copy, Debug)]
pub struct Waits {
    pub status_ms: u64,
    pub models_ms: u64,
}

impl Default for Waits {
    fn default() -> Self {
        Self { status_ms: 12_000, models_ms: 8_000 }
    }
}

/// The registry of model providers.
pub struct Providers {
    list: Vec<Arc<dyn Provider>>,
    harnesses: Vec<Arc<dyn Provider>>,
    waits: Waits,
    status: Cache<Value>,
    models: Cache<Vec<Value>>,
    enabled: RwLock<Enabled>,
    changed: RwLock<Changed>,
}

/// Puts what a provider said of itself into its row. One that said nothing is still starting: it never reads as signed out.
fn known(row: &mut Map, status: Option<Value>) {
    match status {
        Some(Value::Object(status)) => row.extend(status),
        _ => {
            row.put("installed", true);
            row.put("connected", false);
            row.put("signIn", Value::Null);
            row.put("signOut", false);
            row.put("starting", true);
        }
    }
}

fn message_of(failure: &Failure) -> String {
    js::head(&failure.message, 500).to_owned()
}

impl Providers {
    /// The providers, the first being the default. Needs one that isn't a harness.
    pub fn new(all: Vec<Arc<dyn Provider>>, waits: Waits) -> Result<Self> {
        if all.is_empty() || all.iter().any(|provider| provider.id().is_empty()) {
            return Err(Error::new("Botkins needs at least one model provider."));
        }
        let (harnesses, list): (Vec<_>, Vec<_>) = all.into_iter().partition(|provider| provider.harness());
        if list.is_empty() {
            return Err(Error::new("Botkins needs at least one model provider."));
        }
        Ok(Self {
            list,
            harnesses,
            waits,
            status: Cache::new(),
            models: Cache::new(),
            enabled: RwLock::new(Arc::new(|provider| provider.default_enabled())),
            changed: RwLock::new(Arc::new(|| {})),
        })
    }

    /// Says how a provider is found switched on, and what to do when a slow one has answered.
    pub fn configure(&self, enabled: Option<Enabled>, changed: Option<Changed>) {
        if let Some(enabled) = enabled {
            *self.enabled.write() = enabled;
        }
        if let Some(changed) = changed {
            *self.changed.write() = changed;
        }
    }

    pub fn list(&self) -> &[Arc<dyn Provider>] {
        &self.list
    }

    fn all(&self) -> impl Iterator<Item = &Arc<dyn Provider>> {
        self.list.iter().chain(self.harnesses.iter())
    }

    fn find(&self, id: &str) -> Option<&Arc<dyn Provider>> {
        self.all().find(|provider| provider.id() == id)
    }

    /// The provider with this id, else the default.
    pub fn get(&self, id: &str) -> &Arc<dyn Provider> {
        self.find(id).unwrap_or(&self.list[0])
    }

    /// The provider with this id. Unlike [`get`](Self::get), an unknown id is an error.
    pub fn require(&self, id: &str) -> Result<&Arc<dyn Provider>> {
        self.find(id).ok_or_else(unknown_provider)
    }

    /// The provider behind a model selection.
    pub fn for_selection(&self, selection: &Value) -> &Arc<dyn Provider> {
        self.get(selection.text("provider").unwrap_or(""))
    }

    pub fn is_enabled(&self, provider: &dyn Provider) -> bool {
        (self.enabled.read().clone())(provider)
    }

    /// Whether the settings switch this provider on, else whether it is on by default.
    pub fn enabled_in(settings: &Value, provider: &dyn Provider) -> bool {
        settings.at("providers").at(provider.id()).at("enabled").as_bool().unwrap_or_else(|| provider.default_enabled())
    }

    /// [`is_enabled`](Self::is_enabled) on settings the caller already holds, so a caller with the
    /// workspace state held never reads it again. A provider that isn't there is off.
    pub fn is_enabled_in(&self, settings: &Value, id: &str) -> bool {
        self.find(id).is_some_and(|provider| Self::enabled_in(settings, provider.as_ref()))
    }

    pub fn enabled(&self) -> Vec<Arc<dyn Provider>> {
        self.list.iter().filter(|provider| self.is_enabled(provider.as_ref())).cloned().collect()
    }

    fn announce(&self) {
        (self.changed.read().clone())();
    }

    /// Forgets what is remembered about one provider (or all), after a sign-in, a sign-out or a switch.
    pub fn invalidate(&self, id: Option<&str>) {
        self.status.clear(id);
        self.models.clear(id);
    }

    /// Has one provider asked again at the next look. The account is the same, so what is known of it stands until then:
    /// it neither reads as signed out nor loses its models meanwhile.
    pub fn outdate(&self, id: &str) {
        self.status.outdate(id);
        self.models.outdate(id);
    }

    fn base(&self, provider: &dyn Provider, enabled: bool, default: bool) -> Map {
        let mut base = Map::new();
        base.put("id", provider.id());
        base.put("name", provider.name());
        base.put("description", provider.description());
        base.put("enabled", enabled);
        base.put("default", default);
        base
    }

    /// Every provider as Settings shows it: `{ id, name, description, enabled, default, …status }`.
    /// One that is switched off is asked nothing, one that fails is reported with `error`, one
    /// that takes too long with `starting` and is looked at again when it answers.
    pub async fn statuses(&self, refresh: bool) -> Vec<Value> {
        if refresh {
            self.status.clear(None);
            self.list.iter().for_each(|provider| provider.forget_status());
        }
        let mut answers = Vec::new();
        for (index, provider) in self.list.iter().enumerate() {
            answers.push(self.one_status(provider, index == 0));
        }
        crate::join::all(answers).await
    }

    async fn one_status(&self, provider: &Arc<dyn Provider>, default: bool) -> Value {
        let enabled = self.is_enabled(provider.as_ref());
        let mut base = self.base(provider.as_ref(), enabled, default);
        let dormant = |base: &mut Map, extra: Option<&Value>| {
            base.put("installed", true);
            base.put("connected", false);
            base.put("signIn", Value::Null);
            base.put("signOut", false);
            if let Some(Value::Object(extra)) = extra {
                base.extend(extra.clone());
            }
        };
        if !enabled {
            dormant(&mut base, provider.dormant().as_ref());
            return Value::Object(base);
        }
        let entry = {
            let (id, provider) = (provider.id().to_owned(), provider.clone());
            self.status.get(&id, STATUS_FRESH, move || async move { provider.status().await })
        };
        if let Some(loading) = entry.loading.clone()
            && !arrives(loading.clone(), self.waits.status_ms).await
        {
            let changed = self.changed.read().clone();
            tokio::spawn(async move {
                arrives(loading, u64::MAX / 4).await;
                changed();
            });
            let value = entry.value.as_ref();
            base.put("installed", true);
            base.put("connected", value.is_some_and(|value| value.truthy("connected")));
            base.put("signIn", Value::Null);
            base.put("signOut", false);
            if let Some(Value::Object(value)) = value {
                base.extend(value.clone());
            }
            base.put("starting", true);
            return Value::Object(base);
        }
        let entry = entry.answered();
        if let Some(error) = &entry.error {
            dormant(&mut base, None);
            base.put("error", message_of(error));
            return Value::Object(base);
        }
        known(&mut base, entry.value);
        Value::Object(base)
    }

    /// One provider's status, as `statuses` reports it; a harness's as `harness_statuses` does.
    pub async fn status_of(&self, id: &str) -> Result<Option<Value>> {
        let provider = self.require(id)?;
        let all = if provider.harness() { self.harness_statuses().await } else { self.statuses(false).await };
        Ok(all.into_iter().find(|status| status.text("id") == Some(provider.id())))
    }

    /// Each harness-only provider, as `statuses` reports a provider, with `harness: true`.
    pub async fn harness_statuses(&self) -> Vec<Value> {
        let mut answers = Vec::new();
        for provider in &self.harnesses {
            answers.push(async move {
                let mut base = self.base(provider.as_ref(), true, false);
                base.put("harness", true);
                let entry = {
                    let (id, provider) = (provider.id().to_owned(), provider.clone());
                    self.status.get(&id, STATUS_FRESH, move || async move { provider.status().await })
                };
                if let Some(loading) = entry.loading.clone() {
                    arrives(loading, u64::MAX / 4).await;
                }
                let entry = entry.answered();
                if let Some(error) = &entry.error {
                    base.put("installed", false);
                    base.put("connected", false);
                    base.put("signIn", Value::Null);
                    base.put("signOut", false);
                    base.put("error", message_of(error));
                } else {
                    known(&mut base, entry.value);
                }
                Value::Object(base)
            });
        }
        crate::join::all(answers).await
    }

    /// The models of every provider that is switched on and connected, in one catalog, each entry
    /// naming its provider. A provider that fails or is slow is left out this time (a slow one's
    /// earlier list is used when there is one); the catalog fails only when nothing could be listed.
    /// With `refresh`, the lists are asked for again; a failure of the one provider asked for is
    /// its own error.
    pub async fn models(&self, refresh: bool, provider: Option<&Value>) -> Result<Vec<Value>> {
        let mut target: Option<&Arc<dyn Provider>> = None;
        if let Some(wanted) = provider.filter(|wanted| !wanted.is_null()) {
            wanted.as_str().map(js::trim).filter(|id| !id.is_empty()).ok_or_else(unknown_provider)?;
            target = Some(self.list.iter().find(|candidate| Some(candidate.id()) == wanted.as_str()).ok_or_else(unknown_provider)?);
        }
        let mut previous: HashMap<String, Slot<Vec<Value>>> = HashMap::new();
        if refresh {
            let targets: Vec<Arc<dyn Provider>> = match target {
                Some(only) => vec![only.clone()],
                None => self.enabled(),
            };
            for each in &targets {
                if let Some(held) = self.models.peek(each.id()).filter(|held| held.value.is_some()) {
                    previous.insert(each.id().to_owned(), held);
                }
                self.models.clear(Some(each.id()));
            }
            let refreshed = crate::join::all(targets.iter().map(|each| async move { (each.clone(), each.refresh_models().await) }).collect()).await;
            for (each, outcome) in refreshed {
                if let Err(error) = outcome {
                    if target.is_some_and(|only| only.id() == each.id()) {
                        return Err(error);
                    }
                    tracing::warn!("{} refreshModels: {}", each.name(), error.message());
                }
            }
        }
        let statuses = self.statuses(false).await;
        let is_target = |id: &str| refresh && target.is_none_or(|only| only.id() == id);
        let lists = crate::join::all(
            statuses
                .iter()
                .map(|status| async {
                    let Some(each) = status.text("id").and_then(|id| self.find(id)) else { return (Vec::new(), None, false, false) };
                    if !status.truthy("enabled") {
                        return (Vec::new(), None, false, false);
                    }
                    // Signed out means no models. A status that couldn't be read says nothing, so the models are still asked for.
                    if !status.truthy("connected") && !status.has("error") {
                        return (Vec::new(), None, false, false);
                    }
                    let targeted = is_target(each.id());
                    let entry = {
                        let (id, each) = (each.id().to_owned(), each.clone());
                        self.models.get(&id, MODELS_FRESH, move || async move { each.models().await })
                    };
                    if let Some(loading) = entry.loading.clone()
                        && !arrives(loading.clone(), self.waits.models_ms).await
                    {
                        let changed = self.changed.read().clone();
                        tokio::spawn(async move {
                            arrives(loading, u64::MAX / 4).await;
                            changed();
                        });
                    }
                    let entry = entry.answered();
                    let mut failed = None;
                    if let Some(error) = entry.error.clone().filter(|_| entry.loading.is_none()) {
                        if targeted {
                            match previous.get(each.id()) {
                                Some(held) => self.models.put(each.id(), Slot { time: 0, loading: None, ..held.clone() }),
                                None => self.models.clear(Some(each.id())),
                            }
                        }
                        tracing::warn!("{} models: {}", each.name(), error.message);
                        failed = Some(error);
                    }
                    let raw = entry
                        .value
                        .clone()
                        .or_else(|| if targeted { previous.get(each.id()).and_then(|held| held.value.clone()) } else { None })
                        .unwrap_or_default();
                    // What each family alias stands for today ("opus" → "claude-opus-5-5"), so usage and names go by the model itself.
                    for model in &raw {
                        if let (Some(id), Some(resolved)) = (model.text("id"), model.filled("resolvedModel")) {
                            note_model_alias(id, resolved);
                        }
                    }
                    // Every model goes by a name people read, never by its id.
                    let named = raw
                        .into_iter()
                        .map(|mut model| {
                            let name = friendly_name(model.text("name"), model.text("id").unwrap_or(""));
                            model.put("name", name);
                            model.put("provider", each.id());
                            model.put("providerName", each.name());
                            model
                        })
                        .collect::<Vec<_>>();
                    (named, failed, targeted, target.is_some_and(|only| only.id() == each.id()))
                })
                .collect(),
        )
        .await;
        let mut catalog = Vec::new();
        let mut errors = Vec::new();
        let mut refresh_errors = Vec::new();
        let mut target_error = None;
        let mut refreshed = 0;
        for (models, failed, targeted, is_the_target) in lists {
            if targeted {
                refreshed += 1;
            }
            if let Some(failed) = failed {
                errors.push(failed.clone());
                if targeted {
                    refresh_errors.push(failed.clone());
                    if is_the_target {
                        target_error = Some(failed);
                    }
                }
            }
            catalog.extend(models);
        }
        if let Some(error) = target_error {
            return Err(error.error());
        }
        if refresh && refreshed > 0 && refresh_errors.len() == refreshed {
            return Err(refresh_errors[0].error());
        }
        if catalog.is_empty()
            && let Some(first) = errors.first()
        {
            return Err(first.error());
        }
        if refresh {
            self.announce();
        }
        Ok(catalog)
    }

    /// One provider's models, through the same cache as the picker, without starting the others.
    pub async fn models_for_provider(&self, id: &str) -> Result<Vec<Value>> {
        let provider = self.require(id)?.clone();
        if provider.harness() || !self.is_enabled(provider.as_ref()) {
            return Err(Error::new("Model provider is unavailable."));
        }
        let entry = {
            let provider = provider.clone();
            self.models.get(id, MODELS_FRESH, move || async move { provider.models().await })
        };
        if let Some(loading) = entry.loading.clone() {
            arrives(loading, self.waits.models_ms).await;
        }
        let entry = entry.answered();
        Ok(entry
            .value
            .unwrap_or_default()
            .into_iter()
            .map(|mut model| {
                model.put("provider", id);
                model
            })
            .collect())
    }

    /// How a provider last said its account is, without asking it. For code that can't wait.
    pub fn known_status(&self, id: &str) -> Option<Value> {
        self.status.peek(id)?.value
    }

    /// What the catalog last said about a selection's model, without asking again: its entry, or
    /// none when its provider hasn't listed it yet. For code that can't wait.
    pub fn known(&self, selection: &Value) -> Option<Value> {
        let model = selection.filled("model")?;
        let provider = self.for_selection(selection);
        self.models.peek(provider.id())?.value?.into_iter().find(|entry| entry.text("id") == Some(model))
    }

    /// The agents the person already has with each provider that is on, with that provider's id and name.
    pub async fn agents(&self) -> Vec<Value> {
        let lists = self.enabled().into_iter().map(|provider| async move {
            let mut agents = provider.agents().await.unwrap_or_else(|error| {
                tracing::warn!("{} agents: {}", provider.name(), error.message());
                Vec::new()
            });
            for agent in &mut agents {
                agent.put("provider", provider.id());
                agent.put("providerName", provider.name());
            }
            agents
        });
        crate::join::all(lists.collect::<Vec<_>>()).await.into_iter().flatten().collect()
    }

    /// Stops what the providers keep running.
    pub async fn stop(&self) {
        crate::join::all(self.all().map(|provider| provider.stop()).collect::<Vec<BoxFuture<()>>>()).await;
    }
}

/// The status `{ installed, connected, signIn, signOut }` of a provider that couldn't be asked.
pub fn unasked() -> Value {
    json!({ "installed": true, "connected": false, "signIn": null, "signOut": false })
}
