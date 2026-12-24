//! Marketplace templates share exactly the bot lifecycle used by Preferences.
use bk_base::{Error, Json, Result, Value};
use bk_connects::feature::{ConnectsFeature, MarketExtras};
use bk_core::{BoxFuture, Workspace};
use bk_memory::personalities::Review;
use bk_prefs::{bots::AddOptions, feature::PrefsFeature};
use std::sync::{Arc, OnceLock, Weak};

/// The personalities a person looked at in the market, for the library that installs one. The
/// market is put in the host after the library, and filled in here then.
#[derive(Default)]
pub struct Reviewed(OnceLock<Weak<ConnectsFeature>>);

impl Reviewed {
    pub fn connect(&self, connects: &Arc<ConnectsFeature>) {
        let _ = self.0.set(Arc::downgrade(connects));
    }

    fn feature(&self) -> Option<Arc<ConnectsFeature>> {
        self.0.get().and_then(Weak::upgrade)
    }
}

impl bk_memory::personalities::Market for Reviewed {
    fn recall(&self, token: &Value) -> std::result::Result<Review, String> {
        let feature = self.feature().ok_or_else(|| closing().to_string())?;
        let held = feature.market.recall(token).map_err(|error| error.message().to_owned())?;
        let field = |name: &str| held.text(name).unwrap_or_default().to_owned();
        Ok(Review { kind: field("kind"), bot_id: field("botId"), source: held.at("source").clone(), text: field("text"), current: field("current") })
    }

    fn forget(&self, token: &Value) {
        if let Some(feature) = self.feature() {
            feature.market.forget(token);
        }
    }
}

pub type RemoveSkill = Arc<dyn Fn(&str, &str) -> Result<()> + Send + Sync>;

pub struct Market {
    ws: Weak<Workspace>,
    prefs: Weak<PrefsFeature>,
    remove: Option<RemoveSkill>,
    paired: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
}

fn closing() -> Error {
    Error::new("Botkins is closing")
}

impl Market {
    pub fn new(ws: &Arc<Workspace>, prefs: &Arc<PrefsFeature>) -> Self {
        Self { ws: Arc::downgrade(ws), prefs: Arc::downgrade(prefs), remove: None, paired: None }
    }

    pub fn with_skills(mut self, remove: RemoveSkill) -> Self {
        self.remove = Some(remove);
        self
    }
    pub fn with_browser(mut self, paired: Arc<dyn Fn() -> bool + Send + Sync>) -> Self {
        self.paired = Some(paired);
        self
    }

    pub fn added(hub: &Arc<bk_mcp::hub::Hub>) -> bk_connects::mcp_catalog::Added {
        let weak = Arc::downgrade(hub);
        Arc::new(move |row| {
            if let Some(hub) = weak.upgrade() {
                hub.refresh(&bk_mcp::hub::Server::stored(row));
            }
        })
    }
}

impl MarketExtras for Market {
    fn remove_bot_catalog_skill(&self, bot: &str, name: &str) -> Result<()> {
        self.remove.as_ref().ok_or_else(|| Error::new("Skills aren't available on this computer."))?(bot, name)
    }
    fn add_bot(&self, data: &Value, person: &str, active_routines: &[String]) -> Result<String> {
        let ws = self.ws.upgrade().filter(|ws| !ws.is_closing()).ok_or_else(closing)?;
        let prefs = self.prefs.upgrade().ok_or_else(closing)?;
        prefs.bots().add_bot(&ws, Some(data), person, &AddOptions { active_routines: active_routines.to_vec(), ..Default::default() })
    }
    fn delete_bot(&self, id: &str) -> BoxFuture<Result<()>> {
        let (ws, prefs, id) = (self.ws.upgrade(), self.prefs.upgrade(), id.to_owned());
        Box::pin(async move {
            let ws = ws.filter(|ws| !ws.is_closing()).ok_or_else(closing)?;
            prefs.ok_or_else(closing)?.bots().delete_bot(&ws, &id).await
        })
    }
    fn browser_paired(&self) -> bool {
        self.paired.as_ref().is_some_and(|ready| ready())
    }
    fn read_profile(&self, bot: &str, file: &str) -> Result<String> {
        let ws = self.ws.upgrade().ok_or_else(closing)?;
        if ws.read().bot(bot).is_none() {
            return Err(Error::new("Unknown bot"));
        }
        bk_memory::profile_files::read_known_profile(ws.dir(), bot, file).map_err(Error::new)
    }
}
