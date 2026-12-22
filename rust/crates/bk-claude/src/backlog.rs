//! How much of a reply waits to be read by the client, and the wait of the turn that makes it.
//!
//! A turn writes the events of a reply faster than a slow client reads them. Each event's bytes are counted in as they are
//! queued and out as the client takes them. While the count is at the limit the turn waits before it reads anything more
//! from Claude Code, so the process waits on its full pipe and nothing grows. The most that waits is the limit plus the
//! one event that crossed it.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use tokio::sync::Notify;

/// The bytes of one reply that were queued and not yet taken.
pub struct Backlog {
    queued: AtomicUsize,
    limit: usize,
    /// The bytes of every reply of the service, for the host to look at.
    total: Option<Arc<AtomicUsize>>,
    taken: Notify,
}

impl Backlog {
    /// A backlog that makes the turn wait at `limit` bytes. Its bytes are also counted in `total`.
    pub fn new(limit: usize, total: Option<Arc<AtomicUsize>>) -> Arc<Self> {
        Arc::new(Self { queued: AtomicUsize::new(0), limit: limit.max(1), total, taken: Notify::new() })
    }

    /// Counts `bytes` in: they were queued for the client.
    pub fn add(&self, bytes: usize) {
        self.queued.fetch_add(bytes, Ordering::SeqCst);
        if let Some(total) = &self.total {
            total.fetch_add(bytes, Ordering::SeqCst);
        }
    }

    /// Counts `bytes` out: the client took them.
    pub fn take(&self, bytes: usize) {
        let before = self.queued.fetch_sub(bytes.min(self.queued.load(Ordering::SeqCst)), Ordering::SeqCst);
        if let Some(total) = &self.total {
            total.fetch_sub(bytes.min(before), Ordering::SeqCst);
        }
        self.taken.notify_waiters();
    }

    /// The client is gone: whatever waited is dropped with it, and nobody waits for room any more.
    pub fn close(&self) {
        let left = self.queued.swap(0, Ordering::SeqCst);
        if let Some(total) = &self.total {
            total.fetch_sub(left, Ordering::SeqCst);
        }
        self.taken.notify_waiters();
    }

    /// How many bytes wait.
    pub fn queued(&self) -> usize {
        self.queued.load(Ordering::SeqCst)
    }

    /// Waits until fewer than `limit` bytes wait. Without a reader that takes them it waits for as long as it takes:
    /// the request's own cancel, which the caller races against this, ends it.
    pub async fn room(&self) {
        loop {
            let taken = self.taken.notified();
            tokio::pin!(taken);
            // Registered before the count is looked at, so a take between the two is not missed.
            taken.as_mut().enable();
            if self.queued() < self.limit {
                return;
            }
            taken.await;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn room_waits_for_the_client_to_take_enough() {
        let total = Arc::new(AtomicUsize::new(0));
        let backlog = Backlog::new(100, Some(total.clone()));
        backlog.add(60);
        tokio::time::timeout(Duration::from_millis(50), backlog.room()).await.expect("under the limit there is room");
        backlog.add(60);
        assert_eq!((backlog.queued(), total.load(Ordering::SeqCst)), (120, 120));
        assert!(tokio::time::timeout(Duration::from_millis(50), backlog.room()).await.is_err(), "over the limit there is none");
        let waiting = tokio::spawn({
            let backlog = backlog.clone();
            async move { backlog.room().await }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiting.is_finished());
        backlog.take(30);
        tokio::time::timeout(Duration::from_secs(2), waiting).await.expect("the wait ended when the client took bytes").unwrap();
        assert_eq!((backlog.queued(), total.load(Ordering::SeqCst)), (90, 90));
    }

    #[tokio::test]
    async fn closing_frees_the_waiter_and_the_total() {
        let total = Arc::new(AtomicUsize::new(0));
        let backlog = Backlog::new(10, Some(total.clone()));
        backlog.add(500);
        let waiting = tokio::spawn({
            let backlog = backlog.clone();
            async move { backlog.room().await }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        backlog.close();
        tokio::time::timeout(Duration::from_secs(2), waiting).await.unwrap().unwrap();
        assert_eq!((backlog.queued(), total.load(Ordering::SeqCst)), (0, 0));
        // Taking more than is there does not wrap around.
        backlog.take(5);
        assert_eq!((backlog.queued(), total.load(Ordering::SeqCst)), (0, 0));
    }
}
