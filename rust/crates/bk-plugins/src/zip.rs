//! A small ZIP writer for exports and a reader with the checks the JavaScript host gets from `yauzl`
//! (following `zip.mjs` and the way `link/skill-import.mjs` reads archives). Both work on whole
//! archives in memory.

use bk_base::{Error, Result, js, refuse};
use flate2::write::DeflateEncoder;
use flate2::{Compression, Decompress, FlushDecompress, Status};
use std::io::Write as _;

/// A moment on the wall clock, as the DOS fields of a ZIP entry hold it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZipTime {
    /// Full year; years before 1980 are written as 1980.
    pub year: i32,
    /// 1 to 12.
    pub month: u32,
    /// 1 to 31.
    pub day: u32,
    /// 0 to 23.
    pub hour: u32,
    /// 0 to 59.
    pub minute: u32,
    /// 0 to 59.
    pub second: u32,
}

impl ZipTime {
    /// The local time now, like `new Date()` read with `getHours()` and the like.
    pub fn now() -> ZipTime {
        let now = bk_base::time::in_zone(bk_base::now_ms(), None);
        ZipTime {
            year: i32::from(now.year()),
            month: now.month() as u32,
            day: now.day() as u32,
            hour: now.hour() as u32,
            minute: now.minute() as u32,
            second: now.second() as u32,
        }
    }

    fn dos_time(&self) -> u16 {
        (((self.hour << 11) | (self.minute << 5) | (self.second >> 1)) & 0xffff) as u16
    }

    fn dos_date(&self) -> u16 {
        ((((self.year.max(1980) - 1980) as u32) << 9 | (self.month << 5) | self.day) & 0xffff) as u16
    }
}

/// One file to put in an archive.
#[derive(Debug, Clone)]
pub struct ZipFileEntry {
    /// The path, with "/" (a backslash is turned into one, leading slashes are dropped).
    pub path: String,
    /// What the file holds.
    pub data: Vec<u8>,
    /// The time to record; the current time when absent.
    pub time: Option<ZipTime>,
}

/// A ZIP archive of the files. Files are deflated when that makes them smaller. Names are UTF-8.
pub fn zip(files: &[ZipFileEntry]) -> Result<Vec<u8>> {
    if files.len() > 65535 {
        refuse!("Too many files for one archive.");
    }
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for file in files {
        let replaced = file.path.replace('\\', "/");
        let path = replaced.trim_start_matches('/').to_owned();
        if path.is_empty() || path.split('/').any(|part| part == "..") || seen.contains(&path) {
            return Err(Error::new(format!("Invalid archive path: {}", file.path)));
        }
        let name = path.as_bytes().to_vec();
        if name.len() > 65535 {
            // The JavaScript writes the length with `writeUInt16LE`, which says this.
            return Err(Error::new(format!("The value of \"value\" is out of range. It must be >= 0 and <= 65535. Received {}", name.len())));
        }
        seen.push(path);
        let data = &file.data;
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::new(9));
        let deflated = encoder.write_all(data).and_then(|()| encoder.finish()).map_err(|error| Error::system(error.to_string()))?;
        let (stored, method): (&[u8], u16) = if deflated.len() < data.len() { (&deflated, 8) } else { (data, 0) };
        let time = file.time.unwrap_or_else(ZipTime::now);
        let sum = crc32fast::hash(data);
        let (dos_time, dos_date) = (time.dos_time(), time.dos_date());
        let offset = out.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes()); // version needed
        out.extend_from_slice(&0x0800u16.to_le_bytes()); // names are UTF-8
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&dos_time.to_le_bytes());
        out.extend_from_slice(&dos_date.to_le_bytes());
        out.extend_from_slice(&sum.to_le_bytes());
        out.extend_from_slice(&(stored.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&name);
        out.extend_from_slice(stored);
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&0x0314u16.to_le_bytes()); // made by: Unix, version 2.0
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&dos_time.to_le_bytes());
        central.extend_from_slice(&dos_date.to_le_bytes());
        central.extend_from_slice(&sum.to_le_bytes());
        central.extend_from_slice(&(stored.len() as u32).to_le_bytes());
        central.extend_from_slice(&(data.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name.len() as u16).to_le_bytes());
        central.extend_from_slice(&[0u8; 8]); // extra field, comment, disk, internal attributes
        central.extend_from_slice(&((0o100644u32) << 16).to_le_bytes()); // an ordinary file
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(&name);
    }
    let directory_offset = out.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 4]);
    out.extend_from_slice(&(files.len() as u16).to_le_bytes());
    out.extend_from_slice(&(files.len() as u16).to_le_bytes());
    out.extend_from_slice(&(central.len() as u32).to_le_bytes());
    out.extend_from_slice(&directory_offset.to_le_bytes());
    out.extend_from_slice(&[0u8; 2]);
    Ok(out)
}

const CP437: [char; 256] = [
    '\u{0}', '\u{263a}', '\u{263b}', '\u{2665}', '\u{2666}', '\u{2663}', '\u{2660}', '\u{2022}', '\u{25d8}', '\u{25cb}', '\u{25d9}', '\u{2642}', '\u{2640}',
    '\u{266a}', '\u{266b}', '\u{263c}', '\u{25ba}', '\u{25c4}', '\u{2195}', '\u{203c}', '\u{b6}', '\u{a7}', '\u{25ac}', '\u{21a8}', '\u{2191}', '\u{2193}',
    '\u{2192}', '\u{2190}', '\u{221f}', '\u{2194}', '\u{25b2}', '\u{25bc}', '\u{20}', '\u{21}', '\u{22}', '\u{23}', '\u{24}', '\u{25}', '\u{26}', '\u{27}',
    '\u{28}', '\u{29}', '\u{2a}', '\u{2b}', '\u{2c}', '\u{2d}', '\u{2e}', '\u{2f}', '\u{30}', '\u{31}', '\u{32}', '\u{33}', '\u{34}', '\u{35}', '\u{36}',
    '\u{37}', '\u{38}', '\u{39}', '\u{3a}', '\u{3b}', '\u{3c}', '\u{3d}', '\u{3e}', '\u{3f}', '\u{40}', '\u{41}', '\u{42}', '\u{43}', '\u{44}', '\u{45}',
    '\u{46}', '\u{47}', '\u{48}', '\u{49}', '\u{4a}', '\u{4b}', '\u{4c}', '\u{4d}', '\u{4e}', '\u{4f}', '\u{50}', '\u{51}', '\u{52}', '\u{53}', '\u{54}',
    '\u{55}', '\u{56}', '\u{57}', '\u{58}', '\u{59}', '\u{5a}', '\u{5b}', '\u{5c}', '\u{5d}', '\u{5e}', '\u{5f}', '\u{60}', '\u{61}', '\u{62}', '\u{63}',
    '\u{64}', '\u{65}', '\u{66}', '\u{67}', '\u{68}', '\u{69}', '\u{6a}', '\u{6b}', '\u{6c}', '\u{6d}', '\u{6e}', '\u{6f}', '\u{70}', '\u{71}', '\u{72}',
    '\u{73}', '\u{74}', '\u{75}', '\u{76}', '\u{77}', '\u{78}', '\u{79}', '\u{7a}', '\u{7b}', '\u{7c}', '\u{7d}', '\u{7e}', '\u{2302}', '\u{c7}', '\u{fc}',
    '\u{e9}', '\u{e2}', '\u{e4}', '\u{e0}', '\u{e5}', '\u{e7}', '\u{ea}', '\u{eb}', '\u{e8}', '\u{ef}', '\u{ee}', '\u{ec}', '\u{c4}', '\u{c5}', '\u{c9}',
    '\u{e6}', '\u{c6}', '\u{f4}', '\u{f6}', '\u{f2}', '\u{fb}', '\u{f9}', '\u{ff}', '\u{d6}', '\u{dc}', '\u{a2}', '\u{a3}', '\u{a5}', '\u{20a7}', '\u{192}',
    '\u{e1}', '\u{ed}', '\u{f3}', '\u{fa}', '\u{f1}', '\u{d1}', '\u{aa}', '\u{ba}', '\u{bf}', '\u{2310}', '\u{ac}', '\u{bd}', '\u{bc}', '\u{a1}', '\u{ab}',
    '\u{bb}', '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}', '\u{2561}', '\u{2562}', '\u{2556}', '\u{2555}', '\u{2563}', '\u{2551}', '\u{2557}',
    '\u{255d}', '\u{255c}', '\u{255b}', '\u{2510}', '\u{2514}', '\u{2534}', '\u{252c}', '\u{251c}', '\u{2500}', '\u{253c}', '\u{255e}', '\u{255f}', '\u{255a}',
    '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}', '\u{2550}', '\u{256c}', '\u{2567}', '\u{2568}', '\u{2564}', '\u{2565}', '\u{2559}', '\u{2558}', '\u{2552}',
    '\u{2553}', '\u{256b}', '\u{256a}', '\u{2518}', '\u{250c}', '\u{2588}', '\u{2584}', '\u{258c}', '\u{2590}', '\u{2580}', '\u{3b1}', '\u{df}', '\u{393}',
    '\u{3c0}', '\u{3a3}', '\u{3c3}', '\u{b5}', '\u{3c4}', '\u{3a6}', '\u{398}', '\u{3a9}', '\u{3b4}', '\u{221e}', '\u{3c6}', '\u{3b5}', '\u{2229}', '\u{2261}',
    '\u{b1}', '\u{2265}', '\u{2264}', '\u{2320}', '\u{2321}', '\u{f7}', '\u{2248}', '\u{b0}', '\u{2219}', '\u{b7}', '\u{221a}', '\u{207f}', '\u{b2}',
    '\u{25a0}', '\u{a0}',
];

fn decode_name(bytes: &[u8], utf8: bool) -> String {
    if utf8 { String::from_utf8_lossy(bytes).into_owned() } else { bytes.iter().map(|byte| CP437[*byte as usize]).collect() }
}

/// An entry of the central directory.
#[derive(Debug, Clone)]
pub struct ZipEntry {
    /// The name, "/" at the end of a folder.
    pub file_name: String,
    /// Bit 0 means the file is encrypted; bit 6 strong encryption.
    pub general_purpose_bit_flag: u16,
    /// 0 stored, 8 deflated.
    pub compression_method: u16,
    /// The time of the last change, in DOS form.
    pub last_mod_file_time: u16,
    /// The date of the last change, in DOS form.
    pub last_mod_file_date: u16,
    /// The CRC-32 of the unpacked bytes.
    pub crc32: u32,
    /// Size in the archive, as JavaScript's number.
    pub compressed_size: f64,
    /// Size once unpacked, as JavaScript's number.
    pub uncompressed_size: f64,
    /// The attributes the maker of the archive set; the file's mode is in the upper 16 bits.
    pub external_file_attributes: u32,
    relative_offset_of_local_header: f64,
}

/// An archive in memory, read entry by entry.
#[derive(Debug)]
pub struct ZipArchive<'a> {
    bytes: &'a [u8],
    cursor: f64,
    /// How many entries the archive says it has.
    pub entry_count: f64,
    entries_read: f64,
}

fn eof() -> Error {
    Error::new("unexpected EOF")
}

/// Reads `length` bytes at `position` as `readAndAssertNoEof` does.
fn read_at(bytes: &[u8], position: f64, length: usize) -> Result<&[u8]> {
    if length == 0 {
        return Ok(&[]);
    }
    if position < 0.0 || position + length as f64 > bytes.len() as f64 {
        return Err(eof());
    }
    let start = position as usize;
    Ok(&bytes[start..start + length])
}

fn u16_at(buffer: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([buffer[at], buffer[at + 1]])
}

fn u32_at(buffer: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([buffer[at], buffer[at + 1], buffer[at + 2], buffer[at + 3]])
}

fn u64_at(buffer: &[u8], at: usize) -> f64 {
    f64::from(u32_at(buffer, at + 4)) * 4_294_967_296.0 + f64::from(u32_at(buffer, at))
}

impl<'a> ZipArchive<'a> {
    /// Opens an archive: finds the end of the central directory, like `yauzl.fromBuffer`.
    pub fn open(bytes: &'a [u8]) -> Result<ZipArchive<'a>> {
        const WITHOUT_COMMENT: usize = 22;
        const LOCATOR: usize = 20;
        let size = bytes.len();
        let window = (LOCATOR + WITHOUT_COMMENT + 0xffff).min(size);
        let start = size - window;
        let buffer = &bytes[start..];
        let mut i = window as i64 - WITHOUT_COMMENT as i64;
        while i >= 0 {
            let at = i as usize;
            if u32_at(buffer, at) != 0x0605_4b50 {
                i -= 1;
                continue;
            }
            let record = &buffer[at..];
            let disk = u16_at(record, 4);
            let count = f64::from(u16_at(record, 10));
            let offset = f64::from(u32_at(record, 16));
            let comment_length = u16_at(record, 20) as usize;
            let expected = record.len() - WITHOUT_COMMENT;
            if comment_length != expected {
                return Err(Error::new(format!(
                    "Invalid comment length. Expected: {expected}. Found: {comment_length}. Are there extra bytes at the end of the file? Or is the end of central dir signature `PK☺☻` in the comment?"
                )));
            }
            if at >= LOCATOR && u32_at(buffer, at - LOCATOR) == 0x0706_4b50 {
                let locator = &buffer[at - LOCATOR..at];
                let record_offset = u64_at(locator, 8);
                let zip64 = read_at(bytes, record_offset, 56)?;
                if u32_at(zip64, 0) != 0x0606_4b50 {
                    refuse!("invalid zip64 end of central directory record signature");
                }
                let number = u32_at(zip64, 16);
                if number != 0 {
                    return Err(Error::new(format!("multi-disk zip files are not supported: found disk number: {number}")));
                }
                return Ok(ZipArchive { bytes, cursor: u64_at(zip64, 48), entry_count: u64_at(zip64, 32), entries_read: 0.0 });
            }
            if disk != 0 {
                return Err(Error::new(format!("multi-disk zip files are not supported: found disk number: {disk}")));
            }
            return Ok(ZipArchive { bytes, cursor: offset, entry_count: count, entries_read: 0.0 });
        }
        refuse!("End of central directory record signature not found. Either not a zip file, or file is truncated.")
    }

    /// The next entry of the central directory, or `None` at the end. Names are checked as `yauzl`
    /// does with `strictFileNames`.
    pub fn next_entry(&mut self) -> Result<Option<ZipEntry>> {
        if self.entry_count == self.entries_read {
            return Ok(None);
        }
        let head = read_at(self.bytes, self.cursor, 46)?;
        let signature = u32_at(head, 0);
        if signature != 0x0201_4b50 {
            return Err(Error::new(format!("invalid central directory file header signature: 0x{signature:x}")));
        }
        let flag = u16_at(head, 8);
        let method = u16_at(head, 10);
        let sum = u32_at(head, 16);
        let mut compressed = f64::from(u32_at(head, 20));
        let mut uncompressed = f64::from(u32_at(head, 24));
        let name_length = u16_at(head, 28) as usize;
        let extra_length = u16_at(head, 30) as usize;
        let comment_length = u16_at(head, 32) as usize;
        let attributes = u32_at(head, 38);
        let mut offset = f64::from(u32_at(head, 42));
        if flag & 0x40 != 0 {
            refuse!("strong encryption is not supported");
        }
        let after = self.cursor + 46.0;
        let tail = read_at(self.bytes, after, name_length + extra_length + comment_length)?;
        let name_raw = &tail[..name_length];
        let extra_raw = &tail[name_length..name_length + extra_length];
        let extras = extra_fields(extra_raw)?;
        let utf8 = flag & 0x800 != 0;
        let file_name = file_name(flag, name_raw, &extras, utf8);
        if let Some(message) = validate_file_name(&file_name) {
            return Err(Error::new(message));
        }
        self.cursor = after + tail.len() as f64;
        self.entries_read += 1.0;
        if let Some((_, data)) = extras.iter().find(|(id, _)| *id == 0x0001) {
            let mut index = 0usize;
            if uncompressed == 4_294_967_295.0 {
                if index + 8 > data.len() {
                    refuse!("zip64 extended information extra field does not include uncompressed size");
                }
                uncompressed = u64_at(data, index);
                index += 8;
            }
            if compressed == 4_294_967_295.0 {
                if index + 8 > data.len() {
                    refuse!("zip64 extended information extra field does not include compressed size");
                }
                compressed = u64_at(data, index);
                index += 8;
            }
            if offset == 4_294_967_295.0 {
                if index + 8 > data.len() {
                    refuse!("zip64 extended information extra field does not include relative header offset");
                }
                offset = u64_at(data, index);
            }
        }
        if method == 0 {
            let expected = uncompressed + if flag & 1 != 0 { 12.0 } else { 0.0 };
            if compressed != expected {
                return Err(Error::new(format!(
                    "compressed/uncompressed size mismatch for stored file: {} != {}",
                    js::number(compressed),
                    js::number(uncompressed)
                )));
            }
        }
        Ok(Some(ZipEntry {
            file_name,
            general_purpose_bit_flag: flag,
            compression_method: method,
            last_mod_file_time: u16_at(head, 12),
            last_mod_file_date: u16_at(head, 14),
            crc32: sum,
            compressed_size: compressed,
            uncompressed_size: uncompressed,
            external_file_attributes: attributes,
            relative_offset_of_local_header: offset,
        }))
    }

    /// The unpacked bytes of an entry, checked against the size it declares (`openReadStream`).
    pub fn read(&self, entry: &ZipEntry) -> Result<Vec<u8>> {
        if entry.general_purpose_bit_flag & 1 != 0 {
            refuse!("entry is encrypted, and options.decodeFileData !== false");
        }
        if entry.compression_method != 0 && entry.compression_method != 8 {
            return Err(Error::new(format!("unsupported compression method: {}", entry.compression_method)));
        }
        let header = read_at(self.bytes, entry.relative_offset_of_local_header, 30)?;
        let signature = u32_at(header, 0);
        if signature != 0x0403_4b50 {
            return Err(Error::new(format!("invalid local file header signature: 0x{signature:x}")));
        }
        let start = entry.relative_offset_of_local_header + 30.0 + f64::from(u16_at(header, 26)) + f64::from(u16_at(header, 28));
        let size = self.bytes.len() as f64;
        if start + entry.compressed_size > size {
            return Err(Error::new(format!(
                "file data overflows file bounds: {} + {} > {}",
                js::number(start),
                js::number(entry.compressed_size),
                js::number(size)
            )));
        }
        let data = &self.bytes[start as usize..(start + entry.compressed_size) as usize];
        if entry.compression_method == 0 {
            return Ok(data.to_vec());
        }
        inflate(data, entry.uncompressed_size)
    }
}

/// The extra fields of an entry as (id, data).
fn extra_fields(buffer: &[u8]) -> Result<Vec<(u16, &[u8])>> {
    let mut fields = Vec::new();
    let mut i = 0usize;
    while i + 3 < buffer.len() {
        let id = u16_at(buffer, i);
        let size = u16_at(buffer, i + 2) as usize;
        let start = i + 4;
        let end = start + size;
        if end > buffer.len() {
            refuse!("extra field length exceeds extra field buffer size");
        }
        fields.push((id, &buffer[start..end]));
        i = end;
    }
    Ok(fields)
}

/// The name of an entry, preferring the Info-ZIP Unicode path field when its checksum matches.
fn file_name(_flag: u16, raw: &[u8], extras: &[(u16, &[u8])], utf8: bool) -> String {
    for (id, data) in extras {
        if *id != 0x7075 || data.len() < 6 || data[0] != 1 {
            continue;
        }
        if crc32fast::hash(raw) != u32_at(data, 1) {
            continue;
        }
        return decode_name(&data[5..], true);
    }
    decode_name(raw, utf8)
}

/// `yauzl.validateFileName`: what is wrong with a name, if anything.
fn validate_file_name(name: &str) -> Option<String> {
    if name.contains('\\') {
        return Some(format!("invalid characters in fileName: {name}"));
    }
    let bytes = name.as_bytes();
    if name.starts_with('/') || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':') {
        return Some(format!("absolute path: {name}"));
    }
    if name.split('/').any(|part| part == "..") {
        return Some(format!("invalid relative path: {name}"));
    }
    None
}

const OUT_CHUNK: usize = 16 * 1024;
const IN_CHUNK: usize = 64 * 1024;

/// Inflates raw deflate data the way Node's stream does into a stream that counts the bytes: the
/// compressed bytes arrive in pieces of 64 KiB, the output leaves in pieces of at most 16 KiB.
fn inflate(data: &[u8], expected: f64) -> Result<Vec<u8>> {
    let mut decoder = Decompress::new(false);
    let mut out: Vec<u8> = Vec::new();
    let mut offset = 0usize;
    let mut ended = false;
    let push = |chunk: &[u8], out: &mut Vec<u8>| -> Result<()> {
        out.extend_from_slice(chunk);
        if out.len() as f64 > expected {
            return Err(Error::new(format!("too many bytes in the stream. expected {}. got at least {}", js::number(expected), out.len())));
        }
        Ok(())
    };
    'pieces: for piece in data.chunks(IN_CHUNK) {
        let mut input = piece;
        loop {
            let room = OUT_CHUNK - offset;
            let mut buffer = vec![0u8; room];
            let (before_in, before_out) = (decoder.total_in(), decoder.total_out());
            let status = decoder
                .decompress(input, &mut buffer, FlushDecompress::None)
                .map_err(|error| Error::new(error.message().unwrap_or("invalid data").to_owned()))?;
            let used = (decoder.total_in() - before_in) as usize;
            let made = (decoder.total_out() - before_out) as usize;
            if made > 0 {
                push(&buffer[..made], &mut out)?;
            }
            offset = (offset + made) % OUT_CHUNK;
            input = &input[used..];
            if status == Status::StreamEnd {
                ended = true;
                break 'pieces;
            }
            if made < room {
                break;
            }
        }
    }
    if !ended {
        let mut buffer = vec![0u8; OUT_CHUNK - offset];
        let before_out = decoder.total_out();
        let status =
            decoder.decompress(&[], &mut buffer, FlushDecompress::Finish).map_err(|error| Error::new(error.message().unwrap_or("invalid data").to_owned()))?;
        let made = (decoder.total_out() - before_out) as usize;
        if made > 0 {
            push(&buffer[..made], &mut out)?;
        }
        if status != Status::StreamEnd {
            refuse!("unexpected end of file");
        }
    }
    if (out.len() as f64) < expected {
        return Err(Error::new(format!("not enough bytes in the stream. expected {}. got only {}", js::number(expected), out.len())));
    }
    Ok(out)
}
