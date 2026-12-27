//! Rewrites of an upstream answer as it streams back to the engine.

use std::{
    pin::Pin,
    task::{Context, Poll},
};

use bytes::Bytes;
use futures_util::Stream;

use crate::{GatewayError, HttpBody};

/// One step that reads an answer's bytes and gives out the bytes that take their place.
pub trait Transform: Send {
    fn push(&mut self, chunk: &[u8]) -> Vec<u8>;
    /// The answer ended: whatever was held back.
    fn finish(&mut self) -> Vec<u8>;
}

/// An answer's body with each chunk passed through the steps in order.
pub(crate) struct Transformed {
    inner: HttpBody,
    steps: Vec<Box<dyn Transform>>,
    done: bool,
}

impl Transformed {
    pub(crate) fn new(inner: HttpBody, steps: Vec<Box<dyn Transform>>) -> Self {
        Self { inner, steps, done: false }
    }
}

pub(crate) fn push_all(steps: &mut [Box<dyn Transform>], chunk: &[u8]) -> Vec<u8> {
    let Some((first, rest)) = steps.split_first_mut() else { return chunk.to_vec() };
    let mut data = first.push(chunk);
    for step in rest {
        if data.is_empty() {
            break;
        }
        data = step.push(&data);
    }
    data
}

pub(crate) fn finish_all(steps: &mut [Box<dyn Transform>]) -> Vec<u8> {
    let mut carry = Vec::new();
    for step in steps {
        let mut out = if carry.is_empty() { Vec::new() } else { step.push(&carry) };
        out.extend(step.finish());
        carry = out;
    }
    carry
}

impl Stream for Transformed {
    type Item = Result<Bytes, GatewayError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        loop {
            if self.done {
                return Poll::Ready(None);
            }
            match self.inner.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Ok(chunk))) => {
                    let out = push_all(&mut self.steps, &chunk);
                    if !out.is_empty() {
                        return Poll::Ready(Some(Ok(Bytes::from(out))));
                    }
                }
                Poll::Ready(Some(Err(error))) => {
                    self.done = true;
                    return Poll::Ready(Some(Err(error)));
                }
                Poll::Ready(None) => {
                    self.done = true;
                    let out = finish_all(&mut self.steps);
                    return Poll::Ready((!out.is_empty()).then(|| Ok(Bytes::from(out))));
                }
            }
        }
    }
}
