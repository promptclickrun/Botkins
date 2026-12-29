//! Steering and dispatch share one short admission point. Never hold it
//! through an approval, model call or running effect.
use bk_base::{Error, Result};
use parking_lot::Mutex;
use std::{future::Future, sync::Arc};
use tokio_util::sync::CancellationToken;

use crate::Turn;

#[derive(Default)]
pub struct Instructions {
    pub order: Arc<tokio::sync::Mutex<()>>,
    ancestor: Option<CancellationToken>,
    pub operations: Arc<crate::operations::Operations>,
    current: Mutex<(u64, CancellationToken, Option<i64>)>,
}

impl Instructions {
    pub fn starting(revision: u64) -> Self {
        Self { current: Mutex::new((revision, CancellationToken::new(), None)), ..Default::default() }
    }
    pub fn revision(&self) -> u64 {
        self.current.lock().0
    }

    /// Called while holding order, after the harness accepts the update.
    pub fn advance(&self) -> u64 {
        let mut current = self.current.lock();
        current.0 = current.0.saturating_add(1);
        current.2 = Some(bk_base::now_ms());
        let next = self.ancestor.as_ref().map(CancellationToken::child_token).unwrap_or_default();
        std::mem::replace(&mut current.1, next).cancel();
        current.0
    }

    pub fn snapshot(self: &Arc<Self>) -> Instruction {
        let (revision, changed, accepted_at) = self.current.lock().clone();
        Instruction { owner: self.clone(), revision, changed, accepted_at }
    }
}

impl Turn {
    pub fn instructions(&self) -> Arc<Instructions> {
        self.parts.get_or_put(Instructions::default)
    }
}

/// Passed independently of model arguments. A deferred batch inherits the
/// original instruction even when an individual entry starts much later.
#[derive(Clone)]
pub struct Instruction {
    owner: Arc<Instructions>,
    revision: u64,
    changed: CancellationToken,
    accepted_at: Option<i64>,
}

tokio::task_local! {
    static ACTIVE: Instruction;
}

impl Instruction {
    /// A helper has its own conversation and revision counter. A change of
    /// its parent's instructions also withdraws admission, including for a
    /// helper that first gets CPU time *after* the change was accepted.
    pub fn child(&self) -> Instructions {
        Instructions {
            operations: self.owner.operations.clone(),
            order: self.owner.order.clone(),
            ancestor: Some(self.changed.clone()),
            current: Mutex::new((0, self.changed.child_token(), self.accepted_at)),
        }
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    /// Relative dates are anchored to the message that requested them,
    /// including a correction accepted after the run originally began.
    pub fn accepted_at(&self) -> Option<i64> {
        self.accepted_at
    }
    pub fn active() -> Option<Self> {
        ACTIVE.try_with(Clone::clone).ok()
    }
    pub fn changed(&self) -> bool {
        self.changed.is_cancelled()
    }
    pub async fn withdrawn(&self) {
        self.changed.cancelled().await
    }
    pub async fn scope<T>(self, work: impl Future<Output = T>) -> T {
        ACTIVE.scope(self, work).await
    }
    pub async fn admit(&self, expected: u64) -> Result<()> {
        let _guard = self.owner.order.lock().await;
        if expected != self.revision || self.changed() {
            return Err(Error::new("Skipped because the request changed."));
        }
        Ok(())
    }
    /// For adapters that launch a change synchronously or on their first
    /// poll. Prepare the command, ask for consent and save any reservation
    /// *before* calling this. The closure must recheck live access and start
    /// the operation without an intervening wait. Release the ordering lock
    /// at the first suspension so steering never waits for a remote answer.
    pub async fn dispatch<F: Future>(&self, start: impl FnOnce() -> Result<F>) -> Result<F::Output> {
        let mut order = Some(self.owner.order.lock().await);
        if self.changed() {
            return Err(Error::coded("SKIPPED", "Skipped because the request changed."));
        }
        let mut work = std::pin::pin!(start()?);
        Ok(std::future::poll_fn(|cx| {
            let result = work.as_mut().poll(cx);
            drop(order.take());
            result
        })
        .await)
    }

    pub async fn check_active() -> Result<()> {
        if let Some(current) = Self::active() {
            current.admit(current.revision).await?;
        }
        Ok(())
    }
    pub async fn run<T>(stamp: Option<Self>, work: impl Future<Output = T>) -> T {
        match stamp {
            Some(stamp) => stamp.scope(work).await,
            None => work.await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn launch_is_serialized_with_acceptance_but_waiting_for_an_answer_is_not() {
        let rules = Arc::new(Instructions::default());
        let request = rules.snapshot();
        let launched = request
            .dispatch(|| {
                assert!(rules.order.try_lock().is_err());
                Ok(async {
                    assert!(rules.order.try_lock().is_err());
                    tokio::task::yield_now().await;
                    let _lock = rules.order.try_lock().expect("a pending reply must not block a new instruction");
                    rules.advance();
                    7
                })
            })
            .await;
        assert_eq!(launched.unwrap(), 7);
        let stale = request.dispatch(|| -> Result<std::future::Ready<()>> { panic!("stale launch") }).await.unwrap_err();
        assert_eq!(stale.code(), Some("SKIPPED"));
    }

    #[tokio::test]
    async fn parent_corrections_withdraw_worker_admission_but_not_the_reverse() {
        let parent = Arc::new(Instructions::starting(4));
        let start = parent.snapshot();
        let helper = Arc::new(start.child());
        let first = helper.snapshot();
        {
            let _order = helper.order.lock().await;
            helper.advance();
        }
        assert!(first.admit(0).await.is_err());
        assert!(start.admit(4).await.is_ok());
        assert!(helper.snapshot().admit(1).await.is_ok());
        {
            let _order = parent.order.lock().await;
            parent.advance();
            helper.advance();
        }
        assert!(helper.snapshot().admit(2).await.is_err());
        let delayed = Arc::new(start.child());
        assert!(delayed.snapshot().admit(0).await.is_err());
        let fresh = Arc::new(parent.snapshot().child());
        assert!(fresh.snapshot().admit(0).await.is_ok());
    }

    #[tokio::test]
    async fn an_effect_cannot_pass_an_accepted_correction_in_flight() {
        for seed in 0..100u64 {
            let instructions = Arc::new(Instructions::starting(seed));
            let sample = instructions.snapshot();
            let _guard = instructions.order.lock().await;
            let order = sample.clone();
            let waiting = tokio::spawn(async move {
                for _ in 0..(seed.wrapping_mul(761) % 7) {
                    tokio::task::yield_now().await;
                }
                order.scope(Instruction::check_active()).await
            });
            for _ in 0..(seed.wrapping_mul(139) % 11) {
                tokio::task::yield_now().await;
            }
            assert_eq!(instructions.advance(), seed + 1);
            drop(_guard);
            assert!(waiting.await.unwrap().is_err());
            assert!(sample.changed());
            let latest = instructions.snapshot();
            assert!(latest.admit(seed).await.is_err());
            assert!(latest.admit(seed + 1).await.is_ok());
        }
    }
}
