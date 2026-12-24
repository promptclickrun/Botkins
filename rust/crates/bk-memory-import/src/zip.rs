//! A reader of ZIP archives that never unpacks: the central directory first, then one entry at a
//! time as a stream. It follows what `yauzl` does for the worker (`memory-import-zip-worker.mjs`):
//! the same checks of the directory, the same limits on what a stream may hold, the same sentences
//! where they can be the same.
//!
//! The archive is a file already opened. Nothing here makes a file, a folder or a link.

use std::{
    fs::File,
    io::{self, Read, Seek, SeekFrom},
};

use flate2::read::DeflateDecoder;

const EOCD_SIGNATURE: u32 = 0x0605_4b50;
const EOCD_SIZE: u64 = 22;
const ZIP64_LOCATOR_SIGNATURE: u32 = 0x0706_4b50;
const ZIP64_LOCATOR_SIZE: u64 = 20;
const ZIP64_EOCD_SIGNATURE: u32 = 0x0606_4b50;
const CENTRAL_SIGNATURE: u32 = 0x0201_4b50;
const LOCAL_SIGNATURE: u32 = 0x0403_4b50;

/// The size of one piece of an entry's stream, as the inflater of the JavaScript host gives it.
pub const PIECE: usize = 16 * 1024;

/// One entry of the central directory.
#[derive(Clone, Debug)]
pub struct Entry {
    pub version_made_by: u16,
    pub flags: u16,
    pub method: u16,
    pub compressed_size: u64,
    pub uncompressed_size: u64,
    pub external_attributes: u32,
    pub local_offset: u64,
    /// The name as the archive has it: bytes, in no known encoding.
    pub name: Vec<u8>,
}

impl Entry {
    /// Whether the entry is encrypted in any way the flags know.
    pub fn is_encrypted(&self) -> bool {
        self.flags & 1 != 0
    }
}

/// An opened archive, read entry by entry.
pub struct Archive {
    file: File,
    size: u64,
    count: u64,
    read: u64,
    cursor: u64,
}

fn le16(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn le32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// `readUInt64LE` of yauzl: a number JavaScript can hold exactly.
fn le64_safe(bytes: &[u8], at: usize) -> u64 {
    let (low, high) = (u64::from(le32(bytes, at)), u64::from(le32(bytes, at + 4)));
    let value = high.saturating_mul(0x1_0000_0000).saturating_add(low);
    if high >= 0x20_0000 { u64::MAX } else { value }
}

fn read_at(file: &mut File, buffer: &mut [u8], at: u64) -> Result<(), String> {
    if buffer.is_empty() {
        return Ok(());
    }
    file.seek(SeekFrom::Start(at)).map_err(|error| error.to_string())?;
    let mut done = 0;
    while done < buffer.len() {
        match file.read(&mut buffer[done..]) {
            Ok(0) => return Err("unexpected EOF".into()),
            Ok(count) => done += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

/// The extra fields of an entry: `(id, data)`.
fn extra_fields(raw: &[u8]) -> Result<Vec<(u16, &[u8])>, String> {
    let mut fields = Vec::new();
    let mut at = 0;
    while at + 3 < raw.len() {
        let (id, size) = (le16(raw, at), usize::from(le16(raw, at + 2)));
        let end = at + 4 + size;
        if end > raw.len() {
            return Err("extra field length exceeds extra field buffer size".into());
        }
        fields.push((id, &raw[at + 4..end]));
        at = end;
    }
    Ok(fields)
}

impl Archive {
    /// Reads the end of the archive. The messages are yauzl's.
    pub fn open(mut file: File, size: u64) -> Result<Self, String> {
        let window = (ZIP64_LOCATOR_SIZE + EOCD_SIZE + 0xffff).min(size);
        let mut buffer = vec![0u8; usize::try_from(window).map_err(|_| "zip file too large".to_owned())?];
        read_at(&mut file, &mut buffer, size - window)?;
        let Some(last) = buffer.len().checked_sub(EOCD_SIZE as usize) else {
            return Err("End of central directory record signature not found. Either not a zip file, or file is truncated.".into());
        };
        for at in (0..=last).rev() {
            if le32(&buffer, at) != EOCD_SIGNATURE {
                continue;
            }
            let record = &buffer[at..];
            let mut disk = u64::from(le16(record, 4));
            let mut count = u64::from(le16(record, 10));
            let mut directory = u64::from(le32(record, 16));
            let comment = u64::from(le16(record, 20));
            let expected = record.len() as u64 - EOCD_SIZE;
            if comment != expected {
                return Err(format!(
                    "Invalid comment length. Expected: {expected}. Found: {comment}. Are there extra bytes at the end of the file? Or is the end of central dir signature `PK☺☻` in the comment?"
                ));
            }
            if at as u64 >= ZIP64_LOCATOR_SIZE && le32(&buffer, at - ZIP64_LOCATOR_SIZE as usize) == ZIP64_LOCATOR_SIGNATURE {
                let locator = &buffer[at - ZIP64_LOCATOR_SIZE as usize..];
                let offset = le64_safe(locator, 8);
                let mut zip64 = [0u8; 56];
                read_at(&mut file, &mut zip64, offset)?;
                if le32(&zip64, 0) != ZIP64_EOCD_SIGNATURE {
                    return Err("invalid zip64 end of central directory record signature".into());
                }
                disk = u64::from(le32(&zip64, 16));
                if disk != 0 {
                    return Err(format!("multi-disk zip files are not supported: found disk number: {disk}"));
                }
                count = le64_safe(&zip64, 32);
                directory = le64_safe(&zip64, 48);
                return Ok(Self { file, size, count, read: 0, cursor: directory });
            }
            if disk != 0 {
                return Err(format!("multi-disk zip files are not supported: found disk number: {disk}"));
            }
            return Ok(Self { file, size, count, read: 0, cursor: directory });
        }
        Err("End of central directory record signature not found. Either not a zip file, or file is truncated.".into())
    }

    /// How many entries the archive says it has.
    pub fn entry_count(&self) -> u64 {
        self.count
    }

    /// The next entry, or nothing when the directory says there are no more.
    pub fn next_entry(&mut self) -> Result<Option<Entry>, String> {
        if self.read == self.count {
            return Ok(None);
        }
        let mut head = [0u8; 46];
        read_at(&mut self.file, &mut head, self.cursor)?;
        let signature = le32(&head, 0);
        if signature != CENTRAL_SIGNATURE {
            return Err(format!("invalid central directory file header signature: 0x{signature:x}"));
        }
        let flags = le16(&head, 8);
        let (name_length, extra_length, comment_length) = (usize::from(le16(&head, 28)), usize::from(le16(&head, 30)), usize::from(le16(&head, 32)));
        let mut entry = Entry {
            version_made_by: le16(&head, 4),
            flags,
            method: le16(&head, 10),
            compressed_size: u64::from(le32(&head, 20)),
            uncompressed_size: u64::from(le32(&head, 24)),
            external_attributes: le32(&head, 38),
            local_offset: u64::from(le32(&head, 42)),
            name: Vec::new(),
        };
        if flags & 0x40 != 0 {
            return Err("strong encryption is not supported".into());
        }
        self.cursor += 46;
        let mut rest = vec![0u8; name_length + extra_length + comment_length];
        read_at(&mut self.file, &mut rest, self.cursor)?;
        entry.name = rest[..name_length].to_vec();
        let fields = extra_fields(&rest[name_length..name_length + extra_length])?;
        self.cursor += rest.len() as u64;
        self.read += 1;
        if let Some((_, data)) = fields.iter().find(|(id, _)| *id == 1) {
            let mut at = 0;
            if entry.uncompressed_size == 0xffff_ffff {
                if at + 8 > data.len() {
                    return Err("zip64 extended information extra field does not include uncompressed size".into());
                }
                entry.uncompressed_size = le64_safe(data, at);
                at += 8;
            }
            if entry.compressed_size == 0xffff_ffff {
                if at + 8 > data.len() {
                    return Err("zip64 extended information extra field does not include compressed size".into());
                }
                entry.compressed_size = le64_safe(data, at);
                at += 8;
            }
            if entry.local_offset == 0xffff_ffff {
                if at + 8 > data.len() {
                    return Err("zip64 extended information extra field does not include relative header offset".into());
                }
                entry.local_offset = le64_safe(data, at);
            }
        }
        if entry.method == 0 {
            let expected = entry.uncompressed_size + if entry.is_encrypted() { 12 } else { 0 };
            if entry.compressed_size != expected {
                return Err(format!("compressed/uncompressed size mismatch for stored file: {} != {}", entry.compressed_size, entry.uncompressed_size));
            }
        }
        Ok(Some(entry))
    }

    /// The decoded bytes of an entry as a stream, at most `uncompressed_size` of them.
    pub fn open_stream(&mut self, entry: &Entry) -> Result<EntryStream<'_>, String> {
        if entry.is_encrypted() {
            return Err("entry is encrypted, and options.decodeFileData !== false".into());
        }
        if entry.method != 0 && entry.method != 8 {
            return Err(format!("unsupported compression method: {}", entry.method));
        }
        let mut head = [0u8; 30];
        read_at(&mut self.file, &mut head, entry.local_offset)?;
        let signature = le32(&head, 0);
        if signature != LOCAL_SIGNATURE {
            return Err(format!("invalid local file header signature: 0x{signature:x}"));
        }
        let start = entry.local_offset + 30 + u64::from(le16(&head, 26)) + u64::from(le16(&head, 28));
        if start + entry.compressed_size > self.size {
            return Err(format!("file data overflows file bounds: {start} + {} > {}", entry.compressed_size, self.size));
        }
        self.file.seek(SeekFrom::Start(start)).map_err(|error| error.to_string())?;
        let raw = (&mut self.file).take(entry.compressed_size);
        let source = if entry.method == 8 { Source::Inflate(Box::new(DeflateDecoder::new(raw))) } else { Source::Stored(raw) };
        Ok(EntryStream { source, expected: entry.uncompressed_size, seen: 0, check_count: entry.method == 8 })
    }
}

enum Source<'a> {
    Stored(io::Take<&'a mut File>),
    Inflate(Box<DeflateDecoder<io::Take<&'a mut File>>>),
}

/// The bytes of one entry, in pieces of [`PIECE`].
pub struct EntryStream<'a> {
    source: Source<'a>,
    expected: u64,
    seen: u64,
    check_count: bool,
}

impl EntryStream<'_> {
    /// The next piece, or nothing at the end. An inflated entry has to be as long as it said it is.
    pub fn next_piece(&mut self) -> Result<Option<Vec<u8>>, String> {
        let mut piece = vec![0u8; PIECE];
        let mut filled = 0;
        while filled < PIECE {
            let got = match &mut self.source {
                Source::Stored(raw) => raw.read(&mut piece[filled..]),
                Source::Inflate(inflater) => inflater.read(&mut piece[filled..]),
            };
            match got {
                Ok(0) => break,
                Ok(count) => filled += count,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Err("unexpected end of file".into()),
                Err(error) => return Err(error.to_string()),
            }
        }
        if filled == 0 {
            if self.check_count && self.seen < self.expected {
                return Err(format!("not enough bytes in the stream. expected {}. got only {}", self.expected, self.seen));
            }
            return Ok(None);
        }
        self.seen += filled as u64;
        if self.check_count && self.seen > self.expected {
            return Err(format!("too many bytes in the stream. expected {}. got at least {}", self.expected, self.seen));
        }
        piece.truncate(filled);
        Ok(Some(piece))
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    fn put(bytes: &mut Vec<u8>, number: u64, size: usize) {
        bytes.extend_from_slice(&number.to_le_bytes()[..size]);
    }

    /// A one-entry archive, stored.
    fn stored(name: &str, data: &[u8], declared: u32) -> Vec<u8> {
        let mut out = Vec::new();
        put(&mut out, u64::from(LOCAL_SIGNATURE), 4);
        for (value, size) in [(20, 2), (0, 2), (0, 2), (0, 2), (0, 2), (0, 4), (data.len() as u64, 4), (u64::from(declared), 4), (name.len() as u64, 2), (0, 2)]
        {
            put(&mut out, value, size);
        }
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(data);
        let directory = out.len() as u64;
        put(&mut out, u64::from(CENTRAL_SIGNATURE), 4);
        for (value, size) in [
            (0x31e, 2),
            (20, 2),
            (0, 2),
            (0, 2),
            (0, 2),
            (0, 2),
            (0, 4),
            (data.len() as u64, 4),
            (u64::from(declared), 4),
            (name.len() as u64, 2),
            (0, 2),
            (0, 2),
            (0, 2),
            (0, 2),
            (0o100_644 << 16, 4),
            (0, 4),
        ] {
            put(&mut out, value, size);
        }
        out.extend_from_slice(name.as_bytes());
        let size = out.len() as u64 - directory;
        put(&mut out, u64::from(EOCD_SIGNATURE), 4);
        for (value, bytes) in [(0, 2), (0, 2), (1, 2), (1, 2), (size, 4), (directory, 4), (0, 2)] {
            put(&mut out, value, bytes);
        }
        out
    }

    fn open(bytes: &[u8]) -> Result<Archive, String> {
        let mut file = tempfile::tempfile().expect("a file");
        file.write_all(bytes).expect("written");
        Archive::open(file, bytes.len() as u64)
    }

    #[test]
    fn a_stored_entry_is_read_as_a_stream() {
        let mut archive = open(&stored("a.json", b"[1,2,3]", 7)).expect("an archive");
        assert_eq!(archive.entry_count(), 1);
        let entry = archive.next_entry().expect("an entry").expect("one");
        assert_eq!(entry.name, b"a.json");
        let mut stream = archive.open_stream(&entry).expect("a stream");
        assert_eq!(stream.next_piece().expect("a piece"), Some(b"[1,2,3]".to_vec()));
        assert_eq!(stream.next_piece().expect("the end"), None);
        assert!(archive.next_entry().expect("the end").is_none());
    }

    #[test]
    fn a_stored_entry_that_lies_about_its_size_is_refused() {
        let mut archive = open(&stored("a.json", b"[1,2,3]", 3)).expect("an archive");
        assert_eq!(archive.next_entry().expect_err("a lie"), "compressed/uncompressed size mismatch for stored file: 7 != 3");
    }

    #[test]
    fn what_is_no_archive_is_said_so() {
        assert!(open(b"not an archive at all, just text").err().expect("no archive").starts_with("End of central directory record signature not found"));
        assert!(open(b"tiny").err().expect("no archive").starts_with("End of central directory record signature not found"));
    }
}
