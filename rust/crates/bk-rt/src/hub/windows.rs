//! The hub's address on Windows: a named pipe that only the person can open, and only from this computer.

use std::{
    io,
    path::{Path, PathBuf},
    time::Duration,
};

use bk_base::os::Private;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
};

use crate::Paths;

/// `ERROR_PIPE_BUSY`: every instance has a client, and the next one is about to be made.
const BUSY: i32 = 231;

/// Where the workspace listens: the instance of the pipe that the next client finds.
pub struct Listener {
    name: PathBuf,
    next: NamedPipeServer,
}

/// The address of the hub of the host in `paths` that was started with `boot`.
pub fn address(paths: &Paths, boot: &str) -> PathBuf {
    let root = std::path::absolute(&paths.root).unwrap_or_else(|_| paths.root.clone());
    PathBuf::from(super::pipe_name(&root, boot))
}

fn instance(name: &Path, first: bool) -> io::Result<NamedPipeServer> {
    let mut private = Private::new()?;
    // SAFETY: the attributes are those of `private`, which outlives the call.
    unsafe { ServerOptions::new().first_pipe_instance(first).reject_remote_clients(true).create_with_security_attributes_raw(name, private.attributes()) }
}

/// Starts listening at `path`. It is this host's alone: a pipe that is already there is refused.
pub fn listen(path: &Path) -> io::Result<Listener> {
    let mut tries = 0;
    loop {
        match instance(path, true) {
            Ok(next) => return Ok(Listener { name: path.to_path_buf(), next }),
            // The name of a workspace that ended is free once the last who was connected to it has let go.
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied && tries < 100 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                return Err(io::Error::new(io::ErrorKind::AddrInUse, "another Botkins host is already running on this root"));
            }
            Err(error) => return Err(error),
        }
    }
}

/// The next connection, as what is read from it and what is written to it. May be dropped while it waits.
pub async fn accept(listener: &mut Listener) -> io::Result<(impl AsyncRead + Unpin + Send + use<>, impl AsyncWrite + Unpin + Send + use<>)> {
    if let Err(error) = listener.next.connect().await {
        // A client that left before it was taken leaves an instance that takes nobody.
        listener.next = instance(&listener.name, false)?;
        return Err(error);
    }
    // The next instance is there before this one is served, so that no client finds the name missing.
    let next = instance(&listener.name, false)?;
    Ok(tokio::io::split(std::mem::replace(&mut listener.next, next)))
}

async fn connect(path: &Path) -> io::Result<NamedPipeClient> {
    let mut tries = 0;
    loop {
        match ClientOptions::new().open(path) {
            Err(error) if error.raw_os_error() == Some(BUSY) && tries < 100 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            opened => return opened,
        }
    }
}

pub(super) async fn open(path: &Path) -> io::Result<(impl AsyncRead + Unpin + Send + use<>, impl AsyncWrite + Unpin + Send + use<>)> {
    Ok(tokio::io::split(connect(path).await?))
}
