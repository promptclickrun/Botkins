//! One gateway request, including failed sends, rejected responses and interrupted
//! streams. The guard settles on cancellation too. A normal step owns its charge,
//! so only rejected generations with known usage need a separate ledger entry.
use super::*;
use bk_proto::outcome::{Attempt, Purpose, Tokens};

pub(super) struct Transport {
    session: Arc<Session>,
    start: Instant,
    pub decoder: Decoder,
    pub status: Option<u16>,
    pub purpose: Purpose,
    priority: bool,
    accepted: bool,
    revision: u64,
    measure: bool,
}

impl Transport {
    pub(super) fn new(session: &Arc<Session>, decoder: Decoder, purpose: Purpose, priority: bool) -> Self {
        let (revision, measure) = session.lock().live.turn.as_ref().map_or((0, false), |turn| (turn.steers.revision, turn.measurements.is_some()));
        Self { session: session.clone(), start: Instant::now(), decoder, status: None, purpose, priority, accepted: false, revision, measure }
    }

    pub(super) fn read(&mut self, chunk: Option<&[u8]>) -> Outcome<Vec<Event>> {
        let events = self.decoder.read(chunk)?;
        if let Some(Event::Done(done)) = events.last()
            && let Some(tier) = done["service_tier"].as_str()
        {
            self.priority = tier == "priority";
        }
        Ok(events)
    }

    pub(super) async fn accept(mut self, response: &Value, tools: bool) {
        let data = step_usage(response, tools);
        self.accepted = true;
        self.session.received("session.step.ended", &data, false).await;
        if self.measure {
            self.settle(Some(&data));
        }
    }

    fn rejected_usage(&self) -> Option<Value> {
        match &self.decoder {
            Decoder::Responses(d) => d.reported.as_ref().map(|response| step_usage(response, false)),
            Decoder::Chat(d) if d.response["usage"].is_object() => Some(step_usage(&d.response, false)),
            Decoder::Messages(d) if d.usage.is_object() => {
                let mut usage = d.usage.clone();
                let read = usage["cache_read_input_tokens"].as_u64().unwrap_or_default();
                usage["input_tokens"] = usage["input_tokens"].as_u64().unwrap_or_default().saturating_add(read).into();
                usage["input_tokens_details"] = json!({"cached_tokens":read});
                Some(step_usage(&json!({"usage":usage}), false))
            }
            _ => None,
        }
    }

    fn settle(&self, usage: Option<&Value>) {
        if !self.measure && usage.is_none() {
            return;
        }
        let mut state = self.session.lock();
        if !self.accepted
            && let Some(data) = usage
        {
            let ctx = self.session.ctx(&mut state);
            state.live.add_step_usage(&ctx, data, false, true);
        }
        let Some(turn) = state.live.turn.as_mut() else { return };
        let Some(trace) = &mut turn.measurements else { return };
        let Some(epoch) = turn.measure_from else { return };
        let tokens = usage.and_then(|data| {
            let t = &data["tokens"];
            data["native"]["usage"]["input_tokens"].as_u64()?;
            Some(Tokens {
                fresh: t["input"].as_u64()?,
                read: t["cache"]["read"].as_u64().unwrap_or_default(),
                write: t["cache"]["write"].as_u64().unwrap_or_default(),
                output: t["output"].as_u64()?,
            })
        });
        let quote = tokens.and_then(|counts| {
            let native = &usage?["native"];
            turn.meter.as_ref()?.quote(counts, native, self.priority, self.accepted)
        });
        trace.record(Attempt {
            revision: self.revision,
            purpose: self.purpose,
            start_us: self.start.saturating_duration_since(epoch).as_micros() as u64,
            end_us: epoch.elapsed().as_micros() as u64,
            status: self.status,
            accepted: self.accepted,
            priority: self.priority,
            tokens,
            equivalent_usd: quote.map(|(cost, _)| cost),
            price_version: quote.map(|(_, version)| version),
        });
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        if !self.accepted {
            self.settle(self.rejected_usage().as_ref());
        }
    }
}
