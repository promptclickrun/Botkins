//! Announcing this computer on the local network, ported from `desktop/test/nearby.test.mjs`. No
//! socket is opened and no tool is run: the responder and the tool are stand-ins that record what
//! they are told, the interfaces are the test's own, and the waits run on a paused clock.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bk_base::json::json;
use bk_fleet::nearby::*;

// ---- computer_name ----

fn name_with(platform: &str, run: &dyn Fn(&str, &[&str]) -> std::io::Result<String>, host: Option<&str>) -> String {
    let host = host.map(str::to_owned);
    computer_name(platform, run, &move || host.clone())
}

#[test]
fn on_a_mac_the_computers_name_comes_from_scutil_trimmed() {
    let calls = Mutex::new(Vec::new());
    let run = |file: &str, args: &[&str]| {
        calls.lock().unwrap().push((file.to_owned(), args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>()));
        Ok("  Sam's MacBook Air\n".to_owned())
    };
    assert_eq!(name_with("macos", &run, Some("sams-mac.local")), "Sam's MacBook Air");
    assert_eq!(*calls.lock().unwrap(), vec![("/usr/sbin/scutil".to_owned(), vec!["--get".to_owned(), "ComputerName".to_owned()])]);
}

#[test]
fn on_a_mac_a_failing_or_empty_scutil_falls_back_to_the_host_name_without_its_domain() {
    let failing = |_: &str, _: &[&str]| Err(std::io::Error::other("ComputerName: not set"));
    assert_eq!(name_with("macos", &failing, Some("mac.tail1234.ts.net")), "mac");
    assert_eq!(name_with("macos", &|_, _| Ok("  \n".into()), Some("studio.local")), "studio");
}

#[test]
fn elsewhere_the_host_name_is_used_and_scutil_never_runs() {
    for platform in ["linux", "win32"] {
        let run = |_: &str, _: &[&str]| -> std::io::Result<String> { panic!("scutil must not run on {platform}") };
        assert_eq!(name_with(platform, &run, Some("desk.example.com")), "desk");
    }
    assert_eq!(name_with("linux", &|_, _| Ok(String::new()), None), "");
}

#[test]
fn a_computer_name_is_never_longer_than_60_characters() {
    let long = "x".repeat(100);
    assert_eq!(name_with("macos", &|_, _| Ok("x".repeat(100)), Some("h")).len(), 60);
    assert_eq!(name_with("linux", &|_, _| Ok(String::new()), Some(&long)).len(), 60);
    assert_eq!(name_with("macos", &|_, _| Err(std::io::Error::other("no")), Some(&long)).len(), 60);
}

// ---- service_name, host_label, address_key ----

#[test]
fn a_service_name_is_made_fit_for_one_mdns_label() {
    assert_eq!(service_name("Sam's MacBook Air"), "Sam's MacBook Air");
    assert_eq!(service_name("sams.mac.local"), "sams mac local");
    assert_eq!(service_name("a..b"), "a b");
    assert_eq!(service_name("a\u{0}b\u{7f}c\u{1b}d"), "abcd");
    assert_eq!(service_name("Line\nBreak"), "LineBreak");
    assert_eq!(service_name(&"a".repeat(100)), "a".repeat(63));
    // Cut between characters, never in the middle of one.
    assert_eq!(service_name(&"é".repeat(40)), "é".repeat(31));
    assert_eq!(service_name(&"😀".repeat(20)), "😀".repeat(15));
    assert_eq!(service_name(&format!("{}é", "a".repeat(62))), "a".repeat(62));
    for name in ["", "   ", "...", "\u{0}\u{1}"] {
        assert_eq!(service_name(name), "Botkins", "{name:?}");
    }
}

#[test]
fn a_host_label_is_lower_case_letters_and_digits_from_the_id() {
    assert_eq!(host_label("AB-cd_12 34"), "botkins-abcd1234.local");
    assert_eq!(host_label("0123456789abcdefXYZ"), "botkins-0123456789abcdef.local");
    for id in ["", "---"] {
        assert_eq!(host_label(id), "botkins-computer.local");
    }
}

fn lan(address: &str) -> Interface {
    Interface { address: address.into(), ipv4: true, internal: false }
}

#[test]
fn the_address_key_lists_only_external_ipv4_addresses_sorted() {
    let all = [
        Interface { address: "127.0.0.1".into(), ipv4: true, internal: true },
        lan("192.168.1.20"),
        Interface { address: "fe80::1".into(), ipv4: false, internal: false },
        lan("10.0.0.5"),
        lan("172.16.0.9"),
    ];
    assert_eq!(address_key(&all), "10.0.0.5,172.16.0.9,192.168.1.20");
    assert_eq!(address_key(&[]), "");
    assert_eq!(address_key(&[all[0].clone()]), "");
    // The order of the interfaces does not matter; an address does.
    let (a, b) = (lan("192.168.1.20"), lan("10.0.0.5"));
    assert_eq!(address_key(&[a.clone(), b.clone()]), address_key(&[b.clone(), a]));
    assert_ne!(address_key(&[lan("192.168.1.21"), b.clone()]), address_key(&[lan("192.168.1.20"), b]));
}

// ---- the announcer, by a responder ----

struct FakeService {
    spec: ServiceSpec,
    published: AtomicBool,
    stopped: AtomicUsize,
    silent: AtomicBool,
    events: Arc<Mutex<Vec<String>>>,
}

impl Service for FakeService {
    fn name(&self) -> String {
        self.spec.name.clone()
    }
    fn published(&self) -> bool {
        self.published.load(Ordering::SeqCst)
    }
    fn stop(&self, done: Box<dyn FnOnce() + Send>) {
        self.stopped.fetch_add(1, Ordering::SeqCst);
        self.events.lock().unwrap().push(format!("stop {}", self.spec.name));
        if !self.silent.load(Ordering::SeqCst) {
            done();
        }
    }
}

struct FakeResponder {
    destroyed: AtomicUsize,
    events: Arc<Mutex<Vec<String>>>,
    services: Arc<Mutex<Vec<Arc<FakeService>>>>,
    on_error: Arc<dyn Fn(&str) + Send + Sync>,
}

impl Responder for FakeResponder {
    fn publish(&self, spec: ServiceSpec) -> Result<Arc<dyn Service>, String> {
        let service = Arc::new(FakeService {
            spec: spec.clone(),
            published: AtomicBool::new(false),
            stopped: AtomicUsize::new(0),
            silent: AtomicBool::new(false),
            events: self.events.clone(),
        });
        self.services.lock().unwrap().push(service.clone());
        self.events.lock().unwrap().push(format!("publish {}", spec.name));
        Ok(service)
    }
    fn destroy(&self) {
        self.destroyed.fetch_add(1, Ordering::SeqCst);
        self.events.lock().unwrap().push("destroy".into());
    }
}

struct Harness {
    nearby: Nearby,
    events: Arc<Mutex<Vec<String>>>,
    responders: Arc<Mutex<Vec<Arc<FakeResponder>>>>,
    services: Arc<Mutex<Vec<Arc<FakeService>>>>,
    logs: Arc<Mutex<Vec<String>>>,
    addresses: Arc<Mutex<Vec<String>>>,
}

fn harness() -> Harness {
    let events = Arc::new(Mutex::new(Vec::new()));
    let responders = Arc::new(Mutex::new(Vec::new()));
    let services = Arc::new(Mutex::new(Vec::new()));
    let logs = Arc::new(Mutex::new(Vec::new()));
    let addresses = Arc::new(Mutex::new(vec!["192.168.1.20".to_owned()]));
    let create: CreateResponder = {
        let (events, responders, services) = (events.clone(), responders.clone(), services.clone());
        Arc::new(move |on_error| {
            let responder = Arc::new(FakeResponder { destroyed: AtomicUsize::new(0), events: events.clone(), services: services.clone(), on_error });
            responders.lock().unwrap().push(responder.clone());
            Ok(responder as Arc<dyn Responder>)
        })
    };
    let options = NearbyOptions {
        create: Some(create),
        interfaces: {
            let addresses = addresses.clone();
            Arc::new(move || addresses.lock().unwrap().iter().map(|address| lan(address)).collect())
        },
        log: {
            let logs = logs.clone();
            Arc::new(move |line| logs.lock().unwrap().push(line.to_owned()))
        },
        platform: "linux".into(),
        ..NearbyOptions::default()
    };
    Harness { nearby: Nearby::new(options), events, responders, services, logs, addresses }
}

impl Harness {
    fn names(&self) -> Vec<String> {
        self.services.lock().unwrap().iter().map(|service| service.spec.name.clone()).collect()
    }
    fn service(&self, at: usize) -> Arc<FakeService> {
        self.services.lock().unwrap()[at].clone()
    }
    fn events(&self) -> Vec<String> {
        self.events.lock().unwrap().clone()
    }
}

fn on() -> Announce {
    Announce::new("Sam's Mac", 4321, "AbCd-1234-efgh")
}

/// Lets the tasks that wait on the clock run, after the clock was moved.
async fn pass(by: Duration) {
    // Once so that a task that was just started has begun to wait, then the clock, then once more.
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    tokio::time::advance(by).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn it_publishes_a_botkins_service_with_the_port_a_host_from_the_id_and_txt_as_strings() {
    let h = harness();
    h.nearby.update(on());
    assert_eq!(h.services.lock().unwrap().len(), 1);
    let spec = h.service(0).spec.clone();
    assert_eq!(SERVICE_TYPE, "botkins");
    assert_eq!(
        spec,
        ServiceSpec {
            name: "Sam's Mac".into(),
            kind: "botkins".into(),
            port: 4321,
            host: host_label("AbCd-1234-efgh"),
            txt: vec![("v".into(), "1".into()), ("id".into(), "AbCd-1234-efgh".into())],
            disable_ipv6: true
        }
    );
    // The link protocol goes into TXT as a string; the name is made fit for mDNS.
    let other = harness();
    other.nearby.update(Announce { protocol: 3, name: "sams.mac".into(), ..on() });
    assert_eq!(other.service(0).spec.txt[0], ("v".to_owned(), "3".to_owned()));
    assert_eq!(other.service(0).spec.name, "sams mac");
}

#[tokio::test(start_paused = true)]
async fn announced_shows_what_is_announced_now_and_nothing_once_it_stops() {
    let h = harness();
    assert_eq!(h.nearby.announced(), None);
    h.nearby.update(on());
    h.service(0).published.store(true, Ordering::SeqCst);
    assert_eq!(
        h.nearby.announced(),
        Some(
            json!({ "name": "Sam's Mac", "port": 4321, "host": host_label("AbCd-1234-efgh"), "txt": { "v": "1", "id": "AbCd-1234-efgh" }, "published": true })
        )
    );
    assert_eq!(h.nearby.state(), NearbyState::On);
    h.nearby.stop();
    assert_eq!(h.nearby.announced(), None);
    assert_eq!(h.nearby.state(), NearbyState::Off);
}

#[tokio::test(start_paused = true)]
async fn update_with_the_same_values_does_nothing() {
    let h = harness();
    for _ in 0..3 {
        h.nearby.update(on());
    }
    assert_eq!(h.events(), vec!["publish Sam's Mac"]);
    assert_eq!(h.responders.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_changed_name_port_id_or_set_of_addresses_announces_again_and_the_old_one_is_stopped() {
    let h = harness();
    h.nearby.update(on());
    h.nearby.update(Announce { name: "Studio".into(), ..on() });
    assert_eq!(h.events(), vec!["publish Sam's Mac", "stop Sam's Mac", "destroy", "publish Studio"]);
    assert_eq!(h.service(0).stopped.load(Ordering::SeqCst), 1);
    assert_eq!(h.responders.lock().unwrap()[0].destroyed.load(Ordering::SeqCst), 1);

    let h = harness();
    h.nearby.update(on());
    h.nearby.update(Announce { port: 5555, ..on() });
    let made = h.services.lock().unwrap().len();
    assert_eq!((made, h.service(1).spec.port), (2, 5555));

    let h = harness();
    h.nearby.update(on());
    h.nearby.update(Announce { id: "other-id".into(), ..on() });
    assert_eq!(h.service(1).spec.txt[1].1, "other-id");
    assert_eq!(h.service(1).spec.host, host_label("other-id"));

    let h = harness();
    h.nearby.update(on());
    *h.addresses.lock().unwrap() = vec!["192.168.1.20".into(), "10.0.0.7".into()];
    h.nearby.update(on());
    assert_eq!(h.services.lock().unwrap().len(), 2);
    assert_eq!(h.service(0).stopped.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn off_or_a_missing_port_or_id_ends_the_announcement() {
    let h = harness();
    h.nearby.update(on());
    h.nearby.update(Announce { on: false, ..on() });
    assert_eq!(h.service(0).stopped.load(Ordering::SeqCst), 1);
    assert_eq!(h.responders.lock().unwrap()[0].destroyed.load(Ordering::SeqCst), 1);
    assert_eq!(h.nearby.announced(), None);
    assert_eq!(h.events().iter().filter(|event| event.starts_with("publish")).count(), 1);

    for missing in [Announce { port: 0, ..on() }, Announce { id: String::new(), ..on() }] {
        let h = harness();
        h.nearby.update(on());
        let mine = h.service(0);
        h.nearby.update(missing);
        assert_eq!(mine.stopped.load(Ordering::SeqCst), 1);
        assert_eq!(h.nearby.announced(), None);
    }
    let h = harness();
    h.nearby.update(Announce::off());
    assert!(h.events().is_empty());
}

#[tokio::test(start_paused = true)]
async fn stop_ends_the_announcement_and_a_later_refresh_does_not_bring_it_back() {
    let h = harness();
    h.nearby.update(on());
    h.nearby.stop();
    assert_eq!(h.service(0).stopped.load(Ordering::SeqCst), 1);
    assert_eq!(h.responders.lock().unwrap()[0].destroyed.load(Ordering::SeqCst), 1);
    *h.addresses.lock().unwrap() = vec!["10.1.1.1".into()];
    h.nearby.refresh();
    assert_eq!(h.services.lock().unwrap().len(), 1);
    assert_eq!(h.nearby.announced(), None);
    // Stop with nothing announced does nothing.
    let h = harness();
    h.nearby.stop();
    assert!(h.events().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_responder_slow_to_say_goodbye_is_let_go_after_a_moment() {
    let h = harness();
    h.nearby.update(on());
    h.service(0).silent.store(true, Ordering::SeqCst);
    h.nearby.stop();
    assert_eq!(h.responders.lock().unwrap()[0].destroyed.load(Ordering::SeqCst), 0);
    pass(Duration::from_millis(1500)).await;
    assert_eq!(h.responders.lock().unwrap()[0].destroyed.load(Ordering::SeqCst), 1);
}

#[tokio::test(start_paused = true)]
async fn refresh_announces_again_only_when_the_addresses_changed() {
    let h = harness();
    h.nearby.refresh();
    assert_eq!(h.services.lock().unwrap().len(), 0, "nothing was asked for yet");
    h.nearby.update(on());
    h.nearby.refresh();
    h.nearby.refresh();
    assert_eq!(h.services.lock().unwrap().len(), 1);
    *h.addresses.lock().unwrap() = vec!["192.168.50.2".into()];
    h.nearby.refresh();
    assert_eq!(h.services.lock().unwrap().len(), 2);
    assert_eq!(h.service(0).stopped.load(Ordering::SeqCst), 1);
    assert_eq!((h.service(1).spec.name.as_str(), h.service(1).spec.port), ("Sam's Mac", 4321));
    h.nearby.refresh();
    assert_eq!(h.services.lock().unwrap().len(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_name_that_is_taken_is_retried_with_part_of_the_id_added_at_most_three_times() {
    let h = harness();
    h.nearby.update(on());
    assert_eq!(h.names(), vec!["Sam's Mac"]);
    // The stand-in never says the name was accepted, which is what the package does for a name that is taken.
    pass(Duration::from_secs(3)).await;
    assert_eq!(h.names(), vec!["Sam's Mac", "Sam's Mac AbCd-"]);
    pass(Duration::from_secs(3)).await;
    assert_eq!(h.names(), vec!["Sam's Mac", "Sam's Mac AbCd-", "Sam's Mac AbCd-1"]);
    pass(Duration::from_secs(3)).await;
    assert_eq!(h.names(), vec!["Sam's Mac", "Sam's Mac AbCd-", "Sam's Mac AbCd-1", "Sam's Mac AbCd-12"]);
    // A fourth try is never made.
    pass(Duration::from_secs(30)).await;
    assert_eq!(h.services.lock().unwrap().len(), 4);
    let stopped: Vec<usize> = h.services.lock().unwrap().iter().map(|service| service.stopped.load(Ordering::SeqCst)).collect();
    assert_eq!(stopped, vec![1, 1, 1, 0]);
}

#[tokio::test(start_paused = true)]
async fn a_retried_name_is_still_short_enough_for_mdns() {
    let h = harness();
    h.nearby.update(Announce { name: "n".repeat(100), ..on() });
    pass(Duration::from_secs(3)).await;
    assert_eq!(h.service(1).spec.name, format!("{} AbCd-", "n".repeat(40)));
    assert!(h.service(1).spec.name.len() <= 63);
}

#[tokio::test(start_paused = true)]
async fn an_accepted_name_is_not_retried_and_stopping_first_means_no_retry_follows() {
    let h = harness();
    h.nearby.update(on());
    h.service(0).published.store(true, Ordering::SeqCst);
    pass(Duration::from_secs(3)).await;
    pass(Duration::from_secs(3)).await;
    assert_eq!(h.services.lock().unwrap().len(), 1);
    assert_eq!(h.service(0).stopped.load(Ordering::SeqCst), 0);

    let h = harness();
    h.nearby.update(on());
    h.nearby.stop();
    pass(Duration::from_secs(10)).await;
    assert_eq!(h.services.lock().unwrap().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_changed_value_after_a_clash_starts_again_from_the_plain_name() {
    let h = harness();
    h.nearby.update(on());
    pass(Duration::from_secs(3)).await;
    assert_eq!(h.names().last().unwrap(), "Sam's Mac AbCd-");
    h.nearby.update(Announce { name: "Studio".into(), ..on() });
    assert_eq!(h.names().last().unwrap(), "Studio");
}

#[tokio::test(start_paused = true)]
async fn when_the_responder_cannot_be_made_log_is_told_and_nothing_is_announced() {
    let logs = Arc::new(Mutex::new(Vec::new()));
    let options = NearbyOptions {
        create: Some(Arc::new(|_| Err("no multicast".to_owned()))),
        interfaces: Arc::new(Vec::new),
        log: {
            let logs = logs.clone();
            Arc::new(move |line| logs.lock().unwrap().push(line.to_owned()))
        },
        platform: "linux".into(),
        ..NearbyOptions::default()
    };
    let nearby = Nearby::new(options);
    nearby.update(on());
    assert_eq!(*logs.lock().unwrap(), vec!["nearby: no multicast"]);
    assert_eq!(nearby.announced(), None);
}

#[tokio::test(start_paused = true)]
async fn an_error_the_responder_reports_later_goes_to_log() {
    let h = harness();
    h.nearby.update(on());
    let responder = h.responders.lock().unwrap()[0].clone();
    (responder.on_error)("socket closed");
    assert_eq!(*h.logs.lock().unwrap(), vec!["nearby: socket closed"]);
}

// ---- macOS: the system's own Bonjour announces, through its dns-sd tool ----

struct FakeProcess {
    file: String,
    args: Vec<String>,
    killed: AtomicBool,
    events: ProcessEvents,
}

impl Process for FakeProcess {
    fn kill(&self) {
        self.killed.store(true, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct Tool {
    started: Mutex<Vec<Arc<FakeProcess>>>,
    refuse: AtomicBool,
}

struct ToolLauncher(Arc<Tool>);

/// A handle the test keeps to make a started tool speak, because the launcher gives the events away.
struct Shared(Arc<FakeProcess>);

impl Process for Shared {
    fn kill(&self) {
        self.0.kill();
    }
}

impl Launcher for ToolLauncher {
    fn launch(&self, file: &str, args: &[String], events: ProcessEvents) -> Result<Arc<dyn Process>, String> {
        if self.0.refuse.load(Ordering::SeqCst) {
            return Err("no shell".into());
        }
        let process = Arc::new(FakeProcess { file: file.into(), args: args.to_vec(), killed: AtomicBool::new(false), events });
        self.0.started.lock().unwrap().push(process.clone());
        Ok(Arc::new(Shared(process)))
    }
}

fn system(tool: &Arc<Tool>, changed: Arc<dyn Fn() + Send + Sync>) -> Nearby {
    Nearby::new(NearbyOptions { platform: "macos".into(), launcher: Arc::new(ToolLauncher(tool.clone())), changed, ..NearbyOptions::default() })
}

fn asked() -> Announce {
    Announce { on: true, name: "Sam's Mac.Studio".into(), port: 51234, id: "AbC-123".into(), protocol: 1 }
}

#[tokio::test(start_paused = true)]
async fn on_macos_the_system_announces_the_computer_and_says_when_it_is_announced() {
    let tool = Arc::new(Tool::default());
    let changes = Arc::new(Mutex::new(Vec::<()>::new()));
    let words = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let slot: Arc<Mutex<Option<Arc<Nearby>>>> = Arc::new(Mutex::new(None));
    let ad = Arc::new(system(&tool, {
        let (slot, words, changes) = (slot.clone(), words.clone(), changes.clone());
        Arc::new(move || {
            changes.lock().unwrap().push(());
            if let Some(ad) = slot.lock().unwrap().as_ref() {
                words.lock().unwrap().push(ad.state().word());
            }
        })
    }));
    *slot.lock().unwrap() = Some(ad.clone());
    assert_eq!(ad.state(), NearbyState::Off);
    ad.update(asked());
    let started = |at: usize| tool.started.lock().unwrap()[at].clone();
    assert_eq!(tool.started.lock().unwrap().len(), 1);
    // The system's tool, under a small shell that ends it when Botkins is gone.
    assert_eq!(started(0).file, "/bin/sh");
    assert_eq!(started(0).args[3..], ["/usr/bin/dns-sd", "-R", "Sam's Mac Studio", "_botkins._tcp", "local.", "51234", "v=1", "id=AbC-123"]);
    assert!(started(0).args[1].contains("kill -0 $PPID"), "it watches for Botkins going away");
    assert_eq!(ad.state(), NearbyState::Starting);
    assert_eq!(ad.announced(), None, "not announced until the system says so");
    (started(0).events.output)("Registering Service Sam's Mac Studio._botkins._tcp.local. port 51234\n");
    assert_eq!(ad.state(), NearbyState::Starting);
    (started(0).events.output)(" 5:23:53.000  Got a reply for service Sam's Mac Studio._botkins._tcp.local.: Name now registered and active\n");
    assert_eq!(ad.state(), NearbyState::On);
    assert_eq!(ad.announced(), Some(json!({ "name": "Sam's Mac Studio", "port": 51234, "txt": { "v": "1", "id": "AbC-123" }, "published": true })));
    // Asked again with nothing changed, it leaves the announcement alone.
    ad.update(asked());
    ad.refresh();
    assert_eq!(tool.started.lock().unwrap().len(), 1);
    // A new port is a new announcement, and the old tool is stopped.
    ad.update(Announce { port: 51999, ..asked() });
    assert_eq!(tool.started.lock().unwrap().len(), 2);
    assert!(started(0).killed.load(Ordering::SeqCst));
    assert_eq!(started(1).args[started(1).args.len() - 3], "51999");
    // What the stopped tool says afterwards changes nothing.
    (started(0).events.output)("Name now registered and active\n");
    assert_eq!(ad.state(), NearbyState::Starting);
    // Phone access off: the tool is stopped.
    ad.update(Announce::off());
    assert!(started(1).killed.load(Ordering::SeqCst));
    assert_eq!(ad.state(), NearbyState::Off);
    assert_eq!(*words.lock().unwrap(), vec!["starting", "on", "off", "starting", "off"]);
}

#[tokio::test(start_paused = true)]
async fn on_macos_a_refusal_is_known_for_what_it_is_and_tried_again_now_and_then() {
    let tool = Arc::new(Tool::default());
    let ad = system(&tool, Arc::new(|| {}));
    ad.update(asked());
    let started = |tool: &Arc<Tool>, at: usize| tool.started.lock().unwrap()[at].clone();
    // macOS has not allowed Botkins to use the local network: the system's "policy denied".
    (started(&tool, 0).events.output)("DNSService call failed -65570\n");
    assert_eq!(ad.state(), NearbyState::Blocked);
    assert_eq!(ad.announced(), None);
    // Asked again at once (every change in phone access asks), nothing new is started…
    ad.update(asked());
    assert_eq!(tool.started.lock().unwrap().len(), 1);
    // …but after a while it is tried again, because allowing it in System Settings sends no word.
    tokio::time::advance(Duration::from_secs(21)).await;
    ad.update(asked());
    assert_eq!(tool.started.lock().unwrap().len(), 2);
    (started(&tool, 1).events.output)("Name now registered and active\n");
    assert_eq!(ad.state(), NearbyState::On);

    // Right after the person was sent to System Settings, it is tried without waiting.
    let again = Arc::new(Tool::default());
    let other = system(&again, Arc::new(|| {}));
    other.update(asked());
    (started(&again, 0).events.output)("PolicyDenied\n");
    other.retry();
    assert_eq!(again.started.lock().unwrap().len(), 2);
    // A tool that ends by itself, or can't be started, is not an announcement.
    (started(&again, 1).events.exit)();
    assert_eq!(other.state(), NearbyState::Off);
    let broken = Arc::new(Tool::default());
    broken.refuse.store(true, Ordering::SeqCst);
    let ad = system(&broken, Arc::new(|| {}));
    ad.update(asked());
    assert_eq!(ad.state(), NearbyState::Failed);

    // A responder given on macOS chooses the responder's way there too.
    let made = Arc::new(AtomicUsize::new(0));
    let create: CreateResponder = {
        let made = made.clone();
        Arc::new(move |on_error| {
            made.fetch_add(1, Ordering::SeqCst);
            Ok(Arc::new(FakeResponder { destroyed: AtomicUsize::new(0), events: Arc::default(), services: Arc::default(), on_error }) as Arc<dyn Responder>)
        })
    };
    Nearby::new(NearbyOptions { platform: "macos".into(), create: Some(create), ..NearbyOptions::default() }).update(asked());
    assert_eq!(made.load(Ordering::SeqCst), 1);
}

// ---- the tool and the shell around it, as real processes ----

#[cfg(unix)]
mod processes {
    use super::*;

    /// The shell and its watch as `Nearby` asks for them, around a tool that says its process id and stays.
    struct StandInTool(Arc<Mutex<String>>);

    impl Launcher for StandInTool {
        fn launch(&self, file: &str, args: &[String], events: ProcessEvents) -> Result<Arc<dyn Process>, String> {
            let mut args = args[..3].to_vec();
            args.extend(["/bin/sh", "-c", "echo $$; exec sleep 60"].map(str::to_owned));
            let said = self.0.clone();
            let ProcessEvents { output, error, exit } = events;
            let output = Box::new(move |text: &str| {
                said.lock().unwrap().push_str(text);
                output(text);
            });
            ShellLauncher.launch(file, &args, ProcessEvents { output, error, exit })
        }
    }

    /// Whether a process still runs (one that ended and waits to be collected does not).
    fn runs(pid: u32) -> bool {
        let found = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().expect("ps runs");
        found.status.success() && !found.stdout.starts_with(b"Z")
    }

    #[tokio::test]
    async fn stopping_the_announcement_ends_the_tool_as_well_as_the_shell_around_it() {
        let said = Arc::new(Mutex::new(String::new()));
        let nearby = Nearby::new(NearbyOptions { platform: "macos".into(), launcher: Arc::new(StandInTool(said.clone())), ..NearbyOptions::default() });
        nearby.update(asked());
        let mut pid = None;
        for _ in 0..200 {
            pid = said.lock().unwrap().lines().next().and_then(|line| line.parse::<u32>().ok());
            if pid.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let pid = pid.expect("the tool said which process it is");
        assert!(runs(pid), "the tool runs while it is announced");

        nearby.stop();
        // The shell sees to it between two looks at its parent, which are two seconds apart.
        for _ in 0..200 {
            if !runs(pid) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let _ = std::process::Command::new("kill").arg(pid.to_string()).status();
        panic!("the tool is still running after the announcement was stopped");
    }
}
