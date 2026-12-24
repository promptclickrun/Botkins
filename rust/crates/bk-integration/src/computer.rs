//! The local computer and a visiting node both use the Link's screen and the browser's working tab.
use crate::computer_policy::{ComputerPolicy, PrivateEntry};
use bk_base::{Error, Json, Result, Value};
use bk_browser::{feature::Browser, working::WorkingTab};
use bk_computer::{
    driver::Places,
    feature::{ComputerFeature, Setup},
    neighbours::{self, DisplayInfo, Injection, Injector, Screen, Shot},
};
use bk_core::{Automation, BoxFuture, Workspace};
use bk_node::ports::Adapters;
use bk_payments::feature::PaymentsFeature;
use bk_screen::{BotFrame, Display, FrameRequest, InjectJob, ScreenCalls};
use bk_tools::tools::Tools;
use std::sync::{Arc, Weak};

struct Tab(Weak<WorkingTab>);
fn closed() -> Error {
    Error::new("The browser is no longer available.")
}

impl neighbours::WorkingTab for Tab {
    fn epoch(&self) -> Option<u64> {
        Some(self.0.upgrade()?.epoch())
    }
    fn enter(&self, name: &str, epoch: Option<u64>) -> BoxFuture<Result<Box<dyn Send>>> {
        let owned = name.to_owned();
        let tab = self.0.upgrade();
        Box::pin(async move { tab.ok_or_else(closed)?.enter_screen(&owned, epoch).await })
    }
    fn captured(&self, epoch: Option<u64>) -> Result<()> {
        self.0.upgrade().ok_or_else(closed)?.captured(epoch.ok_or_else(closed)?)
    }
}

fn display(d: DisplayInfo) -> Display {
    Display { id: d.id, label: d.label.unwrap_or_default(), width: d.width as u32, height: d.height as u32, primary: d.primary }
}

struct Input(Arc<dyn bk_screen::Injector>);
impl Injector for Input {
    fn inject(&self, job: Injection) -> BoxFuture<Result<()>> {
        let input = self.0.clone();
        Box::pin(async move {
            // The computer keeps the button state between batches. A move before the next
            // button event carries that state. The screen validates every event again.
            let pressed = job
                .events
                .iter()
                .find(|e| matches!(e.text("type"), Some("move" | "down" | "up" | "click" | "doubleClick" | "rightClick")))
                .is_some_and(|e| e.yes("drag"));
            let events = bk_screen::clean_events(&Value::Array(job.events), pressed)?.events;
            input
                .inject(InjectJob {
                    display: display(job.display),
                    displays: job.displays.into_iter().map(display).collect(),
                    bounds: job.bounds.map(|b| bk_screen::Bounds { x: b.x as i64, y: b.y as i64, width: b.width as i64, height: b.height as i64 }),
                    events,
                    release: false,
                })
                .await
        })
    }
}

struct Surface(Weak<ScreenCalls>);
impl Surface {
    fn source(&self) -> Option<Arc<dyn bk_screen::Capture>> {
        self.0.upgrade()?.screen().source()
    }
}
fn unavailable() -> Error {
    Error::new(bk_screen::NO_VIEWING)
}
impl Screen for Surface {
    fn displays(&self) -> BoxFuture<Result<Vec<Value>>> {
        let source = self.source();
        Box::pin(async move { Ok(source.ok_or_else(unavailable)?.sources().await?.iter().map(Display::to_json).collect()) })
    }
    fn capture(&self, display: &str, max_width: u32, quality: u8) -> BoxFuture<Result<Shot>> {
        let source = self.source();
        let request = FrameRequest { display: display.to_owned(), max_width, quality: quality.into() };
        Box::pin(async move {
            let frame = source.ok_or_else(unavailable)?.frame(request).await?;
            Ok(Shot { jpeg: frame.jpeg, width: Some(frame.width.into()), height: Some(frame.height.into()) })
        })
    }
    fn permissions(&self) -> Option<BoxFuture<Result<Value>>> {
        let source = self.source()?;
        if !source.knows_permissions() {
            return None;
        }
        Some(Box::pin(async move { Ok(source.granted().await.to_json()) }))
    }
    fn request(&self, kind: &str) -> Option<BoxFuture<Result<()>>> {
        let source = self.source()?;
        let kind = bk_screen::Permission::parse(kind);
        Some(Box::pin(async move {
            source.request(kind?).await?;
            Ok(())
        }))
    }
    fn input_bounds(&self, id: &str) -> Option<Result<neighbours::Bounds>> {
        self.source()?
            .input_bounds(id)
            .transpose()
            .map(|b| b.map(|b| neighbours::Bounds { x: b.x as f64, y: b.y as f64, width: b.width as f64, height: b.height as f64 }))
    }
    fn injector(&self) -> std::result::Result<Arc<dyn Injector>, String> {
        let calls = self.0.upgrade().ok_or_else(|| bk_screen::NO_VIEWING.to_owned())?;
        let input = calls.screen().injector().map_err(|e| e.message().to_owned())?;
        Ok(Arc::new(Input(input)))
    }
}

fn privacy(browser: &Arc<Browser>, payments: &Arc<PaymentsFeature>) -> PrivateEntry {
    let paused = Arc::downgrade(browser.working());
    let busy = Arc::downgrade(browser.engine());
    let locked = busy.clone();
    let secrets = busy.clone();
    let wallet = Arc::downgrade(payments);
    PrivateEntry {
        tab_paused: Arc::new(move || paused.upgrade().is_none_or(|t| t.is_paused())),
        payment_busy: Arc::new(move || busy.upgrade().is_none_or(|e| e.payments().busy())),
        payment_locked: Arc::new(move || locked.upgrade().is_none_or(|e| e.payments().locked())),
        screen_protected: Arc::new(move || wallet.upgrade().is_none_or(|p| p.agent().protecting_screen())),
        secret_visible: Arc::new(move || {
            secrets.upgrade().is_none_or(|e| e.tabs().iter().any(|t| t.secret_lock().is_some_and(|lock| lock.has_visible_secret)))
        }),
    }
}

pub fn setup(ws: &Arc<Workspace>, tools: &Arc<Tools>, browser: &Arc<Browser>, payments: &Arc<PaymentsFeature>, screen: &Arc<ScreenCalls>) -> Setup {
    let bin = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|p| p.to_owned()));
    let mut setup = Setup::bundled(Places::here(bk_core::assets::resources(), bin));
    let around = &mut setup.neighbours;
    let policy = ComputerPolicy::new(tools.clone(), privacy(browser, payments));
    around.scope = policy.clone();
    around.privacy = policy;
    around.tab = Arc::new(Tab(Arc::downgrade(browser.working())));
    let surface = Arc::new(Surface(Arc::downgrade(screen)));
    around.screen = Some(if surface.source().is_some() { surface } else { Arc::new(neighbours::HostScreen { host: ws.host.clone(), injector: None }) });
    // A person who watches the screen from a phone is told what a bot does on it, with a picture while they watch.
    let watched = Arc::downgrade(screen);
    around.viewing = Arc::new(move || watched.upgrade().is_some_and(|calls| !calls.screen().viewers().is_empty()));
    // What the person says while a bot works on the screen goes to that work at once.
    let steered = Arc::downgrade(ws);
    around.corrects = Arc::new(move |turn, how| {
        if let Some(ws) = steered.upgrade() {
            ws.engine().corrects_display(&ws, turn, how);
        }
    });
    let told = Arc::downgrade(screen);
    around.activity = Arc::new(move |marker, frame| {
        let Some(calls) = told.upgrade() else { return };
        // A side that isn't a number is read from the picture itself.
        let side = |value: &Value| value.as_u64().and_then(|side| u32::try_from(side).ok()).unwrap_or_default();
        let frame = frame.map(|frame| BotFrame { width: side(&frame.width), height: side(&frame.height), jpeg: frame.jpeg });
        calls.screen().note_bot_activity(&marker, frame);
    });
    setup
}

pub fn connect(ws: &Arc<Workspace>, browser: &Browser, computer: &ComputerFeature) -> Adapters {
    let pause = Arc::downgrade(computer.computer());
    let resume = pause.clone();
    let counted = Arc::downgrade(ws);
    browser.working().connect(move |n| {
        n.pause_computer = Some(Arc::new(move || {
            // Counted as a takeover: the computer stops for the person in the browser.
            if let Some(counted) = counted.upgrade().and_then(|ws| ws.services.get::<dyn Automation>()) {
                counted.paused("other");
            }
            let held = pause.upgrade().map(|c| c.pause_and_drain());
            Box::pin(async move {
                if let Some(held) = held {
                    held.await
                }
            })
        }));
        n.resume_computer = Some(Arc::new(move || {
            let current = resume.upgrade();
            Box::pin(async move {
                if let Some(c) = current {
                    c.resume().await
                }
            })
        }));
    });
    let screen = computer.neighbours().screen.clone();
    let injector = screen.as_ref().and_then(|s| s.injector().ok());
    Adapters {
        screen,
        injector,
        computer: Some(crate::node_computer::NodeComputer::new(computer.computer())),
        live: Some(computer.computer().clone()),
        ..Default::default()
    }
}

/// The policy editor includes device tools even before a device is paired or enabled.
pub fn catalog(tools: &Tools, mac: &Arc<bk_mac::feature::Mac>, browser: &Arc<Browser>, computer: &Arc<ComputerFeature>) {
    let (mac, browser, computer) = (Arc::downgrade(mac), Arc::downgrade(browser), Arc::downgrade(computer));
    tools.set_catalog_extras(move |ws| {
        let mut out = mac.upgrade().map(|mac| mac.catalog(ws)).unwrap_or_default();
        if let Some(browser) = browser.upgrade() {
            out.extend(bk_browser::feature::catalog(browser.router()));
        }
        if let Some(computer) = computer.upgrade() {
            let definitions = bk_computer::tools::ComputerTools::new(computer.computer().clone()).catalog();
            out.extend(definitions.iter().map(bk_tools::view::view));
        }
        out.extend(bk_care::tools::UpdateTools::catalog().iter().map(bk_tools::view::view));
        out
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use bk_browser::engine::{EngineOptions, NativeBrowserEngine};
    use bk_computer::neighbours::WorkingTab as _;
    use std::time::Duration;
    #[tokio::test]
    async fn a_live_capture_holds_the_same_queue_as_browser_actions() {
        let engine = NativeBrowserEngine::new(EngineOptions::default());
        let working = WorkingTab::new(engine);
        let tab = Tab(Arc::downgrade(&working));
        let epoch = tab.epoch();
        let slot = tab.enter("screen.capture", epoch).await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(20), working.run("browser_list", |_| async { Ok(Value::Null) }, None, false)).await.is_err());
        tab.captured(epoch).unwrap();
        drop(slot);
        tokio::time::timeout(Duration::from_secs(1), working.run("browser_list", |_| async { Ok(Value::Null) }, None, false)).await.unwrap().unwrap();
        assert!(tab.enter("screen.input", Some(epoch.unwrap() + 1)).await.is_err());
        assert!(tab.enter("browser_open", epoch).await.is_err());
        assert!(tab.captured(Some(epoch.unwrap() + 1)).is_err());
        drop(working);
        assert!(tab.enter("screen.capture", epoch).await.is_err());
    }
}
