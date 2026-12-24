//! A small ZIP writer for exports. Follows `zip.mjs`.
//!
//! Files are deflated when that makes them smaller. Names are UTF-8. There is no ZIP64: up to 65,535
//! files and 4 GB, far beyond what a wiki export holds.

use std::{collections::HashSet, io::Write};

use bk_base::{Error, Result};
use flate2::{Compression, write::DeflateEncoder};

/// One file of an archive: a path with `/` between parts, its bytes and its time.
pub struct Entry {
    pub path: String,
    pub data: Vec<u8>,
    /// The local time `(year, month 1-12, day, hour, minute, second)` stored with the file.
    pub time: (i32, u32, u32, u32, u32, u32),
}

fn dos_time(time: (i32, u32, u32, u32, u32, u32)) -> u16 {
    (((time.3 << 11) | (time.4 << 5) | (time.5 >> 1)) & 0xffff) as u16
}

fn dos_date(time: (i32, u32, u32, u32, u32, u32)) -> u16 {
    (((((time.0.max(1980) - 1980) as u32) << 9) | (time.1 << 5) | time.2) & 0xffff) as u16
}

fn crc32(data: &[u8]) -> u32 {
    let mut hasher = flate2::Crc::new();
    hasher.update(data);
    hasher.sum()
}

/// The archive of `files`.
pub fn zip(files: &[Entry]) -> Result<Vec<u8>> {
    if files.len() > 65535 {
        return Err(Error::new("Too many files for one archive."));
    }
    let mut parts: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    let mut seen = HashSet::new();
    for file in files {
        let path = file.path.replace('\\', "/");
        let path = path.trim_start_matches('/').to_owned();
        if path.is_empty() || path.split('/').any(|part| part == "..") || !seen.insert(path.clone()) {
            return Err(Error::new(format!("Invalid archive path: {}", file.path)));
        }
        let name = path.as_bytes();
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::best());
        encoder.write_all(&file.data).map_err(|error| Error::system(error.to_string()))?;
        let deflated = encoder.finish().map_err(|error| Error::system(error.to_string()))?;
        let (stored, method) = if deflated.len() < file.data.len() { (deflated, 8u16) } else { (file.data.clone(), 0u16) };
        let sum = crc32(&file.data);
        let (time, date) = (dos_time(file.time), dos_date(file.time));
        let offset = parts.len() as u32;
        let (stored_len, size, name_len) = (stored.len() as u32, file.data.len() as u32, name.len() as u16);

        parts.extend(0x0403_4b50u32.to_le_bytes());
        parts.extend(20u16.to_le_bytes());
        parts.extend(0x0800u16.to_le_bytes());
        parts.extend(method.to_le_bytes());
        parts.extend(time.to_le_bytes());
        parts.extend(date.to_le_bytes());
        parts.extend(sum.to_le_bytes());
        parts.extend(stored_len.to_le_bytes());
        parts.extend(size.to_le_bytes());
        parts.extend(name_len.to_le_bytes());
        parts.extend(0u16.to_le_bytes());
        parts.extend(name);
        parts.extend(&stored);

        central.extend(0x0201_4b50u32.to_le_bytes());
        central.extend(0x0314u16.to_le_bytes());
        central.extend(20u16.to_le_bytes());
        central.extend(0x0800u16.to_le_bytes());
        central.extend(method.to_le_bytes());
        central.extend(time.to_le_bytes());
        central.extend(date.to_le_bytes());
        central.extend(sum.to_le_bytes());
        central.extend(stored_len.to_le_bytes());
        central.extend(size.to_le_bytes());
        central.extend(name_len.to_le_bytes());
        central.extend([0u8; 8]);
        central.extend((0o100_644u32 << 16).to_le_bytes());
        central.extend(offset.to_le_bytes());
        central.extend(name);
    }
    let count = files.len() as u16;
    let (central_len, offset) = (central.len() as u32, parts.len() as u32);
    parts.extend(central);
    parts.extend(0x0605_4b50u32.to_le_bytes());
    parts.extend([0u8; 4]);
    parts.extend(count.to_le_bytes());
    parts.extend(count.to_le_bytes());
    parts.extend(central_len.to_le_bytes());
    parts.extend(offset.to_le_bytes());
    parts.extend([0u8; 2]);
    Ok(parts)
}
