//! For work that takes its time between two things a task waits for.

use tokio::runtime::{Handle, RuntimeFlavor};

/// Does `work` here, and lets another thread do meanwhile what this one was there for.
///
/// Only a few threads answer all calls, the window's, the phones' and the bots'. Whoever reads files or looks through a long history on
/// one of them takes it from everybody, and a few at the same moment stop everything. This is for such work in the middle of a task, when it
/// needs what the task borrows. Work that can be handed over goes to `spawn_blocking`, and what waits for one of the slow connections has to
/// ([`Store::takes_long`](bk_state::Store::takes_long)).
///
/// What else the same task does at that moment (the other arms of a `join!`) waits with it.
pub fn aside<T>(work: impl FnOnce() -> T) -> T {
    match Handle::try_current() {
        // A thread that may wait anyway just does it, and with a single thread there is no other one.
        Ok(here) if here.runtime_flavor() == RuntimeFlavor::MultiThread => tokio::task::block_in_place(work),
        _ => work(),
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::mpsc::channel, time::Duration};

    use super::aside;

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn the_only_thread_answers_while_somebody_looks_through_everything() {
        let (begins, mut began) = tokio::sync::mpsc::unbounded_channel();
        let (answered, answers) = channel();
        let look = tokio::spawn(async move {
            aside(|| {
                let _ = begins.send(());
                answers.recv_timeout(Duration::from_secs(5)).is_ok()
            })
        });
        began.recv().await.unwrap();
        // There is a single thread for both, and the look is on it.
        let _ = tokio::spawn(async move { answered.send(()) }).await;
        assert!(look.await.unwrap(), "nobody was answered");
    }

    #[tokio::test]
    async fn one_thread_alone_does_it_itself() {
        assert_eq!(aside(|| 7), 7);
        assert_eq!(tokio::task::spawn_blocking(|| aside(|| 7)).await.unwrap(), 7);
    }

    #[test]
    fn no_runtime_is_needed() {
        assert_eq!(aside(|| 7), 7);
    }
}
