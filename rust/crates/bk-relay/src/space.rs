//! What runs the shared spaces' publisher and alerts: the timers, the network and the one call that tells of a change.
//!
//! The rules are in `bk_team::space_links` and `bk_team::space_alerts`; this file only gives them a clock to wait on, a way to reach the
//! relay and a place to be told. The publisher waits for the soonest thing that is due and nothing else; the daily alert looks every
//! [`bk_team::space_alerts::EVERY_MS`] milliseconds while its hours (8:00 to noon) last, and once an hour outside them. Follows
//! mobile/link-host/space-links.mjs and space-alerts.mjs.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use bk_base::Value;
use bk_team::space_alerts::{AlertsHost, EVERY_MS, HOUR, SpaceAlerts, UNTIL};
use bk_team::space_links::{LinksHost, Request, SpaceLinks};
use bk_team::spaces::Spaces;
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use tokio::task::JoinHandle;

use crate::net::{Call, Net};

/// Sends one of the publisher's requests. Answers its status, or nothing when it failed or ran out of time.
pub async fn fetch(net: &dyn Net, request: Request) -> Option<u16> {
    let call = Call { method: request.method, url: request.url, headers: request.headers, body: request.body, timeout_ms: request.timeout_ms };
    net.send(call).await.ok().map(|answer| answer.status)
}

enum Order {
    Sync,
    Rekey(Value),
}

/// The publisher of link copies, waiting for what is due.
pub struct LinksDriver {
    orders: UnboundedSender<Order>,
    task: JoinHandle<()>,
}

impl LinksDriver {
    /// Starts the publisher over a host. It looks at what is saved at once.
    pub fn start<H: LinksHost + Send + 'static>(mut links: SpaceLinks, mut host: H) -> Self {
        let (orders, mut inbox) = unbounded_channel();
        let task = tokio::spawn(async move {
            let mut wait = links.sync(&mut host);
            loop {
                let sleep = async {
                    match wait {
                        Some(ms) => tokio::time::sleep(Duration::from_millis(ms.max(0) as u64)).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    biased;
                    order = inbox.recv() => match order {
                        Some(Order::Sync) => wait = links.sync(&mut host),
                        Some(Order::Rekey(old)) => wait = links.rekey(&mut host, &old),
                        None => {
                            links.stop();
                            return;
                        }
                    },
                    () = sleep => wait = links.run(&mut host).await,
                }
            }
        });
        Self { orders, task }
    }

    /// Something may have changed (a space was shared, the relay was switched): look again.
    pub fn sync(&self) {
        let _ = self.orders.send(Order::Sync);
    }

    /// The relay key was replaced; `old` is the key the copies out there were put with.
    pub fn rekey(&self, old: Value) {
        let _ = self.orders.send(Order::Rekey(old));
    }

    /// Stops for good: nothing is put or taken back after this.
    pub fn stop(&self) {
        self.task.abort();
    }
}

impl Drop for LinksDriver {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// What the alerts hold together: the memory of what was sent, the host's view and the spaces.
struct Alerts<H> {
    alerts: SpaceAlerts,
    host: H,
}

/// The alerts of shared spaces: one call per change, and the daily look.
pub struct AlertsDriver<H> {
    inner: Arc<Mutex<Alerts<H>>>,
    spaces: Arc<Mutex<Spaces>>,
    task: JoinHandle<()>,
}

impl<H: AlertsHost + Send + 'static> AlertsDriver<H> {
    /// Starts the daily look over a host, and makes the first one at once.
    pub fn start(host: H, spaces: Arc<Mutex<Spaces>>) -> Self {
        let inner = Arc::new(Mutex::new(Alerts { alerts: SpaceAlerts::default(), host }));
        let (held, shared) = (inner.clone(), spaces.clone());
        let task = tokio::spawn(async move {
            loop {
                let wait = {
                    let mut guard = held.lock().unwrap_or_else(PoisonError::into_inner);
                    let Alerts { alerts, host } = &mut *guard;
                    let spaces = shared.lock().unwrap_or_else(PoisonError::into_inner);
                    alerts.daily(&spaces, host);
                    let (_, hour) = host.local_day(bk_base::now_ms());
                    if (HOUR..UNTIL).contains(&hour) { EVERY_MS } else { 3_600_000 }
                };
                tokio::time::sleep(Duration::from_millis(wait as u64)).await;
            }
        });
        Self { inner, spaces, task }
    }

    /// The app says a person wrote a note or changed a panel (`link.spaceEvent`). Answers how many alerts were sent.
    pub fn space_event(&self, input: &Value) -> usize {
        let mut guard = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        let Alerts { alerts, host } = &mut *guard;
        let spaces = self.spaces.lock().unwrap_or_else(PoisonError::into_inner);
        alerts.event(&spaces, host, input)
    }

    /// Stops the daily look.
    pub fn stop(&self) {
        self.task.abort();
    }
}

impl<H> Drop for AlertsDriver<H> {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use bk_base::{Result, json};
    use bk_team::space_links::LinkRelay;

    use super::*;

    struct Counting {
        puts: Arc<AtomicUsize>,
        team: Value,
    }

    impl LinksHost for Counting {
        fn team(&self) -> Value {
            self.team.clone()
        }
        fn set_team(&mut self, team: Value) {
            self.team = team;
        }
        fn records(&self) -> Option<Vec<Value>> {
            Some(vec![json!({"id": "s1", "rev": 1})])
        }
        fn relay(&self) -> LinkRelay {
            LinkRelay { on: true, base: "wss://relay.example.com".into(), key: Some(crate::relay::new_relay_key()) }
        }
        async fn snapshot(&mut self, _id: &str) -> Result<Option<Value>> {
            Ok(Some(json!({"id": "s1", "items": []})))
        }
        fn new_share(&mut self) -> Value {
            json!({"id": "x", "salt": "y", "key": "z"})
        }
        fn fetch(&mut self, request: Request) -> impl Future<Output = Option<u16>> + Send {
            let puts = self.puts.clone();
            async move {
                if request.method == "PUT" {
                    puts.fetch_add(1, Ordering::Relaxed);
                }
                Some(204)
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_shared_space_is_put_once_and_the_next_look_waits_for_its_time() {
        let puts = Arc::new(AtomicUsize::new(0));
        let team =
            json!({"spaces": {"s1": {"access": "link", "share": {"id": "abc", "salt": "c2FsdA", "key": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}}}});
        let driver = LinksDriver::start(SpaceLinks::default(), Counting { puts: puts.clone(), team });
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        assert_eq!(puts.load(Ordering::Relaxed), 1);
        // Nothing is due for a long time: no timer fires, so time passing in small steps does nothing.
        tokio::time::advance(Duration::from_secs(60)).await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        assert_eq!(puts.load(Ordering::Relaxed), 1);
        driver.stop();
    }
}
