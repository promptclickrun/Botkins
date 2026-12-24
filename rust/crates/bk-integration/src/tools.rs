//! Permissions and inner tool activity use the same objects as the turn and the secure input cards.
use std::sync::{Arc, Mutex};

use bk_base::Value;
use bk_core::{Registry, Turn, Workspace};
use bk_credentials::recipients::RecipientGrants;
use bk_secure::inputs::SecureInputs;
use bk_state::State;
use bk_tools::services::{InnerEvents, PermissionCounts};

struct Counts {
    grants: Arc<Mutex<RecipientGrants>>,
    inputs: Arc<SecureInputs>,
}

impl PermissionCounts for Counts {
    fn recipients(&self, _: &State) -> usize {
        self.grants.lock().unwrap_or_else(|poison| poison.into_inner()).active_count()
    }

    fn codes(&self, _: &State) -> usize {
        self.inputs.otp_handle_count()
    }
}

struct Activity<F>(F);
impl<F> InnerEvents for Activity<F>
where
    F: Fn(&Arc<Workspace>, &Arc<Turn>, &Value) + Send + Sync,
{
    fn managed(&self, turn: &Arc<Turn>) {
        bk_talk::activity::mark_bridge_managed(&mut turn.state().live);
    }

    fn event(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, event: Value) {
        (self.0)(ws, turn, &event);
    }
}

/// The callback forwards each inner step to TurnEngine::inner_event.
pub fn install(
    ws: &Arc<Workspace>,
    registry: &mut Registry,
    grants: Arc<Mutex<RecipientGrants>>,
    inputs: Arc<SecureInputs>,
    event: impl Fn(&Arc<Workspace>, &Arc<Turn>, &Value) + Send + Sync + 'static,
) {
    ws.services.put::<dyn PermissionCounts>(Arc::new(Counts { grants, inputs }));
    ws.services.put::<dyn InnerEvents>(Arc::new(Activity(event)));
    crate::questions::install(registry);
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    use bk_core::{Args, Call, Caller, Headless, Opening};
    use bk_secure::inputs::NewOtp;
    use std::sync::atomic::{AtomicI64, Ordering};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn permissions_count_the_live_stores_without_listing_private_values() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })?;
        let mut registry = Registry::default();
        let grants = Arc::new(Mutex::new(RecipientGrants::new(None, None, None)));
        let now = Arc::new(AtomicI64::new(100));
        let clock = now.clone();
        let inputs = Arc::new(SecureInputs::new().with_otp(Arc::new(move || clock.load(Ordering::Relaxed)), 60_000));
        install(&ws, &mut registry, grants.clone(), inputs.clone(), |_, _, _| unreachable!());
        bk_tools::install(&ws, &mut registry);
        ws.set_registry(registry);
        let overview = || {
            ws.call(Call {
                ws: ws.clone(),
                method: "permissionsOverview".into(),
                args: Args(vec![]),
                caller: Caller::local(),
                cancel: CancellationToken::new(),
            })
        };
        assert_eq!(overview().await?["recipients"]["count"], 0);
        let grant = grants.lock().unwrap().set(&json!({"botId":"bot","channel":"email","recipient":"test@example.org","connector":"mail"}))?;
        inputs.keep_otp(NewOtp {
            code: "123456".into(),
            origin: "test".into(),
            source: "mail".into(),
            sender: "synthetic".into(),
            bot_id: "bot".into(),
            bot_name: "Bot".into(),
            chat_id: "c".into(),
            received_at: 100,
            payment_handle: None,
            tab_id: None,
            browser_device_id: None,
        });
        let view = overview().await?;
        assert_eq!(view["recipients"]["count"], 1);
        assert_eq!(view["codes"]["count"], 1);
        for secret in ["123456", "test@example.org", "synthetic"] {
            assert!(!view.to_string().contains(secret));
        }
        now.store(60_100, Ordering::Relaxed);
        grants.lock().unwrap().revoke(&json!(grant.id))?;
        let view = overview().await?;
        assert_eq!(view["codes"]["count"], 0);
        assert_eq!(view["recipients"]["count"], 0);
        Ok(())
    }
}
