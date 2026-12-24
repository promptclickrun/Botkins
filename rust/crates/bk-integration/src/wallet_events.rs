//! Connects the Link wallet's lifecycle to workspace notices and host tool policy.

use std::sync::{Arc, Weak};

use bk_base::{Value, json};
use bk_core::Workspace;
use bk_payments::{link::LinkEvents, redact::redact_text};
use bk_tools::tools::Tools;

pub struct WalletEvents {
    ws: Weak<Workspace>,
}

impl WalletEvents {
    pub fn new(ws: &Arc<Workspace>) -> Self {
        Self { ws: Arc::downgrade(ws) }
    }
}

fn scrub_line(ws: &Workspace, line: &str) -> String {
    redact_text(&ws.scrub(line), &[], &[])
}

impl LinkEvents for WalletEvents {
    fn changed(&self) {
        if let Some(ws) = self.ws.upgrade() {
            ws.mark("linkWallet");
        }
    }

    fn connected(&self) {
        let Some(ws) = self.ws.upgrade() else { return };
        if let Err(error) = Tools::on_link_wallet_connected(&ws) {
            tracing::warn!(error = %scrub_line(&ws, error.message()), "Could not enable the Link Wallet tool policy");
        }
    }

    fn disconnected(&self) {
        let Some(ws) = self.ws.upgrade() else { return };
        if let Err(error) = Tools::on_link_wallet_disconnected(&ws) {
            tracing::warn!(error = %scrub_line(&ws, error.message()), "Could not clear the Link Wallet tool policy");
        }
    }

    fn tool_policy(&self) -> Option<Value> {
        let ws = self.ws.upgrade()?;
        let policy = Tools::host_tool_policy_for_family(&ws.read(), &json!("payments"));
        match policy {
            Ok(policy) => Some(policy),
            Err(error) => {
                tracing::warn!(error = %scrub_line(&ws, error.message()), "Could not read the Link Wallet tool policy");
                None
            }
        }
    }

    fn log(&self, line: &str) {
        if let Some(ws) = self.ws.upgrade() {
            tracing::warn!("{}", scrub_line(&ws, line));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use bk_core::{Headless, Opening};
    use tokio_util::sync::CancellationToken;

    use super::*;

    fn workspace(dir: &Path) -> Arc<Workspace> {
        Workspace::open(Opening {
            dir: dir.into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: Some(Arc::new(|line| line.contains("fake-vault-value").then(|| line.replace("fake-vault-value", "[REDACTED]")))),
            closing: CancellationToken::new(),
        })
        .unwrap()
    }

    #[test]
    fn wallet_change_notifies_followers_without_mutating_state() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        let mut following = ws.notices.follow();
        let events = WalletEvents::new(&ws);

        events.changed();

        assert!(following.has_changed());
        let marks = ws.notices.take_all(&mut following);
        assert!(marks.has("linkWallet"));
        assert!(marks.state.is_empty());
        drop(ws);
        events.changed();
        assert_eq!(events.tool_policy(), None);
    }

    #[test]
    fn connect_and_disconnect_set_and_clear_the_automatic_policy() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        let events = WalletEvents::new(&ws);
        let mut following = ws.notices.follow();
        let default = events.tool_policy().unwrap();
        assert_eq!(default["setting"], "off");
        assert_eq!(default["source"], "default");

        events.connected();
        assert_eq!(
            events.tool_policy(),
            Some(json!({
                "family": "payments", "setting": "deferred", "explicitSetting": "deferred",
                "source": "host", "auto": true, "reason": "link-wallet", "defaultSetting": "off",
            }))
        );
        assert!(ws.notices.take_all(&mut following).has("hostToolPolicy"));
        events.connected();
        assert!(!following.has_changed());

        events.disconnected();
        assert_eq!(events.tool_policy(), Some(default));
        assert!(ws.notices.take_all(&mut following).has("hostToolPolicy"));
    }

    #[test]
    fn manual_policy_survives_connect_and_disconnect() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        let events = WalletEvents::new(&ws);
        let payments = json!("payments");

        let off = Tools::set_host_tool_policy(&ws, &payments, &json!("off"), false, None).unwrap();
        events.connected();
        assert_eq!(events.tool_policy(), Some(off));

        Tools::set_host_tool_policy(&ws, &payments, &Value::Null, false, None).unwrap();
        events.connected();
        assert_eq!(events.tool_policy().unwrap()["auto"], true);
        let manual = Tools::set_host_tool_policy(&ws, &payments, &json!("deferred"), false, None).unwrap();
        events.disconnected();
        assert_eq!(events.tool_policy(), Some(manual));
    }

    #[test]
    fn disconnect_leaves_other_automatic_policies_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        let events = WalletEvents::new(&ws);
        let other = Tools::set_host_tool_policy(&ws, &json!("payments"), &json!("deferred"), true, Some("other")).unwrap();

        events.disconnected();

        assert_eq!(events.tool_policy(), Some(other));
    }

    #[test]
    fn logs_scrub_workspace_secrets_and_link_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let ws = workspace(dir.path());
        assert_eq!(scrub_line(&ws, "Link diagnostic: fake-vault-value lpt_exampleonly"), "Link diagnostic: [REDACTED] [REDACTED_TOKEN]");
    }
}
