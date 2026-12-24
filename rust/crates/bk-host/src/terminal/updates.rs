//! Updates of the headless host: `bk_service`'s way of asking for an install, under the state
//! that a phone is shown (`bk_care::updates`), as `terminal/updates.mjs` joins them.

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock, Weak},
};

use bk_base::{Value, json};
use bk_care::{
    preview::preview_backup_path,
    release::{Release, latest_release},
    updates::{AppUpdates, AutoChoice, InstallError, Kind, Restart, UpdateOptions, Updater, Words},
    web::Net,
};
use bk_control::logs::Log;
use bk_core::BoxFuture;
use bk_service::updates::{CHECK_WORDS, GiveUp, INSTALL_WORDS, NO_SERVICE, Setup, TerminalUpdates, UpdateHost};

use super::serve::Service;

/// What the update service reaches in the host around it.
struct Around {
    version: String,
    root: PathBuf,
    log: Arc<Log>,
    service: Weak<Service>,
    state: Arc<OnceLock<Weak<AppUpdates>>>,
}

impl Around {
    fn updates(&self) -> Option<Arc<AppUpdates>> {
        self.state.get()?.upgrade()
    }
}

impl UpdateHost for Around {
    fn version(&self) -> String {
        self.version.clone()
    }
    fn run_dir(&self) -> PathBuf {
        self.root.join("run")
    }
    fn root(&self) -> PathBuf {
        self.root.clone()
    }
    fn log_info(&self, line: &str) {
        self.log.info(line);
    }
    fn log_error(&self, line: &str) {
        self.log.error(line);
    }
    fn latest(&self) -> Option<String> {
        self.updates()?.state().get("latest").and_then(Value::as_str).map(str::to_owned)
    }
    fn give_up(&self, how: GiveUp) {
        let Some(updates) = self.updates() else { return };
        match how {
            GiveUp::Said(message) => updates.failed_install(&InstallError::said(message)),
            GiveUp::Quiet => updates.offer_again(),
        }
    }
    fn changed(&self) {
        if let Some(service) = self.service.upgrade() {
            service.changed();
        }
    }
}

/// A choice that is a setting of the config: `updates.auto` (installing by itself) and
/// `updates.preview` (preview builds).
struct Chosen {
    service: Weak<Service>,
    key: &'static str,
}

impl AutoChoice for Chosen {
    fn get(&self) -> bool {
        self.service.upgrade().is_some_and(|service| bk_control::config::read(&service.config(), self.key) == Some(&json!(true)))
    }

    fn set(&self, on: bool) {
        if let Some(service) = self.service.upgrade() {
            service.choose(self.key, on);
        }
    }
}

pub(super) struct HeadlessUpdates {
    service: Arc<TerminalUpdates>,
    auto: Arc<dyn AutoChoice>,
    preview: Arc<dyn AutoChoice>,
    /// The workspace's own folder, which holds the copy made before the first preview.
    data: PathBuf,
    log: Arc<Log>,
    state: Arc<OnceLock<Weak<AppUpdates>>>,
}

impl HeadlessUpdates {
    pub(super) fn new(service: &Arc<Service>, version: &str, root: PathBuf, data: PathBuf) -> Arc<Self> {
        let state: Arc<OnceLock<Weak<AppUpdates>>> = Arc::default();
        let log = service.log();
        let around = Around { version: version.to_owned(), root, log: log.clone(), service: Arc::downgrade(service), state: state.clone() };
        let program = beside("botkins");
        let env: std::collections::BTreeMap<String, String> = std::env::vars().collect();
        let manager = Arc::new(manager(&program, env.clone()));
        let setup = Setup::new(
            vec![program.to_string_lossy().into_owned()],
            bk_service::install::install_layout(&program),
            bk_core::platform(),
            if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" },
            env,
            Arc::new(around),
            Arc::new(move || manager.installed()),
        );
        let choice = |key| Arc::new(Chosen { service: Arc::downgrade(service), key }) as Arc<dyn AutoChoice>;
        Arc::new(Self { service: Arc::new(TerminalUpdates::new(setup)), auto: choice("updates.auto"), preview: choice("updates.preview"), data, log, state })
    }

    /// The state that was made over this: what a failed install is told to.
    pub(super) fn bind(&self, updates: &Arc<AppUpdates>) {
        let _ = self.state.set(Arc::downgrade(updates));
    }

    /// Ends the watches for an install's end.
    pub(super) fn stop(&self) {
        self.service.stop();
    }
}

/// A program in the folder of this one.
pub(super) fn beside(name: &str) -> PathBuf {
    let own = std::env::current_exe().unwrap_or_default();
    own.parent().map_or_else(|| PathBuf::from(name), |folder| folder.join(name))
}

/// The service manager, asked only whether a service is installed.
fn manager(program: &std::path::Path, env: std::collections::BTreeMap<String, String>) -> bk_service::manager::ServiceManager {
    let said = |name: &str| env.get(name).cloned().unwrap_or_default();
    bk_service::manager::ServiceManager::new(bk_service::manager::Setup {
        command: vec![program.to_string_lossy().into_owned()],
        platform: bk_core::platform().to_owned(),
        // SAFETY: `getuid` has no arguments and cannot fail.
        uid: unsafe { libc::getuid() },
        home: bk_rt::env::home_dir().unwrap_or_default(),
        user: said("USER"),
        env: env.clone(),
        run: Arc::new(bk_service::tools::System),
        root: PathBuf::new(),
        say: Arc::new(|_| {}),
        own: Arc::new(|_, _, _| Ok(())),
        pause: Arc::new(|wait| Box::pin(tokio::time::sleep(wait))),
        prepare_desktop: None,
        host: Arc::new(bk_service::rights::Host::real()),
        places: bk_service::manager::Places { system_root: bk_control::paths::system_root, user_root: bk_control::paths::user_root },
    })
}

impl Updater for HeadlessUpdates {
    fn latest(&self) -> BoxFuture<Result<Release, String>> {
        Box::pin(async { latest_release(&Net::new(), None, false).await.map_err(|cause| cause.message()) })
    }

    fn restart(&self, restart: Restart) -> BoxFuture<Result<(), InstallError>> {
        let asked = self.service.restart(restart.unasked, restart.back).map_err(InstallError::new);
        Box::pin(async move { asked })
    }

    fn linux_unit_available(&self, _kind: Option<Kind>) -> BoxFuture<bool> {
        let (available, words) = self.service.unit_available();
        if let Some(updates) = self.state.get().and_then(Weak::upgrade) {
            updates.set_unit_missing(&words);
        }
        Box::pin(async move { available })
    }

    fn notify(&self, version: &str) {
        self.service.notify(version);
    }

    fn linux_asset(&self, version: &str, _arch: &str) -> String {
        self.service.asset(version).unwrap_or_default()
    }

    fn last(&self) -> Option<Value> {
        self.service.last()
    }

    fn log(&self, line: &str) {
        self.log.info(line);
    }

    fn configure(&self, options: &mut UpdateOptions) {
        options.mac = false;
        // "linux" here means a copy installed from a tarball, which is what this host is on every system.
        options.linux = self.service.linux();
        options.unit_missing = NO_SERVICE.to_owned();
        options.cannot_install = Some(self.service.cannot_install());
        options.auto = self.service.auto_choice().then(|| self.auto.clone());
        options.preview = self.service.auto_choice().then(|| self.preview.clone());
        // The install job saves the copy: it may be another user's, and it is there when this host is stopped.
        options.backup = None;
        options.installer_stays = true;
        let data = self.data.clone();
        options.backup_path = Some(Arc::new(move || preview_backup_path(&data)));
        options.words = Words { check: CHECK_WORDS.to_owned(), install: INSTALL_WORDS.to_owned() };
    }

    /// A trial of a headless host still answers what it could install.
    fn in_trial(&self) -> bool {
        true
    }
}
