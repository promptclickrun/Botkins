//! Waiting for several futures at once.

use std::{future::Future, pin::Pin, task::Poll};

/// Runs the futures together and gives their answers in the order they were given. They may borrow
/// from the caller, which `tokio::spawn` would not allow.
pub async fn all<T, F: Future<Output = T>>(futures: Vec<F>) -> Vec<T> {
    let mut futures: Vec<Pin<Box<F>>> = futures.into_iter().map(Box::pin).collect();
    let mut answers: Vec<Option<T>> = futures.iter().map(|_| None).collect();
    std::future::poll_fn(|context| {
        let mut pending = false;
        for (index, future) in futures.iter_mut().enumerate() {
            if answers[index].is_none() {
                match future.as_mut().poll(context) {
                    Poll::Ready(value) => answers[index] = Some(value),
                    Poll::Pending => pending = true,
                }
            }
        }
        if pending { Poll::Pending } else { Poll::Ready(()) }
    })
    .await;
    answers.into_iter().flatten().collect()
}
