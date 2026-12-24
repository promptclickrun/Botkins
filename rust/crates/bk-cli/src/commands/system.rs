//! What the commands about the service of this computer share: how this program is started, the computer's service
//! manager (`bk-service`), and waiting for what it does.

use std::{
    collections::BTreeMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use bk_service::{
    manager::{Places, Prepare, ServiceManager, Setup},
    rights::Host,
    tools,
};

use crate::{
    context::Context,
    output::{CliError, Exit, Result},
    paths,
};

/// Waits for one thing on a small runtime of its own.
pub(crate) fn wait<T>(work: impl Future<Output = T>) -> Result<T> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    Ok(runtime.block_on(work))
}

/// The program that runs, with no link in the way.
pub(crate) fn this_program() -> Result<PathBuf> {
    Ok(std::env::current_exe()?.canonicalize()?)
}

/// How this copy of `botkins` is started, for a service file. A copy installed from a release sits in
/// `<install folder>/<version>/` with `<install folder>/current` pointing at it: the service is started through
/// `current`, so an update needs no new service file.
pub(crate) fn own_command(program: &Path) -> Vec<String> {
    let through_current = || {
        let version = program.parent()?.parent()?;
        let current = version.parent()?.join("current");
        let linked = std::fs::symlink_metadata(&current).ok()?.file_type().is_symlink() && std::fs::canonicalize(&current).ok()? == version;
        (linked && version.join("bin").join("botkins").exists()).then(|| current.join("bin").join("botkins"))
    };
    vec![through_current().unwrap_or_else(|| program.to_path_buf()).to_string_lossy().into_owned()]
}

pub(crate) fn uid() -> u32 {
    // SAFETY: `getuid` has no arguments and cannot fail.
    unsafe { libc::getuid() }
}

/// `os.userInfo().username`.
pub(crate) fn user_name() -> String {
    let mut buffer = vec![0u8; 4096];
    let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: the buffer outlives the call, and its length is passed along; `found` points into `entry` or is null.
    let status = unsafe { libc::getpwuid_r(libc::getuid(), entry.as_mut_ptr(), buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
    if status != 0 || found.is_null() {
        return String::new();
    }
    // SAFETY: `getpwuid_r` filled `entry` and `pw_name` points into `buffer`, a C string.
    unsafe { std::ffi::CStr::from_ptr((*found).pw_name) }.to_string_lossy().into_owned()
}

fn system_root(platform: &str) -> PathBuf {
    paths::system_root(platform == "darwin")
}

fn user_root(platform: &str, data_home: Option<&str>, home: &Path) -> PathBuf {
    let mut env = crate::context::Env::default();
    if let Some(data) = data_home {
        env.set("XDG_DATA_HOME", data);
    }
    paths::resolve(&paths::user_root(platform == "darwin", &env, home), Path::new("/"))
}

/// What the service manager says it is doing, kept until it is done and then shown.
#[derive(Clone, Default)]
pub(crate) struct Said(Arc<Mutex<Vec<String>>>);

impl Said {
    pub(crate) fn add(&self, line: &str) {
        if let Ok(mut lines) = self.0.lock() {
            lines.push(line.to_owned());
        }
    }

    /// Shows the lines, as notes.
    pub(crate) fn show(&self, context: &mut Context) {
        let lines = self.0.lock().map(|mut lines| std::mem::take(&mut *lines)).unwrap_or_default();
        for line in lines {
            context.note(&line);
        }
    }
}

/// The service manager of this computer. `command` starts this copy of `botkins`; a look at what is installed needs none.
pub(crate) fn manager(context: &Context, command: Vec<String>, said: &Said, prepare_desktop: Option<Prepare>) -> ServiceManager {
    let said = said.clone();
    ServiceManager::new(Setup {
        command,
        platform: if cfg!(target_os = "macos") { "darwin" } else { "linux" }.to_owned(),
        uid: uid(),
        home: paths::home_dir(&context.env),
        user: user_name(),
        env: context.env.0.iter().map(|(key, value)| (key.clone(), value.clone())).collect::<BTreeMap<_, _>>(),
        run: Arc::new(tools::System),
        root: PathBuf::new(),
        say: Arc::new(move |line| said.add(line)),
        own: Arc::new(|path, uid, gid| std::os::unix::fs::chown(path, Some(uid), Some(gid))),
        pause: Arc::new(|time| Box::pin(tokio::time::sleep(time))),
        prepare_desktop,
        host: Arc::new(Host::real()),
        places: Places { system_root, user_root },
    })
}

/// What the service manager refused, with the exit code it ends the command with.
pub(crate) fn refused(error: bk_base::Error) -> CliError {
    let exit = if error.code() == Some(bk_service::manager::NEEDS_ROOT) { Exit::DENIED } else { Exit::FAILED };
    CliError::exit(error.message(), exit, error.code())
}
