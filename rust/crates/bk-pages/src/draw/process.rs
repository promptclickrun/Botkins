//! WebKit's process and its pipe: it reads commands on descriptor 3 and answers on 4. It gets a home
//! of its own and none of the host's environment.

use std::path::Path;

use bk_base::{Error, Result};

#[cfg(unix)]
pub(super) use unix::spawn;
#[cfg(windows)]
pub(super) use windows::spawn;

fn system(error: impl std::fmt::Display) -> Error {
    Error::system(error.to_string())
}

#[cfg(unix)]
mod unix {
    use std::process::Stdio;

    use command_fds::{CommandFdExt as _, FdMapping};
    use rustix::io::{FdFlags, fcntl_setfd};
    use rustix::process::{Pid, Signal, kill_process_group};
    use tokio::net::unix::pipe::{Receiver, Sender};

    use super::*;

    /// WebKit and its helpers, which end together.
    pub(in super::super) struct Child(tokio::process::Child);

    impl Child {
        fn kill(&self) {
            if let Some(pid) = self.0.id().and_then(|id| i32::try_from(id).ok()).and_then(Pid::from_raw) {
                let _ = kill_process_group(pid, Signal::KILL);
            }
        }

        pub(in super::super) async fn end(&mut self) {
            // A moment to leave by itself.
            let _ = tokio::time::timeout(std::time::Duration::from_secs(3), self.0.wait()).await;
            self.kill();
            let _ = self.0.wait().await;
        }
    }

    impl Drop for Child {
        fn drop(&mut self) {
            self.kill();
        }
    }

    pub(in super::super) async fn spawn(program: &Path, args: &[&str], home: &Path) -> Result<(Child, Receiver, Sender)> {
        let made = || -> Result<_> {
            let (read, write) = rustix::pipe::pipe().map_err(system)?;
            // Neither end may reach another process started meanwhile; the mapping gives WebKit its own.
            for end in [&read, &write] {
                fcntl_setfd(end, FdFlags::CLOEXEC).map_err(system)?;
            }
            Ok((read, write))
        };
        let (commands_in, commands_out) = made()?;
        let (answers_in, answers_out) = made()?;
        let mut command = tokio::process::Command::new(program);
        command
            .args(args)
            .env_clear()
            .env("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
            .env("LANG", "en_US.UTF-8")
            .env("HOME", home)
            .env("TMPDIR", home)
            .env("XDG_CACHE_HOME", home.join("cache"))
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env("XDG_DATA_HOME", home.join("share"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .process_group(0);
        // A graphics driver fetched for a computer that has none (`engine`).
        if let Some(sys) = program.parent().map(|build| build.join("minibrowser-wpe/sys")).filter(|sys| sys.join("egl.json").is_file()) {
            command
                .env("__EGL_VENDOR_LIBRARY_FILENAMES", sys.join("egl.json"))
                .env("LIBGL_DRIVERS_PATH", sys.join("lib/dri"))
                .env("GBM_BACKENDS_PATH", sys.join("lib/gbm"));
        }
        command.fd_mappings(vec![FdMapping { parent_fd: commands_in, child_fd: 3 }, FdMapping { parent_fd: answers_out, child_fd: 4 }]).map_err(system)?;
        let child = command.spawn().map_err(system)?;
        drop(command);
        let writer = Sender::from_file(std::fs::File::from(commands_out)).map_err(system)?;
        let reader = Receiver::from_file(std::fs::File::from(answers_in)).map_err(system)?;
        Ok((Child(child), reader, writer))
    }
}

/// Windows has no descriptors to inherit: the C runtime of the child reads them from a block that is
/// handed over at its start (`lpReserved2`, as Node does), which the standard library can't fill.
#[cfg(windows)]
mod windows {
    use std::fs::{File, OpenOptions};
    use std::os::windows::ffi::OsStrExt as _;
    use std::os::windows::io::AsRawHandle as _;

    use bk_base::os::{Job, Private};
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation};
    use windows_sys::Win32::System::Threading::{
        CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW, TerminateProcess, WaitForSingleObject,
    };

    use super::*;

    pub(in super::super) struct Child {
        process: usize,
        job: Job,
    }

    impl Child {
        pub(in super::super) async fn end(&mut self) {
            let process = self.process;
            // SAFETY: the handle is open until this value is dropped.
            let _ = tokio::task::spawn_blocking(move || unsafe { WaitForSingleObject(process as HANDLE, 3000) }).await;
            self.job.end();
        }
    }

    impl Drop for Child {
        fn drop(&mut self) {
            self.job.end();
            // SAFETY: the handle is this value's alone.
            unsafe { CloseHandle(self.process as HANDLE) };
        }
    }

    /// One direction of the pipe: our end, and the child's, which it inherits.
    fn pipe(child_reads: bool) -> std::io::Result<(NamedPipeServer, File)> {
        let id: String = bk_base::random_bytes::<16>().iter().map(|byte| format!("{byte:02x}")).collect();
        let name = format!(r"\\.\pipe\botkins-webkit-{id}");
        let mut private = Private::new()?;
        let mut options = ServerOptions::new();
        options.first_pipe_instance(true).reject_remote_clients(true).max_instances(1).access_inbound(!child_reads).access_outbound(child_reads);
        // SAFETY: the attributes are good while `private` is, which is past the call.
        let ours = unsafe { options.create_with_security_attributes_raw(&name, private.attributes())? };
        let theirs = OpenOptions::new().read(child_reads).write(!child_reads).open(&name)?;
        // SAFETY: an open handle of ours and two constants.
        if unsafe { SetHandleInformation(theirs.as_raw_handle() as HANDLE, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok((ours, theirs))
    }

    /// The C runtime's block: a count, one flag per descriptor, then one handle per descriptor.
    fn descriptors(commands: usize, answers: usize) -> Vec<u8> {
        const OPEN_PIPE: u8 = 0x01 | 0x08;
        let handles = [usize::MAX, usize::MAX, usize::MAX, commands, answers];
        let mut block = (handles.len() as u32).to_le_bytes().to_vec();
        block.extend([0, 0, 0, OPEN_PIPE, OPEN_PIPE]);
        block.extend(handles.iter().flat_map(|handle| handle.to_le_bytes()));
        block
    }

    fn wide(text: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
        text.as_ref().encode_wide().chain(std::iter::once(0)).collect()
    }

    pub(in super::super) async fn spawn(program: &Path, args: &[&str], home: &Path) -> Result<(Child, NamedPipeServer, NamedPipeServer)> {
        let (writer, commands) = pipe(true).map_err(system)?;
        let (reader, answers) = pipe(false).map_err(system)?;
        writer.connect().await.map_err(system)?;
        reader.connect().await.map_err(system)?;
        // The variables Windows itself needs, with the profile folders moved into the home of its own.
        let mut wanted = std::process::Command::new(program);
        wanted.env_clear();
        for name in ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] {
            wanted.env(name, home);
        }
        wanted.env("PATH", std::env::var_os("PATH").unwrap_or_default());
        bk_base::os::complete_environment(&mut wanted);
        let mut variables: Vec<(String, String)> =
            wanted.get_envs().filter_map(|(name, value)| Some((name.to_string_lossy().into_owned(), value?.to_string_lossy().into_owned()))).collect();
        variables.sort_by_key(|(name, _)| name.to_uppercase());
        let mut environment: Vec<u16> = variables.iter().flat_map(|(name, value)| wide(format!("{name}={value}"))).collect();
        environment.push(0);
        let mut line = wide(format!("\"{}\" {}", program.display(), args.join(" ")));
        let mut block = descriptors(commands.as_raw_handle() as usize, answers.as_raw_handle() as usize);
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        startup.cbReserved2 = block.len() as u16;
        startup.lpReserved2 = block.as_mut_ptr();
        let mut started: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let job = Job::new().map_err(system)?;
        // SAFETY: every pointer is to a buffer that lives past the call; the handles named in the
        // block are open and inheritable.
        let ok = unsafe {
            CreateProcessW(
                wide(program).as_ptr(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
                CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
                environment.as_ptr().cast(),
                std::ptr::null(),
                &startup,
                &mut started,
            )
        };
        if ok == 0 {
            return Err(system(std::io::Error::last_os_error()));
        }
        drop((commands, answers));
        // SAFETY: the thread handle is not used, and closed once.
        unsafe { CloseHandle(started.hThread) };
        let child = Child { process: started.hProcess as usize, job };
        if let Err(error) = child.job.add(started.hProcess as _) {
            // SAFETY: the process was just started by us.
            unsafe { TerminateProcess(started.hProcess, 1) };
            return Err(system(error));
        }
        Ok((child, reader, writer))
    }
}
