//! The hub's address where there are Unix sockets.

use std::{
    io,
    path::{Path, PathBuf},
};

use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{UnixListener, UnixStream},
};

use crate::Paths;

/// Where the workspace listens.
pub type Listener = UnixListener;

/// The address of the hub of the host in `paths`.
pub fn address(paths: &Paths, _boot: &str) -> PathBuf {
    paths.hub_socket()
}

/// Starts listening on `path`, removing a stale socket left by an earlier run. The socket is only
/// reachable by this user.
pub fn listen(path: &Path) -> io::Result<Listener> {
    if path.exists() {
        // A live host answers; a dead one leaves a file behind.
        if std::os::unix::net::UnixStream::connect(path).is_ok() {
            return Err(io::Error::new(io::ErrorKind::AddrInUse, "another Botkins host is already running on this root"));
        }
        std::fs::remove_file(path)?;
    }
    let listener = UnixListener::bind(path)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// The next connection, as what is read from it and what is written to it.
pub async fn accept(listener: &mut Listener) -> io::Result<(impl AsyncRead + Unpin + Send + use<>, impl AsyncWrite + Unpin + Send + use<>)> {
    let (stream, _) = listener.accept().await?;
    Ok(stream.into_split())
}

pub(super) async fn open(path: &Path) -> io::Result<(impl AsyncRead + Unpin + Send + use<>, impl AsyncWrite + Unpin + Send + use<>)> {
    Ok(UnixStream::connect(path).await?.into_split())
}
