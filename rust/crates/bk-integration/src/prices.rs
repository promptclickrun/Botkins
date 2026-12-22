//! The workspace's price table. One usage event can wake a refresh. There is no idle timer.
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicI64, Ordering},
};

use bk_base::{Json, Value, now_ms};
use bk_core::{BoxFuture, Feature, Workspace};
use bk_models::pricing::{PriceFetch, PriceRefresh, backfill_run_prices, repair_providerless_billing};
use bk_state::State;
use tokio::{sync::Notify, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use crate::model_http::ModelHttp;

// Same retry interval as workspace.mjs. PriceRefresh separately enforces the one-day TTL.
const CHECK_MS: i64 = 6 * 3_600_000;

struct Table {
    saved: PriceRefresh,
    overrides: Value,
}

impl Table {
    fn apply(&mut self, overrides: &Value) {
        self.overrides = overrides.clone();
        self.saved.apply(overrides);
    }
}

struct Prices {
    table: Mutex<Table>,
    next: AtomicI64,
    used: Notify,
}

impl Prices {
    #[allow(deprecated)] // `try_update` is newer than the oldest Rust this builds with.
    fn request(&self, now: i64) {
        if self
            .next
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |due| (now >= due || due.saturating_sub(now) > CHECK_MS).then(|| now.saturating_add(CHECK_MS)))
            .is_ok()
        {
            self.used.notify_one();
        }
    }

    async fn serve(&self, http: &impl PriceFetch) {
        loop {
            self.used.notified().await;
            // Only the Arc to the rate table, metadata and overrides are cloned.
            let mut pending = self.table.lock().unwrap().saved.clone();
            let changed = pending.refresh_saved(http, now_ms(), false, &|line| tracing::warn!("{line}")).await;
            let mut table = self.table.lock().unwrap();
            if changed {
                pending.apply(&table.overrides);
            }
            // A 304 also advances fetchedAt.
            table.saved = pending;
        }
    }
}

pub fn demand(ws: &Workspace) {
    if let Some(prices) = ws.services.get::<Prices>() {
        prices.request(now_ms());
    }
}

pub(crate) fn apply(ws: &Workspace, overrides: &Value) {
    if let Some(prices) = ws.services.get::<Prices>() {
        prices.table.lock().unwrap().apply(overrides);
    }
}

struct Refresh<F> {
    prices: Arc<Prices>,
    fetch: Arc<F>,
    stop: CancellationToken,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl<F: PriceFetch + Send + Sync + 'static> Feature for Refresh<F> {
    fn migrate(&self, state: &mut State) {
        let overrides = state.settings().at("pricing").at("overrides");
        let price = {
            let mut table = self.prices.table.lock().unwrap();
            table.apply(overrides);
            table.saved.pricer(overrides)
        };
        state.change_runs(
            |run| run.usage.as_ref().is_some_and(|u| !u.truthy("billing") && !u.has("apiCost") && u.number("cacheWrite").is_some()),
            |run| {
                backfill_run_prices(std::slice::from_mut(run), &price);
            },
        );
        state.change_runs(
            |run| run.usage.as_ref().is_some_and(|u| u.text("billing") == Some("api")) && !run.model.as_ref().is_some_and(|model| model.truthy("provider")),
            |run| {
                repair_providerless_billing(std::slice::from_mut(run));
            },
        );
    }

    fn start(&self, _: &Arc<Workspace>) {
        let mut task = self.task.lock().unwrap();
        if task.is_some() || self.stop.is_cancelled() {
            return;
        }
        let (stop, prices, http) = (self.stop.clone(), self.prices.clone(), self.fetch.clone());
        *task = Some(tokio::spawn(async move {
            tokio::select! {
                biased;
                () = stop.cancelled() => {}
                () = prices.serve(http.as_ref()) => {}
            }
        }));
    }

    fn stop(&self, _: &Arc<Workspace>) -> BoxFuture<()> {
        self.stop.cancel();
        let task = self.task.lock().unwrap().take();
        Box::pin(async move {
            if let Some(task) = task {
                let _ = task.await;
            }
        })
    }
}

pub fn install(ws: &Workspace, http: ModelHttp) {
    install_with(ws, http);
}

fn install_with(ws: &Workspace, http: impl PriceFetch + Send + Sync + 'static) {
    let prices = Arc::new(Prices {
        table: Mutex::new(Table { saved: PriceRefresh::open(ws.dir()), overrides: Value::Null }),
        next: AtomicI64::new(0),
        used: Notify::new(),
    });
    ws.services.put(prices.clone());
    ws.add_feature(Arc::new(Refresh { prices, fetch: Arc::new(http), stop: ws.closing().child_token(), task: Mutex::new(None) }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_base::json;
    use bk_core::{Headless, Opening};
    use bk_models::pricing::PriceAnswer;
    use std::{sync::atomic::AtomicUsize, time::Duration};

    struct Stall {
        calls: Arc<AtomicUsize>,
        began: Arc<Notify>,
        cancelled: CancellationToken,
    }
    impl PriceFetch for Stall {
        async fn fetch(&self, _: &str, _: Option<&str>, _: Duration) -> Result<PriceAnswer, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let _guard = self.cancelled.clone().drop_guard();
            self.began.notify_one();
            std::future::pending().await
        }
    }

    #[tokio::test]
    async fn idle_demand_coalescing_override_and_stop() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::open(Opening {
            dir: dir.path().into(),
            version: "test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: Default::default(),
        })
        .unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let began = Arc::new(Notify::new());
        let cancelled = CancellationToken::new();
        install_with(&ws, Stall { calls: calls.clone(), began: began.clone(), cancelled: cancelled.clone() });
        let features = ws.every_feature();
        for feature in &features {
            feature.migrate(&mut ws.write());
            feature.start(&ws);
        }
        tokio::task::yield_now().await;
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        for _ in 0..1000 {
            demand(&ws);
        }
        tokio::time::timeout(Duration::from_secs(3), began.notified()).await.unwrap();
        let service = ws.services.get::<Prices>().unwrap();
        let due = service.next.load(Ordering::Relaxed);
        service.request(due - 1);
        assert_eq!(service.next.load(Ordering::Relaxed), due);
        service.request(due);
        assert_eq!(service.next.load(Ordering::Relaxed), due + CHECK_MS);
        apply(&ws, &json!({"fixture":{"input":1,"output":3}}));
        {
            let table = service.table.lock().unwrap();
            assert!(table.saved.pricer(&table.overrides).lookup("fixture", None).unwrap().is_override);
        }
        for feature in features {
            tokio::time::timeout(Duration::from_secs(3), feature.stop(&ws)).await.unwrap();
        }
        assert!(cancelled.is_cancelled());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
