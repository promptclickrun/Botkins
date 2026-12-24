//! What JavaScript's `AbortSignal` does for the loops: a stop that carries the sentence to say, and that can join several stops.

use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};

use bk_base::Error;
use futures_util::future::select_all;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

/// What is said when a stop had no sentence of its own.
const ABORTED: &str = "The operation was aborted.";

#[derive(Clone)]
struct Source {
    token: CancellationToken,
    why: Arc<Mutex<Option<Error>>>,
    /// When it was stopped, in the order of all stops of this process; zero while it was not stopped by an [`Abort`].
    at: Arc<AtomicU64>,
}

/// Puts the stops in the order they came.
static ORDER: AtomicU64 = AtomicU64::new(1);

/// Gives the stop. Dropping it stops nothing.
#[derive(Clone)]
pub struct Abort(Source);

/// Tells that something was stopped, and why.
#[derive(Clone)]
pub struct Signal(Arc<[Source]>);

impl Default for Abort {
    fn default() -> Self {
        Self::new()
    }
}

impl Abort {
    pub fn new() -> Self {
        Self(Source { token: CancellationToken::new(), why: Arc::default(), at: Arc::default() })
    }

    pub fn signal(&self) -> Signal {
        Signal(Arc::new([self.0.clone()]))
    }

    /// Stops with a sentence. The first stop is the one that counts.
    pub fn abort(&self, why: impl Into<Error>) {
        let mut held = self.0.why.lock();
        if held.is_none() && !self.0.token.is_cancelled() {
            *held = Some(why.into());
        }
        drop(held);
        self.note();
        self.0.token.cancel();
    }

    /// Stops with no sentence of its own.
    pub fn stop(&self) {
        self.note();
        self.0.token.cancel();
    }

    fn note(&self) {
        let _ = self.0.at.compare_exchange(0, ORDER.fetch_add(1, Ordering::SeqCst), Ordering::SeqCst, Ordering::SeqCst);
    }

    pub fn is_aborted(&self) -> bool {
        self.0.token.is_cancelled()
    }
}

impl Signal {
    /// Stops when any of them does.
    pub fn any(signals: &[&Signal]) -> Self {
        Self(signals.iter().flat_map(|signal| signal.0.iter().cloned()).collect())
    }

    /// Follows a token of the host.
    pub fn of(token: &CancellationToken) -> Self {
        Self(Arc::new([Source { token: token.clone(), why: Arc::default(), at: Arc::default() }]))
    }

    /// A signal that never stops.
    pub fn never() -> Self {
        Self(Arc::new([]))
    }

    pub fn is_aborted(&self) -> bool {
        self.0.iter().any(|source| source.token.is_cancelled())
    }

    /// The sentence of the first stop in time, or the general one: as `AbortSignal.any` does.
    pub fn reason(&self) -> Option<Error> {
        let source = self.0.iter().filter(|source| source.token.is_cancelled()).min_by_key(|source| match source.at.load(Ordering::SeqCst) {
            0 => u64::MAX,
            at => at,
        })?;
        Some(source.why.lock().clone().unwrap_or_else(|| Error::new(ABORTED)))
    }

    /// `signal.throwIfAborted()`.
    pub fn check(&self) -> Result<(), Error> {
        self.reason().map_or(Ok(()), Err)
    }

    /// Waits for the stop, and gives its sentence.
    pub async fn stopped(&self) -> Error {
        if self.0.is_empty() {
            std::future::pending::<()>().await;
        }
        select_all(self.0.iter().map(|source| Box::pin(source.token.clone().cancelled_owned()))).await;
        self.reason().unwrap_or_else(|| Error::new(ABORTED))
    }

    /// Waits for `work`, or ends with the stop's sentence as soon as it comes (`raceAbort`).
    pub async fn race<T>(&self, work: impl std::future::Future<Output = Result<T, Error>>) -> Result<T, Error> {
        self.check()?;
        tokio::select! {
            biased;
            why = self.stopped() => Err(why),
            done = work => done,
        }
    }

    /// `delay(ms, { signal })`.
    pub async fn sleep(&self, time: std::time::Duration) -> Result<(), Error> {
        self.race(async {
            tokio::time::sleep(time).await;
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_first_stop_gives_its_sentence_to_everyone_who_joined() {
        let (one, two) = (Abort::new(), Abort::new());
        let both = Signal::any(&[&one.signal(), &two.signal()]);
        assert!(both.check().is_ok());
        two.abort("The owner took control.");
        one.abort("later");
        assert_eq!(both.check().unwrap_err().message(), "The owner took control.");
        assert_eq!(both.stopped().await.message(), "The owner took control.");
        assert_eq!(one.signal().check().unwrap_err().message(), "later");
    }

    #[tokio::test]
    async fn a_stop_without_a_sentence_says_the_general_one_and_ends_a_race() {
        let one = Abort::new();
        let signal = one.signal();
        let waiting = tokio::spawn({
            let signal = signal.clone();
            async move { signal.race(std::future::pending::<Result<(), Error>>()).await }
        });
        tokio::task::yield_now().await;
        one.stop();
        assert_eq!(waiting.await.unwrap().unwrap_err().message(), ABORTED);
        assert!(Signal::never().check().is_ok());
    }
}
