//! Adapts the host's saved credentials to Wallet without fetching secrets for review.

use std::sync::Arc;

use bk_base::{Error, Json, Value};
use bk_credentials::credentials::{Credentials, available_fields_of, parse_manager_credential_id};
use bk_payments::{
    agent_env::{CardStore, StoredCard},
    host::Fut,
};

pub struct WalletCards {
    store: Arc<Credentials>,
}

impl WalletCards {
    pub fn new(store: Arc<Credentials>) -> Self {
        Self { store }
    }
}

fn vault_card_id(entry: &Value) -> Option<&str> {
    let id = entry.text("id")?;
    (entry.text("kind") == Some("payment-card") && entry.text("source") == Some("vault") && parse_manager_credential_id(id).is_none()).then_some(id)
}

fn wallet_field(field: &str) -> bool {
    matches!(field, "number" | "cvv")
}

fn stored_card(entry: &Value) -> Option<StoredCard> {
    let id = vault_card_id(entry)?;
    let card = entry.at("card");
    let text = |field| card.text(field).map(str::to_owned);
    let expiry = |field| match card.at(field) {
        value @ (Value::Number(_) | Value::String(_)) => value.clone(),
        _ => Value::Null,
    };
    Some(StoredCard {
        id: id.to_owned(),
        name: entry.text("name").map(str::to_owned),
        kind: "payment-card".to_owned(),
        source: "vault".to_owned(),
        brand: text("brand"),
        last4: text("last4").filter(|text| text.len() == 4 && text.bytes().all(|byte| byte.is_ascii_digit())),
        expiry_month: expiry("expiryMonth"),
        expiry_year: expiry("expiryYear"),
        cardholder_name: text("cardholderName"),
        billing_zip: text("billingZip"),
        fields: (if entry.at("fields").is_array() { entry.texts("fields") } else { available_fields_of(entry) })
            .into_iter()
            .filter(|field| wallet_field(field))
            .map(str::to_owned)
            .collect(),
        updated_at: entry.at("updatedAt").as_f64()?,
    })
}

impl CardStore for WalletCards {
    fn identity(&self) -> u64 {
        Arc::as_ptr(&self.store) as usize as u64
    }

    fn locked(&self) -> bool {
        self.store.locked()
    }

    fn list(&self) -> Vec<StoredCard> {
        self.store.wallet_cards().iter().filter_map(stored_card).collect()
    }

    fn find(&self, id: &str) -> Option<StoredCard> {
        stored_card(&self.store.find(id).ok()?)
    }

    fn read_approved<'a>(&'a self, card: &'a StoredCard, field: &'a str) -> Fut<'a, Result<String, Error>> {
        Box::pin(async move {
            if !wallet_field(field) || !card.fields.iter().any(|f| f == field) {
                return Err(Error::new("That Wallet card field isn't available."));
            }
            let secret = self.store.approved_card_field(&card.id, card.updated_at, field).map_err(|_| Error::new("Wallet card changed."))?;
            Ok(secret.expose().to_owned())
        })
    }

    fn read_field<'a>(&'a self, id: &'a str, field: &'a str) -> Fut<'a, Result<String, Error>> {
        Box::pin(async move {
            let unavailable = || Error::new("That Wallet card field isn't available.");
            if !wallet_field(field) {
                return Err(unavailable());
            }
            if self.locked() {
                return Err(Error::new("Unlock Wallet and review again."));
            }
            let card = self.find(id).ok_or_else(|| Error::new("Wallet card changed."))?;
            self.read_approved(&card, field).await
        })
    }
}

#[cfg(test)]
mod tests {
    use std::{future::Future, io, path::Path, pin::Pin};

    use bk_base::json;
    use bk_credentials::{
        credentials::CredentialsOptions,
        keystore::{KeyStore, Sealer},
        proton::install::{Download, Fetch},
        secret::Key,
    };

    use super::*;

    const PAN: &str = "4242424242424242";
    const NEW_PAN: &str = "4000000000004242";
    const CVV: &str = "816";

    struct NoFetch;

    impl Fetch for NoFetch {
        fn get<'a>(&'a self, _url: &'a str) -> Pin<Box<dyn Future<Output = io::Result<Download>> + Send + 'a>> {
            Box::pin(async { panic!("Wallet card tests don't use the network") })
        }
    }

    fn open(dir: &Path, wrap: Option<Arc<dyn KeyStore>>) -> Arc<Credentials> {
        Credentials::new(CredentialsOptions {
            dir: dir.to_owned(),
            wrap,
            search_path: Some(Vec::new()),
            platform: Some("test".into()),
            now: Some(Arc::new(|| 1_800_000_000_000)),
            on_change: None,
            on_proton_finished: None,
            fetcher: Arc::new(NoFetch),
            timer: None,
            installer: None,
        })
    }

    fn save_card(store: &Credentials) -> String {
        store
            .save(&json!({
                "kind": "payment-card", "name": "Test Wallet",
                "card": {"expiryMonth": 4, "expiryYear": 2099, "cardholderName": "Test Cardholder", "billingZip": "00000"},
                "fields": {"number": PAN, "cvv": CVV, "pin": "8126"}
            }))
            .unwrap()
    }

    #[tokio::test]
    async fn exposes_wallet_metadata_and_reads_only_supported_fields_of_saved_cards() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path(), None);
        let id = save_card(&store);
        let other = store.save(&json!({"kind": "id-card", "name": "Test ID", "fields": {"number": "TestOnly9999"}})).unwrap();
        let wallet = WalletCards::new(store.clone());

        assert!(!wallet.locked());
        let card = wallet.find(&id).unwrap();
        assert_eq!(wallet.list(), vec![card.clone()]);
        assert_eq!(card.name.as_deref(), Some("Test Wallet"));
        assert_eq!(card.brand.as_deref(), Some("Visa"));
        assert_eq!(card.last4.as_deref(), Some("4242"));
        assert_eq!(card.expiry_month, json!("04"));
        assert_eq!(card.expiry_year, json!("2099"));
        assert_eq!(card.cardholder_name.as_deref(), Some("Test Cardholder"));
        assert_eq!(card.billing_zip.as_deref(), Some("00000"));
        assert_eq!(card.fields, ["number", "cvv"]);
        assert_eq!(wallet.read_field(&id, "number").await.unwrap(), PAN);
        assert_eq!(wallet.read_field(&id, "cvv").await.unwrap(), CVV);
        assert!(wallet.find(&other).is_none());
        assert!(wallet.read_field(&other, "number").await.is_err());
        for field in ["pin", "value", "expiry", " cvv", CVV] {
            assert_eq!(wallet.read_field(&id, field).await.unwrap_err().message(), "That Wallet card field isn't available.");
        }

        store.save(&json!({"id": id, "name": "Test Wallet", "fields": {"cvv": null}})).unwrap();
        assert_eq!(wallet.find(&id).unwrap().fields, ["number", "cvv"]);
        store.save(&json!({"id": id, "name": "Test Wallet", "fields": {"cvv": ""}})).unwrap();
        assert_eq!(wallet.find(&id).unwrap().fields, ["number"]);
        assert_eq!(wallet.read_field(&id, "number").await.unwrap(), PAN);
        assert_eq!(wallet.read_field(&id, "cvv").await.unwrap_err().message(), "That Wallet card field isn't available.");

        store.remove(&id).unwrap();
        assert!(wallet.find(&id).is_none());
        assert!(wallet.read_field(&id, "number").await.is_err());
    }

    #[tokio::test]
    async fn store_identity_and_card_revision_are_stable_but_same_tick_edits_are_stale() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path(), None);
        let id = save_card(&store);
        let wallet = WalletCards::new(store.clone());
        let another = WalletCards::new(store.clone());
        assert_eq!(wallet.identity(), another.identity());
        let original = wallet.find(&id).unwrap();
        assert_eq!(Some(original.updated_at), store.find(&id).unwrap().at("updatedAt").as_f64());

        store.save(&json!({"name": "Unrelated test credential", "value": "test-only"})).unwrap();
        assert_eq!(wallet.find(&id).as_ref(), Some(&original));

        store.save(&json!({"id": id, "name": "Test Wallet", "fields": {"number": NEW_PAN}})).unwrap();
        let after_pan = wallet.find(&id).unwrap();
        assert_eq!(after_pan.last4, original.last4);
        assert_ne!(after_pan.updated_at, original.updated_at);
        assert!(wallet.read_approved(&original, "number").await.is_err());
        assert_eq!(wallet.read_approved(&after_pan, "number").await.unwrap(), NEW_PAN);

        store.save(&json!({"id": id, "name": "Test Wallet", "fields": {"cvv": "915"}})).unwrap();
        let after_cvv = wallet.find(&id).unwrap();
        assert_eq!(after_cvv.fields, after_pan.fields);
        assert_ne!(after_cvv.updated_at, after_pan.updated_at);
        assert!(wallet.read_approved(&after_pan, "cvv").await.is_err());
        assert_eq!(wallet.list(), std::slice::from_ref(&after_cvv));
        let visible = store.list();
        assert_eq!(visible[0].at("updatedAt").as_f64(), Some(original.updated_at));
        assert!(!visible[0].has("walletClock"));

        let reopened = WalletCards::new(open(dir.path(), None));
        assert_ne!(reopened.identity(), wallet.identity());
        assert_eq!(reopened.store.list(), visible);
        assert_eq!(reopened.list(), std::slice::from_ref(&after_cvv));
        assert_eq!(reopened.find(&id), Some(after_cvv));
    }

    #[tokio::test]
    async fn locked_store_never_releases_card_fields() {
        let dir = tempfile::tempdir().unwrap();
        let store = open(dir.path(), Some(Arc::new(Sealer::new(Key::new([42; 32])))));
        let id = save_card(&store);
        let locked = WalletCards::new(open(dir.path(), None));

        assert!(locked.locked());
        assert!(locked.find(&id).is_some());
        assert_eq!(locked.read_field(&id, "number").await.unwrap_err().message(), "Unlock Wallet and review again.");
    }
}
