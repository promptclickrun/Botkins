//! Files and processes on Windows. What `stat` says is what libuv, under Node, says there: the file's number and its
//! links, a change time, a mode made of the read-only attribute, and no owner.

use std::{
    ffi::c_void,
    fs::{self, File, Metadata, OpenOptions},
    io,
    mem::{size_of, zeroed},
    ops::Deref,
    os::windows::{
        ffi::OsStrExt as _,
        fs::{MetadataExt as _, OpenOptionsExt as _},
        io::{AsRawHandle, FromRawHandle as _, OwnedHandle},
    },
    path::{Path, PathBuf},
};

use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_PARAMETER, FILETIME, HANDLE, LocalFree, STILL_ACTIVE, WAIT_OBJECT_0},
    Security::{
        Authorization::{ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER, TokenUser,
    },
    Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_READONLY, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FileBasicInfo,
        GetDiskFreeSpaceExW, GetFileInformationByHandle, GetFileInformationByHandleEx,
    },
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
            TerminateJobObject,
        },
        Threading::{
            BELOW_NORMAL_PRIORITY_CLASS, CreateEventW, EVENT_MODIFY_STATE, GetCurrentProcess, GetCurrentThread, GetExitCodeProcess, GetThreadTimes, INFINITE,
            OpenEventW, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION, PROCESS_TERMINATE, SetEvent,
            SetPriorityClass, TerminateProcess, WaitForSingleObject,
        },
    },
};

/// What `stat` says of a file.
#[derive(Debug)]
pub struct Meta {
    meta: Metadata,
    volume: u32,
    number: u64,
    links: u32,
    /// When the file or what is said of it last changed, in the system's tenths of a microsecond since 1601.
    changed: i64,
}

impl Deref for Meta {
    type Target = Metadata;

    fn deref(&self) -> &Metadata {
        &self.meta
    }
}

/// The facts of a file by their Unix names, with Node's values.
pub trait MetadataExt {
    fn dev(&self) -> u64;
    fn ino(&self) -> u64;
    fn mode(&self) -> u32;
    fn nlink(&self) -> u64;
    fn uid(&self) -> u32;
    fn gid(&self) -> u32;
    fn size(&self) -> u64;
    fn mtime(&self) -> i64;
    fn mtime_nsec(&self) -> i64;
    fn ctime(&self) -> i64;
    fn ctime_nsec(&self) -> i64;
}

/// Seconds and nanoseconds since 1970 of a file time.
fn since_1970(ticks: i64) -> (i64, i64) {
    let ticks = ticks - 116_444_736_000_000_000;
    (ticks.div_euclid(10_000_000), ticks.rem_euclid(10_000_000) * 100)
}

impl MetadataExt for Meta {
    fn dev(&self) -> u64 {
        u64::from(self.volume)
    }
    fn ino(&self) -> u64 {
        self.number
    }
    fn mode(&self) -> u32 {
        let kind = if self.meta.file_type().is_symlink() {
            0o120_000
        } else if self.meta.is_dir() {
            0o040_000
        } else {
            0o100_000
        };
        let bits = if self.meta.file_attributes() & FILE_ATTRIBUTE_READONLY != 0 { 0o444 } else { 0o666 };
        kind | bits
    }
    fn nlink(&self) -> u64 {
        u64::from(self.links)
    }
    fn uid(&self) -> u32 {
        0
    }
    fn gid(&self) -> u32 {
        0
    }
    fn size(&self) -> u64 {
        if self.meta.is_dir() { 0 } else { self.meta.len() }
    }
    fn mtime(&self) -> i64 {
        since_1970(self.meta.last_write_time() as i64).0
    }
    fn mtime_nsec(&self) -> i64 {
        since_1970(self.meta.last_write_time() as i64).1
    }
    fn ctime(&self) -> i64 {
        since_1970(self.changed).0
    }
    fn ctime_nsec(&self) -> i64 {
        since_1970(self.changed).1
    }
}

fn filled(meta: Metadata, file: Option<&File>) -> Meta {
    let mut out = Meta { changed: meta.last_write_time() as i64, meta, volume: 0, number: 0, links: 1 };
    let Some(file) = file else { return out };
    let handle = file.as_raw_handle() as HANDLE;
    // SAFETY: both structures are plain numbers, for which zero is a value.
    let (mut by_handle, mut basic): (BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO) = unsafe { (zeroed(), zeroed()) };
    // SAFETY: the handle is open for as long as `file` is, and the call writes only the structure it is given.
    if unsafe { GetFileInformationByHandle(handle, &mut by_handle) } != 0 {
        out.volume = by_handle.dwVolumeSerialNumber;
        out.number = (u64::from(by_handle.nFileIndexHigh) << 32) | u64::from(by_handle.nFileIndexLow);
        out.links = by_handle.nNumberOfLinks;
    }
    let size = size_of::<FILE_BASIC_INFO>() as u32;
    // SAFETY: as above; the size is that of the structure.
    if unsafe { GetFileInformationByHandleEx(handle, FileBasicInfo, (&raw mut basic).cast::<c_void>(), size) } != 0 {
        out.changed = basic.ChangeTime;
    }
    out
}

fn at(path: &Path, follow: bool) -> io::Result<Meta> {
    let meta = if follow { fs::metadata(path)? } else { fs::symlink_metadata(path)? };
    // Opened for its facts only, which needs no right to read it; a folder opens with the backup flag.
    let flags = FILE_FLAG_BACKUP_SEMANTICS | if follow { 0 } else { FILE_FLAG_OPEN_REPARSE_POINT };
    let file = OpenOptions::new().access_mode(0).custom_flags(flags).open(path).ok();
    Ok(filled(meta, file.as_ref()))
}

/// Makes this process's environment read as Node reads it on Windows. Node takes a name in any letters, while a list of
/// them in this program is exact: the search path, which Windows writes `Path`, is renamed to the way it is looked up.
/// Node's home folder is the profile's, and much here asks `HOME` first, so one that is not set is set to it.
pub fn node_environment() {
    let path = std::env::vars_os().find(|(name, _)| name.eq_ignore_ascii_case("PATH") && name != "PATH");
    let home = std::env::var_os("USERPROFILE").filter(|_| std::env::var_os("HOME").is_none_or(|home| home.is_empty()));
    // SAFETY: changing the environment is always sound on Windows, whose own calls guard it.
    unsafe {
        if let Some((name, value)) = path {
            std::env::remove_var(&name);
            std::env::set_var("PATH", value);
        }
        if let Some(home) = home {
            std::env::set_var("HOME", home);
        }
    }
}

/// Adds what Node gives every program it starts here when the caller leaves it out: many programs, Node among them, don't
/// start without `SystemRoot`. For a command whose environment was built from nothing; call it after that is set.
pub fn complete_environment(command: &mut std::process::Command) {
    // libuv's own list.
    const REQUIRED: [&str; 11] =
        ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "PATH", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
    let given: Vec<String> = command.get_envs().filter(|(_, value)| value.is_some()).map(|(name, _)| name.to_string_lossy().to_uppercase()).collect();
    for name in REQUIRED {
        if !given.iter().any(|each| each == name)
            && let Some(value) = std::env::var_os(name)
        {
            command.env(name, value);
        }
    }
}

/// The CPU time this thread has had, as `process.threadCpuUsage` tells it. It moves in steps of the system's clock, some
/// 16 ms each.
pub fn thread_cpu_time() -> std::time::Duration {
    // SAFETY: the structures are plain numbers, for which zero is a value.
    let mut times: [FILETIME; 4] = unsafe { zeroed() };
    let [created, ended, kernel, user] = &mut times;
    // SAFETY: the handle of the current thread needs no closing, and the call writes only the four structures.
    if unsafe { GetThreadTimes(GetCurrentThread(), created, ended, kernel, user) } == 0 {
        return std::time::Duration::ZERO;
    }
    let tenths = |time: &FILETIME| u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime);
    std::time::Duration::from_nanos((tenths(kernel) + tenths(user)) * 100)
}

/// The `errno` of a failure, as Node reports it here: Linux's numbers, which the words for them are matched on.
pub fn errno(error: &io::Error) -> Option<i32> {
    error.raw_os_error().and_then(super::windows_errno)
}

/// The rename that ends an atomic write. A virus scanner or the search indexer may hold the target open for a moment, so it
/// is tried again a few times, as `atomic-write.mjs` does.
pub fn rename(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
    let mut waits = [5, 10, 20, 40, 80].into_iter();
    loop {
        match fs::rename(from.as_ref(), to.as_ref()) {
            Err(error) if super::held(&error) => match waits.next() {
                Some(wait) => std::thread::sleep(std::time::Duration::from_millis(wait)),
                None => return Err(error),
            },
            done => return done,
        }
    }
}

/// Waits until what a file holds is on the disk. Windows does this only through a handle that may write (`File::open`
/// is refused with "Access is denied"), and no handle may write to a read-only file, so that mark is off for as long.
pub fn sync_file(path: impl AsRef<Path>) -> io::Result<()> {
    let path = path.as_ref();
    let synced = || OpenOptions::new().write(true).open(path)?.sync_all();
    match synced() {
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            let kept = fs::metadata(path)?.permissions();
            if !kept.readonly() {
                return Err(error);
            }
            let mut open = kept.clone();
            // There are no modes here: the mark is all that stands in the way.
            #[allow(clippy::permissions_set_readonly_false)]
            open.set_readonly(false);
            fs::set_permissions(path, open)?;
            let done = synced();
            fs::set_permissions(path, kept)?;
            done
        }
        done => done,
    }
}

/// As `sync_file`, for the names in a folder. A folder opens only with the backup flag, and not every file system lets it
/// be written out. NTFS keeps a journal of its names, so a rename is whole either way.
pub fn sync_folder(path: impl AsRef<Path>) -> io::Result<()> {
    let path = path.as_ref();
    fs::metadata(path)?;
    if let Ok(folder) = OpenOptions::new().write(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path) {
        let _ = folder.sync_all();
    }
    Ok(())
}

/// The bytes free for this person and the bytes in all on the disk that a folder is on, as Node's `statfs` tells them.
pub fn disk_space(folder: impl AsRef<Path>) -> io::Result<(u64, u64)> {
    let name: Vec<u16> = folder.as_ref().as_os_str().encode_wide().chain(Some(0)).collect();
    let (mut free, mut total) = (0, 0);
    // SAFETY: a name that ends in a zero, and two numbers that the call fills.
    if unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &mut free, &mut total, std::ptr::null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((free, total))
}

/// Node's `stat`.
pub fn stat(path: impl AsRef<Path>) -> io::Result<Meta> {
    at(path.as_ref(), true)
}

/// Node's `lstat`.
pub fn lstat(path: impl AsRef<Path>) -> io::Result<Meta> {
    at(path.as_ref(), false)
}

/// Node's `fstat`.
pub fn fstat(file: &File) -> io::Result<Meta> {
    Ok(filled(file.metadata()?, Some(file)))
}

/// Node's `realpath`.
pub fn realpath(path: impl AsRef<Path>) -> io::Result<PathBuf> {
    let path = path.as_ref();
    fs::canonicalize(path).map(|real| on_its_drive(path, super::without_verbatim(real)))
}

/// Windows answers with what a mapped or `subst` drive stands for: a share, or another folder. Node follows links only
/// and keeps the drive, so it is put back. A share is refused where a path a bot names is checked, and its files were lost.
fn on_its_drive(given: &Path, real: PathBuf) -> PathBuf {
    let letter = |path: &Path| match path.components().next() {
        Some(std::path::Component::Prefix(prefix)) => match prefix.kind() {
            std::path::Prefix::Disk(letter) | std::path::Prefix::VerbatimDisk(letter) => Some(letter.to_ascii_uppercase()),
            _ => None,
        },
        _ => None,
    };
    let Some(drive) = std::path::absolute(given).ok().and_then(|whole| letter(&whole)) else { return real };
    if letter(&real) == Some(drive) {
        return real;
    }
    let top = PathBuf::from(format!(r"{}:\", drive as char));
    let Ok(stands_for) = fs::canonicalize(&top).map(super::without_verbatim) else { return real };
    // A link that leads off the drive leads off it for Node too.
    match real.strip_prefix(&stands_for) {
        Ok(rest) => top.join(rest),
        Err(_) => real,
    }
}

/// A new file's mode is nothing here: who may read it comes from the folder it is in.
pub trait OpenOptionsExt {
    fn mode(&mut self, mode: u32) -> &mut Self;
}

impl OpenOptionsExt for OpenOptions {
    fn mode(&mut self, _mode: u32) -> &mut Self {
        self
    }
}

/// As [`OpenOptionsExt`], for a new folder.
pub trait DirBuilderExt {
    fn mode(&mut self, mode: u32) -> &mut Self;
}

impl DirBuilderExt for fs::DirBuilder {
    fn mode(&mut self, _mode: u32) -> &mut Self {
        self
    }
}

/// Files have no owner a program compares with: Node has no `getuid` here.
pub fn uid() -> Option<u32> {
    None
}

/// The account's own home folder.
pub fn account_home() -> Option<std::path::PathBuf> {
    std::env::var_os("USERPROFILE").map(std::path::PathBuf::from).filter(|home| home.is_absolute())
}

/// The heap gives large pieces back by itself here.
pub const FRUGAL: &[(&str, &str)] = &[];
pub fn frugal() {}
/// There is no such limit here.
pub fn more_files() {}
pub fn most_files() -> Option<u64> {
    None
}
pub fn give_back_memory() {}

/// Node's `chmod`: all it can do here is make a file read-only, or not.
pub fn chmod(path: impl AsRef<Path>, mode: u32) -> io::Result<()> {
    let mut permissions = fs::metadata(path.as_ref())?.permissions();
    permissions.set_readonly(mode & 0o200 == 0);
    fs::set_permissions(path, permissions)
}

/// Node's `access(W_OK)`: a folder always, a file unless it is read-only.
pub fn writable(path: impl AsRef<Path>) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_dir() || !meta.permissions().readonly())
}

/// Node's `access(X_OK)`, which here asks only whether it is there.
pub fn executable(path: impl AsRef<Path>) -> bool {
    fs::metadata(path).is_ok()
}

/// A job object: the processes in it and everything they start end together, when it is ended, when it is dropped, or
/// when the process that holds it ends in any way. Only a process that asks for it at its start leaves it.
#[derive(Debug)]
pub struct Job(OwnedHandle);

impl Job {
    pub fn new() -> io::Result<Self> {
        // SAFETY: no name and no attributes; the call returns a new handle or nothing.
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the handle is new and owned by nothing else.
        let job = Self(unsafe { OwnedHandle::from_raw_handle(handle.cast()) });
        job.limit(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION)?;
        Ok(job)
    }

    fn limit(&self, flags: u32) -> io::Result<()> {
        // SAFETY: a structure of numbers, for which zero means no limit.
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        limits.BasicLimitInformation.LimitFlags = flags;
        let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
        // SAFETY: the structure and its size are those the information class takes.
        let set = unsafe { SetInformationJobObject(self.handle(), JobObjectExtendedLimitInformation, (&raw const limits).cast(), size) };
        if set == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }

    /// Lets the processes in the job run on when the job is dropped or its holder ends. [`Job::end`] still ends them.
    pub fn release(&self) -> io::Result<()> {
        self.limit(JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION)
    }

    fn handle(&self) -> HANDLE {
        self.0.as_raw_handle().cast()
    }

    fn take(&self, process: HANDLE) -> io::Result<()> {
        // SAFETY: both handles are open; the call changes only which job the process is in.
        if unsafe { AssignProcessToJobObject(self.handle(), process) } == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }

    /// Puts a process that this one started into the job. What it starts from now on is in it too.
    pub fn add(&self, process: std::os::windows::io::RawHandle) -> io::Result<()> {
        self.take(process.cast())
    }

    /// Puts this process into the job, with everything it starts from now on.
    pub fn add_own(&self) -> io::Result<()> {
        // SAFETY: the call returns a name for the calling process that needs no closing.
        self.take(unsafe { GetCurrentProcess() })
    }

    /// Ends every process in the job.
    pub fn end(&self) {
        // SAFETY: the handle is this job's.
        unsafe { TerminateJobObject(self.handle(), 1) };
    }
}

/// An event of the system with a name, which one process waits for and others set: what a signal is elsewhere. It
/// resets itself when a wait has had it.
#[derive(Debug)]
pub struct Event(OwnedHandle);

impl Event {
    /// Makes it, for the one that waits.
    pub fn new(name: &str) -> io::Result<Self> {
        let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        // SAFETY: no attributes and a name that ends with a zero; the call returns a new handle or nothing.
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the handle is new and owned by nothing else.
        Ok(Self(unsafe { OwnedHandle::from_raw_handle(handle.cast()) }))
    }

    /// Sets the one somebody else made. False when nobody has it.
    pub fn set(name: &str) -> bool {
        let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        // SAFETY: a name that ends with a zero; the call returns a new handle or nothing.
        let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
        if handle.is_null() {
            return false;
        }
        // SAFETY: the handle is new and owned by nothing else.
        let event = unsafe { OwnedHandle::from_raw_handle(handle.cast()) };
        // SAFETY: the handle is open with the right the call needs.
        unsafe { SetEvent(event.as_raw_handle().cast()) != 0 }
    }

    /// Waits until it is set. Costs nothing meanwhile.
    pub fn wait(&self) -> io::Result<()> {
        // SAFETY: the handle is this event's.
        match unsafe { WaitForSingleObject(self.0.as_raw_handle().cast(), INFINITE) } {
            WAIT_OBJECT_0 => Ok(()),
            _ => Err(io::Error::last_os_error()),
        }
    }
}

/// Runs a process of ours below normal priority, as every command of an agent is (Node's `PRIORITY_BELOW_NORMAL`).
pub fn lower_priority(pid: u32) {
    // SAFETY: the process is opened only to set its priority, and closed by the owner of the handle.
    let handle = unsafe { OpenProcess(PROCESS_SET_INFORMATION, 0, pid) };
    if handle.is_null() {
        return;
    }
    // SAFETY: the handle is new and owned by nothing else.
    let handle = unsafe { OwnedHandle::from_raw_handle(handle.cast()) };
    // SAFETY: the handle is open with the right the call needs.
    unsafe { SetPriorityClass(handle.as_raw_handle().cast(), BELOW_NORMAL_PRIORITY_CLASS) };
}

/// Ends one process at once, as Node's `child.kill()` does here whatever signal it names (libuv's `uv_kill`). Only a
/// process that the caller started and has not yet waited for: its number is then still its own. Says whether it was
/// ended here.
pub fn terminate(pid: u32) -> bool {
    // SAFETY: the process is opened only to end it, and closed by the owner of the handle.
    let handle = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
    if handle.is_null() {
        return false;
    }
    // SAFETY: the handle is new and owned by nothing else.
    let handle = unsafe { OwnedHandle::from_raw_handle(handle.cast()) };
    // SAFETY: the handle is open with the right the call needs.
    unsafe { TerminateProcess(handle.as_raw_handle().cast(), 1) != 0 }
}

/// Whether a process is there, as Node's `process.kill(pid, 0)` says: one that can't be asked about still counts.
pub fn alive(pid: u32) -> bool {
    // SAFETY: the process is opened only to ask whether it ended, and closed by the owner of the handle.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return io::Error::last_os_error().raw_os_error() != Some(ERROR_INVALID_PARAMETER as i32);
    }
    // SAFETY: the handle is new and owned by nothing else.
    let handle = unsafe { OwnedHandle::from_raw_handle(handle.cast()) };
    let mut code = 0;
    // SAFETY: the handle is open with the right the call needs, and `code` is written before it returns.
    let asked = unsafe { GetExitCodeProcess(handle.as_raw_handle().cast(), &raw mut code) };
    asked == 0 || code == STILL_ACTIVE as u32
}

/// The program and arguments that print the search path Windows keeps for the computer and for the person, without
/// starting a profile: a service's inherited `Path` can be older than what was installed since.
pub fn saved_path_command() -> (PathBuf, [&'static str; 4]) {
    let root = std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    let shell = root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    let command = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); [Console]::Write([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))";
    (shell, ["-NoProfile", "-NonInteractive", "-Command", command])
}

/// Security attributes that let the person this process runs as open an object, and nobody else: for a named pipe.
pub struct Private(SECURITY_ATTRIBUTES);

impl Private {
    pub fn new() -> io::Result<Self> {
        let sid = own_sid()?;
        // Theirs, with everything for them; `P` takes nothing over from what is around it.
        let sddl: Vec<u16> = format!("O:{sid}D:P(A;;GA;;;{sid})").encode_utf16().chain([0]).collect();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: the text ends with a zero; the call writes a new descriptor, which `Drop` frees.
        if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, std::ptr::null_mut()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(SECURITY_ATTRIBUTES { nLength: size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: descriptor, bInheritHandle: 0 }))
    }

    /// The `SECURITY_ATTRIBUTES` for a call that makes an object. Good while this is.
    pub fn attributes(&mut self) -> *mut c_void {
        (&raw mut self.0).cast()
    }
}

impl Drop for Private {
    fn drop(&mut self) {
        // SAFETY: the descriptor was made by the system for this value alone.
        unsafe { LocalFree(self.0.lpSecurityDescriptor) };
    }
}

/// The security identifier of the person, as text.
fn own_sid() -> io::Result<String> {
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: the call writes a new handle to this process's own token.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the handle is new and owned by nothing else.
    let token = unsafe { OwnedHandle::from_raw_handle(token.cast()) };
    let mut size = 0;
    // SAFETY: with no room given, the call only says how much it needs.
    unsafe { GetTokenInformation(token.as_raw_handle().cast(), TokenUser, std::ptr::null_mut(), 0, &mut size) };
    // Words of eight bytes, so that the structure at the front is aligned.
    let mut room = vec![0u64; (size as usize).div_ceil(8).max(1)];
    // SAFETY: the room is at least as large as the size that is given.
    if unsafe { GetTokenInformation(token.as_raw_handle().cast(), TokenUser, room.as_mut_ptr().cast(), size, &mut size) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the call filled the room with a `TOKEN_USER`, whose identifier points into the same room.
    let user = unsafe { &*room.as_ptr().cast::<TOKEN_USER>() };
    let mut text: *mut u16 = std::ptr::null_mut();
    // SAFETY: the identifier is valid while the room is; the call writes a new text.
    if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the text ends with a zero.
    let length = (0..).take_while(|&at| unsafe { *text.add(at) } != 0).count();
    // SAFETY: as long as was just counted.
    let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
    // SAFETY: the system made the text for the caller to free.
    unsafe { LocalFree(text.cast()) };
    Ok(sid)
}
