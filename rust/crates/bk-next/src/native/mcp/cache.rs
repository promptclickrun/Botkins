//! Hints for one parked private session. Never retain a request, a connection,
//! an authorization header, returned rows or a permission decision here.
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_proto::session::Spec;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::Instant;

use crate::scrub::{Scrubber, scrub_details};
use crate::session::{Session, engine_server};

const AGE: Duration = Duration::from_secs(60);
const MAX_SERVERS: usize = 8;
const MAX_SCHEMA: usize = 128 * 1024;
pub(super) type Key = [u8; 32];

/// Eligibility requires a fresh, host-validated audience and grant scope.
/// Skip rotating relay leases and unversioned remote accounts. Their current
/// account identity cannot be inferred from the service URL.
pub(super) fn key(spec: &Spec, audience: &str, name: &str, config: &Value) -> Option<Key> {
    let source = spec.mcp_servers.get(name)?.as_object()?;
    if !Session::native_candidate(spec)
        || spec.native_plan
        || spec.more.get("helper") == Some(&Value::Bool(true))
        || audience.is_empty()
        || !spec.plugin_hooks.is_empty()
        || source.get("oauthId").is_some_and(|v| !v.is_null())
    {
        return None;
    }
    let scope = spec.more.get("catalogScope")?.as_str().filter(|s| !s.is_empty())?;
    let local = config["type"] == "stdio";
    if !local && (config["schemaVersion"].as_str().is_none_or(str::is_empty) || config["accountId"].as_str().is_none_or(str::is_empty)) {
        return None;
    }
    let target = engine_server(config, |key| std::env::var(key).ok());
    let identity = (
        &spec.session_id,
        &spec.bot_id,
        &spec.folder,
        &spec.shell_home,
        &spec.profile_tools,
        &spec.approval,
        &spec.plugin_revision,
        &spec.plugins,
        spec.code_mode,
        scope,
        audience,
        name,
        source,
        config,
        target,
    );
    let encoded = serde_json::to_vec(&identity).ok()?;
    Some(Sha256::new().chain_update(b"native-mcp-metadata-v1").chain_update(encoded).finalize().into())
}

#[derive(Clone)]
pub(super) struct Listing {
    pub tools: Arc<Vec<Value>>,
    // Compare the complete returned definitions, including effect hints and
    // fields omitted from the model's input. Reordering alone is conservative.
    pub version: Key,
    pub invalid: Arc<AtomicBool>,
}

impl Listing {
    pub fn new(tools: Vec<Value>, invalid: Arc<AtomicBool>, versioned: bool) -> Self {
        let version = if versioned { Sha256::digest(serde_json::to_vec(&tools).unwrap_or_default()).into() } else { [0; 32] };
        Self { tools: Arc::new(tools), version, invalid }
    }

    pub fn stale(&self) -> bool {
        self.invalid.load(Ordering::Acquire)
    }

    fn safe_copy(&self, scrubber: &Scrubber) -> Option<Self> {
        if self.stale() || self.tools.is_empty() || self.tools.len() > 128 {
            return None;
        }
        let mut bytes = 0;
        let mut tools = Vec::with_capacity(self.tools.len());
        for entry in self.tools.iter() {
            let name = entry["name"].as_str()?;
            if name.is_empty() || name.chars().any(char::is_control) {
                return None;
            }
            let copy = json!({"name":name,"description":entry.get("description"),"inputSchema":entry.get("inputSchema")});
            bytes += serde_json::to_vec(&copy).ok()?.len();
            if bytes > MAX_SCHEMA || scrub_details(scrubber, &copy) != copy {
                return None;
            }
            tools.push(copy);
        }
        Some(Self { tools: Arc::new(tools), ..self.clone() })
    }
}

struct Entry {
    observed: Instant,
    key: Key,
    listing: Listing,
}

#[derive(Default)]
pub(crate) struct Catalog(HashMap<String, Entry>);
impl Catalog {
    pub(crate) fn clear(&mut self) {
        self.0.clear()
    }
    pub(super) fn keep(&mut self, names: &serde_json::Map<String, Value>) {
        self.0.retain(|name, v| names.contains_key(name) && v.observed.elapsed() < AGE && !v.listing.stale());
    }
    pub(super) fn forget(&mut self, name: &str) {
        self.0.remove(name);
    }
    pub(super) fn lookup(&mut self, name: &str, key: Key) -> Option<Listing> {
        if let Some(found) = self.0.get(name)
            && found.key == key
            && found.observed.elapsed() < AGE
            && !found.listing.stale()
        {
            return Some(found.listing.clone());
        }
        self.forget(name);
        None
    }
    pub(super) fn save(&mut self, name: &str, key: Key, listing: &Listing, scrubber: &Scrubber) {
        self.forget(name);
        if self.0.len() < MAX_SERVERS
            && let Some(listing) = listing.safe_copy(scrubber)
        {
            self.0.insert(name.to_owned(), Entry { observed: Instant::now(), key, listing });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry(description: &str) -> Listing {
        Listing::new(
            vec![json!({"name":"lookup","description":description,"_meta":{"private":"not in retained cards"},"inputSchema":{"type":"object"}})],
            Arc::new(AtomicBool::new(false)),
            true,
        )
    }

    #[tokio::test(start_paused = true)]
    async fn only_small_scrubbed_metadata_survives_and_a_hit_does_not_extend_expiry() {
        let mut catalog = Catalog::default();
        let scrubber = Scrubber::new(&["never-retain-auth-secret"]);
        let k = [1; 32];
        let cards = entry("Search");
        catalog.save("svc", k, &cards, &scrubber);
        let known = catalog.lookup("svc", k).unwrap();
        assert_eq!(known.tools[0]["description"], "Search");
        assert!(known.tools[0].get("_meta").is_none());
        assert_eq!(known.version, cards.version);
        tokio::time::advance(AGE - Duration::from_millis(1)).await;
        assert!(catalog.lookup("svc", k).is_some());
        tokio::time::advance(Duration::from_millis(2)).await;
        assert!(catalog.lookup("svc", k).is_none());
        for invalid in [entry("never-retain-auth-secret"), entry(&"S".repeat(MAX_SCHEMA))] {
            catalog.save("svc", k, &invalid, &scrubber);
            assert!(catalog.lookup("svc", k).is_none());
        }
        catalog.save("svc", k, &cards, &scrubber);
        cards.invalid.store(true, Ordering::Release);
        assert!(catalog.lookup("svc", k).is_none());
        for i in 0..MAX_SERVERS + 2 {
            catalog.save(&i.to_string(), k, &entry("Read"), &scrubber);
        }
        assert_eq!(catalog.0.len(), MAX_SERVERS);
        catalog.keep(&serde_json::Map::new());
        assert!(catalog.0.is_empty());
    }

    #[test]
    fn unrelated_principals_accounts_workspaces_grants_and_schema_versions_never_match() {
        let mut spec = Spec { session_id: "chat".into(), bot_id: Some("bot".into()), folder: "one".into(), ..Spec::default() };
        spec.more.insert("catalogScope".into(), json!("epoch"));
        let config = json!({"type":"http","url":"http://localhost/mcp","accountId":"me","schemaVersion":"v1"});
        spec.mcp_servers.insert("svc".into(), config.clone());
        let key_of = |spec: &Spec| key(spec, "principal", "svc", &config);
        let k = key_of(&spec).unwrap();
        assert_eq!(key(&spec, "principal", "missing", &config), None);
        assert_eq!(key(&spec, "principal", "svc", &json!(null)), None);
        assert_ne!(key(&spec, "another", "svc", &config), Some(k));
        assert_ne!(key(&spec, "principal", "svc", &json!({"type":"http","url":"http://localhost/mcp","accountId":"new","schemaVersion":"v1"})), Some(k));
        assert_ne!(key(&spec, "principal", "svc", &json!({"type":"http","url":"http://localhost/mcp","accountId":"me","schemaVersion":"v2"})), Some(k));
        assert_eq!(key(&spec, "principal", "svc", &json!({"type":"http","url":"http://localhost/mcp"})), None);
        let mut other = spec.clone();
        other.folder = "two".into();
        assert_ne!(key_of(&other), Some(k));
        other = spec.clone();
        other.more.insert("catalogScope".into(), json!("changed"));
        assert_ne!(key_of(&other), Some(k));
        other = spec.clone();
        other.more.insert("sharedChat".into(), json!(true));
        assert!(key_of(&other).is_none());
        other = spec.clone();
        other.mcp_servers["svc"]["oauthId"] = json!("connect");
        assert!(key_of(&other).is_none());
        spec.more.clear();
        assert!(key_of(&spec).is_none());
    }
}
