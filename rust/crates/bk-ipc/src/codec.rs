//! Length-prefixed frames: a four-byte big-endian length, then that many bytes of UTF-8 JSON.
//!
//! The length is checked before a byte of the body is read, so an oversized or corrupt prefix
//! closes the connection instead of allocating.

use std::io;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// The largest frame either side accepts (a whole phone part can be several megabytes).
pub const MAX_FRAME: usize = 128 * 1024 * 1024;

pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R, max: usize) -> io::Result<Option<Vec<u8>>> {
    let mut prefix = [0u8; 4];
    match reader.read_exact(&mut prefix).await {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let length = u32::from_be_bytes(prefix) as usize;
    if length > max {
        return Err(io::Error::new(io::ErrorKind::InvalidData, format!("frame of {length} bytes is over the {max} limit")));
    }
    let mut body = vec![0u8; length];
    reader.read_exact(&mut body).await?;
    Ok(Some(body))
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, body: &[u8], max: usize) -> io::Result<()> {
    if body.len() > max {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("frame of {} bytes is over the {max} limit", body.len())));
    }
    // One write for prefix and body keeps a small frame in one packet.
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(body);
    writer.write_all(&out).await?;
    writer.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn frames_roundtrip_and_end_cleanly() {
        let (mut a, mut b) = tokio::io::duplex(1024);
        write_frame(&mut a, b"{\"x\":1}", 100).await.unwrap();
        write_frame(&mut a, b"", 100).await.unwrap();
        drop(a);
        assert_eq!(read_frame(&mut b, 100).await.unwrap().unwrap(), b"{\"x\":1}");
        assert_eq!(read_frame(&mut b, 100).await.unwrap().unwrap(), b"");
        assert!(read_frame(&mut b, 100).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn an_oversized_prefix_is_refused_before_reading() {
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&(1_000_000u32).to_be_bytes()).await.unwrap();
        let error = read_frame(&mut b, 1024).await.unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[tokio::test]
    async fn a_truncated_body_is_an_error_not_a_clean_end() {
        let (mut a, mut b) = tokio::io::duplex(64);
        a.write_all(&(10u32).to_be_bytes()).await.unwrap();
        a.write_all(b"abc").await.unwrap();
        drop(a);
        assert!(read_frame(&mut b, 1024).await.is_err());
    }
}
