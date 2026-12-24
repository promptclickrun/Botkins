//! The hub: the workspace listens at one private address and every other role connects to it. On macOS and Linux that is
//! a Unix socket, on Windows a named pipe.

use std::{path::Path, time::Duration};

use bk_ipc::{Handler, Options, Peer, RpcError};
use bk_proto::{
    PROTOCOL,
    role::{HELLO, Hello, HelloReply, Role},
};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
use unix::open;
#[cfg(unix)]
pub use unix::{Listener, accept, address, listen};
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::open;
#[cfg(windows)]
pub use windows::{Listener, accept, address, listen};

/// The name of the pipe that the host of `root` answers at. Each data folder has its own, and each start: the secret of
/// this start is part of it, so nobody else can know the name in time to take it first.
#[cfg(any(windows, test))]
fn pipe_name(root: &Path, boot: &str) -> String {
    use sha2::{Digest, Sha256};
    let short = |text: &str| Sha256::digest(text.as_bytes()).iter().take(8).map(|byte| format!("{byte:02x}")).collect::<String>();
    // One folder has one name, however it was written: Windows tells neither letter case nor the slashes apart.
    let folder = root.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase();
    format!(r"\\.\pipe\botkins-{}-{}", short(&folder), short(boot))
}

/// Connects to the hub and says `hello`. Returns the connection and the workspace's answer.
pub async fn connect<H: Handler>(path: &Path, role: Role, boot: &str, handler: H) -> Result<(Peer, HelloReply), RpcError> {
    let (reader, writer) = open(path).await.map_err(|error| RpcError::coded("CONNECT", format!("Could not reach the Botkins workspace: {error}")))?;
    let peer = Peer::connect(reader, writer, handler, Options::default());
    let hello = Hello { role, pid: std::process::id(), version: env!("CARGO_PKG_VERSION").to_string(), boot: boot.to_string() };
    let reply: HelloReply = peer.request(HELLO, &hello).await?;
    if reply.protocol != PROTOCOL {
        return Err(RpcError::coded("PROTOCOL", format!("The workspace speaks protocol {}, this process speaks {PROTOCOL}.", reply.protocol)));
    }
    Ok((peer, reply))
}

/// Connects, retrying while the workspace is still starting. Gives up after `patience`.
pub async fn connect_with_patience<H: Handler + Clone>(
    path: &Path,
    role: Role,
    boot: &str,
    handler: H,
    patience: Duration,
) -> Result<(Peer, HelloReply), RpcError> {
    let started = tokio::time::Instant::now();
    let mut wait = Duration::from_millis(50);
    loop {
        match connect(path, role, boot, handler.clone()).await {
            Ok(done) => return Ok(done),
            Err(error) if started.elapsed() >= patience => return Err(error),
            Err(error) => {
                tracing::debug!(%error, "waiting for the workspace");
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(Duration::from_secs(1));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pipe_has_one_name_for_each_folder_and_start() {
        let name = |root: &str, boot: &str| pipe_name(Path::new(root), boot);
        let one = name(r"C:\Users\Me\AppData\Roaming\Botkins", "secret");
        assert!(one.starts_with(r"\\.\pipe\botkins-") && one.len() < 256, "{one}");
        assert_eq!(one, name("c:/users/me/appdata/roaming/botkins/", "secret"));
        assert_ne!(one, name(r"C:\Users\Me\AppData\Roaming\Botkins-trial", "secret"));
        assert_ne!(one, name(r"C:\Users\Me\AppData\Roaming\Botkins", "the next start"));
        assert!(!one.contains("secret"), "the secret itself is not in a name that others can list");
    }
}
