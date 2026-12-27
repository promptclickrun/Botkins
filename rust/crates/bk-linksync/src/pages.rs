//! A large sync is still one atomic batch. Keep its authorized JSON frozen while the phone
//! asks for it a page at a time. Never rebuild a later page from a newer view.
use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, js};
use tokio::time::{Instant, sleep_until};

use crate::{
    session::{Session, Watch},
    side::{Principal, Side},
};

// The slice is already JSON so quoting it at most doubles its byte count. Even then the
// RPC wrapper, tag and framing fit comfortably below the relay and peer limits of 8 MiB.
pub(crate) const PAGE: usize = 2 * 1024 * 1024;
const MAX_BATCH: usize = 128 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(60);

pub(crate) struct Transfer {
    batch: u64,
    index: i64,
    text: String,
    offset: usize,
    expires: Instant,
    principal: Principal,
    team: Arc<Value>,
}

fn expired() -> Error {
    Error::new("The sync changed. Start it again.")
}

impl Transfer {
    pub fn check_size(bytes: usize) -> Result<()> {
        if bytes > MAX_BATCH {
            return Err(Error::new("This sync is too large for the phone (over 128 MiB)."));
        }
        Ok(())
    }

    pub fn start(session: &Arc<Session>, watch: &mut Watch, text: String, principal: Principal, team: Arc<Value>) -> String {
        let batch = watch.admitted;
        let expires = Instant::now() + IDLE;
        let mut transfer = Self { batch, index: 0, text, offset: 0, expires, principal, team };
        let first = transfer.page();
        watch.transfer = Some(transfer);

        // A vanished phone must not pin its answer for the lifetime of an idle session.
        let weak = Arc::downgrade(session);
        tokio::spawn(async move {
            let mut until = expires;
            loop {
                sleep_until(until).await;
                let Some(session) = weak.upgrade() else { return };
                let mut watch = session.watch.lock();
                let Some(current) = watch.transfer.as_ref().filter(|held| held.batch == batch) else { return };
                if current.expires <= Instant::now() {
                    watch.transfer = None;
                    return;
                }
                until = current.expires;
            }
        });
        first
    }

    fn page(&mut self) -> String {
        let end = self.text.floor_char_boundary((self.offset + PAGE).min(self.text.len()));
        let slice = js::quoted(&self.text[self.offset..end]);
        let last = end == self.text.len();
        let (batch, index) = (self.batch, self.index);
        self.index += 1;
        self.offset = end;
        self.expires = Instant::now() + IDLE;
        format!(r#"{{"batch":{batch},"index":{index},"last":{last},"slice":{slice}}}"#)
    }

    // Called only through the usual authenticated and authorized link.sync dispatch. A
    // continuation neither admits a new watch nor advances any part or delta baseline.
    pub fn next(session: &Session, side: &dyn Side, request: &Value) -> Result<String> {
        let mut watch = session.watch.lock();
        let held = watch.transfer.as_mut().ok_or_else(expired)?;
        if request.at("batch").as_u64() != Some(held.batch) || request.whole("index") != Some(held.index) {
            return Err(expired());
        }
        if session.over.is_cancelled()
            || held.expires <= Instant::now()
            || side.principal(&session.device).as_ref() != Some(&held.principal)
            || side.team() != held.team
        {
            watch.transfer = None;
            return Err(expired());
        }
        let page = held.page();
        if held.offset == held.text.len() {
            watch.transfer = None;
        }
        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_BATCH, Transfer};

    #[test]
    fn a_batch_over_the_limit_is_refused_in_full() {
        assert!(Transfer::check_size(MAX_BATCH).is_ok());
        assert!(Transfer::check_size(MAX_BATCH + 1).is_err());
    }
}
