//! Reads and writes ZIP archives. Entries are read one at a time from the file, and unchanged entries are copied as they
//! are stored, so a large archive never has to fit in memory.

use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

use flate2::{Decompress, FlushDecompress, Status};
use memchr::memmem;

use crate::text::{self, crc32, slice};

/// Something that can be read at any position, by several threads at once.
pub trait Source: Sync {
    fn size(&self) -> u64;
    /// Fills the buffer from a position, or fails when the source ends before that.
    fn read_at(&self, position: u64, buffer: &mut [u8]) -> io::Result<()>;
    /// Bytes from `start` to `end`, or fewer when the source ends before that.
    fn range(&self, start: u64, end: u64) -> io::Result<Vec<u8>> {
        let end = end.min(self.size());
        let mut buffer = vec![0; end.saturating_sub(start) as usize];
        if !buffer.is_empty() {
            self.read_at(start, &mut buffer)?;
        }
        Ok(buffer)
    }
}
impl Source for Vec<u8> {
    fn size(&self) -> u64 {
        self.len() as u64
    }
    fn read_at(&self, position: u64, buffer: &mut [u8]) -> io::Result<()> {
        let from = usize::try_from(position).unwrap_or(usize::MAX);
        let data = from.checked_add(buffer.len()).and_then(|to| self.get(from..to)).ok_or(io::ErrorKind::UnexpectedEof)?;
        buffer.copy_from_slice(data);
        Ok(())
    }
}
pub struct FileSource {
    file: File,
    size: u64,
}
impl FileSource {
    pub fn open(path: &Path) -> io::Result<Self> {
        let file = File::open(path)?;
        let size = file.metadata()?.len();
        Ok(FileSource { file, size })
    }
}
impl Source for FileSource {
    fn size(&self) -> u64 {
        self.size
    }
    #[cfg(windows)]
    fn read_at(&self, mut position: u64, mut buffer: &mut [u8]) -> io::Result<()> {
        use std::os::windows::fs::FileExt;
        while !buffer.is_empty() {
            match self.file.seek_read(buffer, position) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(count) => {
                    buffer = &mut buffer[count..];
                    position += count as u64;
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
    #[cfg(unix)]
    fn read_at(&self, position: u64, buffer: &mut [u8]) -> io::Result<()> {
        std::os::unix::fs::FileExt::read_exact_at(&self.file, buffer, position)
    }
}
/// A stored archive inside another one.
struct Part<'a> {
    source: &'a dyn Source,
    start: u64,
    size: u64,
}
impl Source for Part<'_> {
    fn size(&self) -> u64 {
        self.size
    }
    fn read_at(&self, position: u64, buffer: &mut [u8]) -> io::Result<()> {
        if position.checked_add(buffer.len() as u64).is_none_or(|end| end > self.size) {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        self.source.read_at(self.start + position, buffer)
    }
}

const LOCAL: u32 = 0x0403_4b50;
const CENTRAL: u32 = 0x0201_4b50;
const END: u32 = 0x0605_4b50;
const END64: u32 = 0x0606_4b50;
const LOCATOR64: u32 = 0x0706_4b50;
const UTF8_FLAG: u16 = 0x0800;
const UNSET32: u32 = u32::MAX;
pub const STORE: u16 = 0;
pub const DEFLATE: u16 = 8;

/// Names without the UTF-8 flag use this code page (older Windows and DOS tools).
const CP437: &str = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u{a0}";
fn decode_name(bytes: &[u8]) -> String {
    // Many tools write UTF-8 without setting the flag, and CP437 text is almost never valid UTF-8 by chance.
    match std::str::from_utf8(bytes) {
        Ok(text) => text.strip_prefix('\u{feff}').unwrap_or(text).to_string(),
        Err(_) => bytes.iter().map(|byte| if *byte < 128 { char::from(*byte) } else { CP437.chars().nth(usize::from(*byte) - 128).unwrap_or('?') }).collect(),
    }
}
fn le16(bytes: &[u8], at: usize) -> u16 {
    text::le16(bytes, at) as u16
}
fn le32(bytes: &[u8], at: usize) -> u32 {
    text::le32(bytes, at) as u32
}
fn le64(bytes: &[u8], at: usize) -> u64 {
    u64::from(le32(bytes, at)) | u64::from(le32(bytes, at + 4)) << 32
}

#[derive(Clone, Debug)]
pub struct Entry {
    /// Path as stored, decoded to text.
    pub name: String,
    pub is_folder: bool,
    pub method: u16,
    pub crc: u32,
    pub compressed_size: u64,
    /// Size the archive claims. The real size is only known after reading.
    pub size: u64,
    /// Last change in the packed DOS format, copied as it is so no time zone conversion can shift it.
    pub time: u32,
    pub encrypted: bool,
    offset: u64,
}
pub enum OpenError {
    TooManyEntries,
    Damaged,
}
pub struct Archive<'a> {
    source: &'a dyn Source,
    pub entries: Vec<Entry>,
    pub comment: String,
}

const NO_HEADER: &str = "The file is damaged (its header is missing).";
const CUT_OFF: &str = "The file is damaged (it is cut off).";

impl<'a> Archive<'a> {
    /// Reads the directory of an archive. `max_entries` is checked before the directory itself is read.
    pub fn open(source: &'a dyn Source, max_entries: usize) -> Result<Self, OpenError> {
        let read = |start: u64, end: u64| source.range(start, end).map_err(|_| OpenError::Damaged);
        let tail_start = source.size().saturating_sub(65557);
        let tail = read(tail_start, source.size())?;
        let is_end = |at: usize| at + 22 <= tail.len() && at + 22 + usize::from(le16(&tail, at + 20)) <= tail.len();
        let end = memmem::rfind_iter(&tail, &END.to_le_bytes()).find(|at| is_end(*at)).ok_or(OpenError::Damaged)?;
        let (mut count, mut size, mut offset) = (u64::from(le16(&tail, end + 10)), u64::from(le32(&tail, end + 12)), u64::from(le32(&tail, end + 16)));
        let mut directory_end = tail_start + end as u64;
        if end >= 20 && le32(&tail, end - 20) == LOCATOR64 {
            let at = le64(&tail, end - 12);
            let record = read(at, at.saturating_add(56))?;
            if record.len() < 56 || le32(&record, 0) != END64 {
                return Err(OpenError::Damaged);
            }
            (count, size, offset) = (le64(&record, 32), le64(&record, 40), le64(&record, 48));
            directory_end = at;
        }
        if count > max_entries as u64 {
            return Err(OpenError::TooManyEntries);
        }
        // Self-extracting archives put a program in front, which shifts every recorded position by the same amount.
        let shift = directory_end.checked_sub(size).and_then(|start| start.checked_sub(offset)).ok_or(OpenError::Damaged)?;
        let directory = read(offset + shift, directory_end)?;
        let mut entries = Vec::with_capacity(count as usize);
        let mut at = 0;
        while (entries.len() as u64) < count {
            if at + 46 > directory.len() || le32(&directory, at) != CENTRAL {
                return Err(OpenError::Damaged);
            }
            let (name_end, extra_end) = (at + 46 + usize::from(le16(&directory, at + 28)), at + 46 + usize::from(le16(&directory, at + 28)) + usize::from(le16(&directory, at + 30)));
            let next = extra_end + usize::from(le16(&directory, at + 32));
            if next > directory.len() {
                return Err(OpenError::Damaged);
            }
            let name_bytes = &directory[at + 46..name_end];
            let mut name = decode_name(name_bytes);
            let (mut compressed_size, mut entry_size, mut local) = (u64::from(le32(&directory, at + 20)), u64::from(le32(&directory, at + 24)), u64::from(le32(&directory, at + 42)));
            let mut extra = name_end;
            while extra + 4 <= extra_end {
                let (id, length, body) = (le16(&directory, extra), usize::from(le16(&directory, extra + 2)), extra + 4);
                if body + length > directory.len() {
                    break;
                }
                if id == 0x0001 {
                    let mut field = body;
                    for value in [&mut entry_size, &mut compressed_size, &mut local] {
                        if *value == u64::from(UNSET32) && field + 8 <= body + length {
                            *value = le64(&directory, field);
                            field += 8;
                        }
                    }
                }
                // Info-ZIP Unicode path: the correct name next to one in a local code page.
                if id == 0x7075 && length > 5 && le32(&directory, body + 1) == crc32(name_bytes) {
                    name = decode_name(&directory[body + 5..body + length]);
                }
                extra = body + length;
            }
            entries.push(Entry {
                is_folder: name.ends_with(['/', '\\']) || (le32(&directory, at + 38) & 0x10 != 0 && entry_size == 0),
                name,
                method: le16(&directory, at + 10),
                crc: le32(&directory, at + 16),
                compressed_size,
                size: entry_size,
                time: le32(&directory, at + 12),
                encrypted: le16(&directory, at + 8) & 1 != 0,
                offset: local.saturating_add(shift),
            });
            at = next;
        }
        let comment = decode_name(slice(&tail, end + 22, end + 22 + usize::from(le16(&tail, end + 20))));
        Ok(Archive { source, entries, comment })
    }

    /// Reads the start of an entry: at least 64 bytes of what it stores, and all of it when that fits in `limit`.
    pub fn load(&self, entry: &Entry, limit: u64) -> Result<Stored, String> {
        // Names and extra fields in front of the data are usually short, so one read is enough.
        const GUESS: u64 = 30 + 512;
        let wanted = if entry.compressed_size <= limit { entry.compressed_size } else { 1024 };
        let mut bytes = self.source.range(entry.offset, entry.offset.saturating_add(GUESS + wanted)).map_err(|_| CUT_OFF)?;
        if bytes.len() < 30 || le32(&bytes, 0) != LOCAL {
            return Err(NO_HEADER.into());
        }
        let header = 30 + usize::from(le16(&bytes, 26)) + usize::from(le16(&bytes, 28));
        let start = entry.offset + header as u64;
        if start.checked_add(entry.compressed_size).is_none_or(|end| end > self.source.size()) {
            return Err(CUT_OFF.into());
        }
        if bytes.len() < header + wanted as usize {
            bytes = self.source.range(start, start + wanted).map_err(|_| CUT_OFF)?;
        } else {
            bytes.truncate(header + wanted as usize);
            bytes.drain(..header);
        }
        Ok(Stored { bytes, start, complete: wanted == entry.compressed_size })
    }
    /// The stored bytes of an entry as a source of their own, for archives inside archives.
    pub fn part(&self, entry: &Entry, stored: &Stored) -> impl Source + '_ {
        Part { source: self.source, start: stored.start, size: entry.compressed_size }
    }
}
/// The bytes of an entry as they are stored, possibly compressed.
pub struct Stored {
    pub bytes: Vec<u8>,
    start: u64,
    /// False when only the first bytes were read, because the entry is large.
    pub complete: bool,
}
impl Stored {
    /// The first bytes of the unpacked file, enough to recognise its type. Empty when it cannot be unpacked that far.
    pub fn peek(&self, method: u16) -> Vec<u8> {
        match method {
            STORE => slice(&self.bytes, 0, 64).to_vec(),
            DEFLATE => {
                let mut head = Vec::with_capacity(16384);
                // The data is cut off here, so it may end too early. Browsers return nothing when it is damaged.
                match Decompress::new(false).decompress_vec(slice(&self.bytes, 0, 1024), &mut head, FlushDecompress::None) {
                    Ok(_) => head,
                    Err(_) => Vec::new(),
                }
            }
            _ => Vec::new(),
        }
    }
    /// Unpacks an entry that was loaded completely. `count` receives the size of every piece as it arrives and fails when a
    /// limit is passed: sizes in the directory can be forged, so a decompression bomb is stopped by what it produces and
    /// not by what it claims.
    pub fn unpack<E: From<&'static str>>(&self, entry: &Entry, mut count: impl FnMut(u64) -> Result<(), E>) -> Result<Vec<u8>, E> {
        let changed = "The file is damaged (its checksum does not match).";
        if entry.method == STORE {
            count(entry.compressed_size)?;
            return if crc32(&self.bytes) == entry.crc { Ok(self.bytes.clone()) } else { Err(changed.into()) };
        }
        if entry.method != DEFLATE {
            return Err("The file uses a compression method this app does not support.".into());
        }
        const PIECE: usize = 256 * 1024;
        const DAMAGED: &str = "The file is damaged (it cannot be unpacked).";
        // The claimed size saves moving the data while it grows, but it is not trusted with more than 64 MB.
        let mut out = Vec::with_capacity((entry.size as usize).min(64 << 20) + 1);
        let mut decoder = Decompress::new(false);
        loop {
            out.reserve(PIECE);
            let (read, written) = (decoder.total_in(), decoder.total_out());
            let status = decoder.decompress_vec(&self.bytes[read as usize..], &mut out, FlushDecompress::None).map_err(|_| DAMAGED)?;
            count(decoder.total_out() - written)?;
            match status {
                Status::StreamEnd => break,
                // Nothing left to read although the data has not ended: it is cut off.
                _ if (decoder.total_in(), decoder.total_out()) == (read, written) => return Err(DAMAGED.into()),
                _ => {}
            }
        }
        if crc32(&out) == entry.crc { Ok(out) } else { Err(changed.into()) }
    }
}

/// Writes an archive from start to end. Everything new is stored as given, so photos are not compressed twice.
pub struct ZipWriter<W: Write> {
    out: W,
    directory: Vec<u8>,
    size: u64,
    count: u16,
}
const TOO_LARGE: &str = "The archive is too large to write.";
fn write_error(error: io::Error) -> String {
    if error.kind() == io::ErrorKind::StorageFull { "The disk is full.".into() } else { format!("The archive could not be written ({error}).") }
}
impl<W: Write> ZipWriter<W> {
    pub fn new(out: W) -> Self {
        ZipWriter { out, directory: Vec::new(), size: 0, count: 0 }
    }
    fn header(&mut self, name: &str, time: u32, method: u16, crc: u32, compressed_size: u64, size: u64) -> Result<(), String> {
        let narrow = |value: u64| u32::try_from(value).map_err(|_| TOO_LARGE);
        let (compressed, unpacked, offset, length) = (narrow(compressed_size)?, narrow(size)?, narrow(self.size)?, u16::try_from(name.len()).map_err(|_| "A file name is too long.")?);
        if self.size + compressed_size > u64::from(UNSET32) || self.count == u16::MAX {
            return Err(TOO_LARGE.into());
        }
        let mut shared = Vec::with_capacity(24);
        for value in [20, UTF8_FLAG, method] {
            shared.extend(value.to_le_bytes());
        }
        for value in [time, crc, compressed, unpacked] {
            shared.extend(value.to_le_bytes());
        }
        shared.extend(length.to_le_bytes());
        let local = [&LOCAL.to_le_bytes()[..], &shared, &[0, 0], name.as_bytes()].concat();
        self.out.write_all(&local).map_err(write_error)?;
        let folder: u32 = if name.ends_with('/') { 0x10 } else { 0 };
        // Extra field, comment, disk number and internal attributes are all empty.
        for part in [&CENTRAL.to_le_bytes()[..], &20u16.to_le_bytes(), &shared, &[0; 8], &folder.to_le_bytes(), &offset.to_le_bytes(), name.as_bytes()] {
            self.directory.extend(part);
        }
        self.size += local.len() as u64 + compressed_size;
        self.count += 1;
        Ok(())
    }
    pub fn folder(&mut self, name: &str, time: u32) -> Result<(), String> {
        self.header(&format!("{}/", name.trim_end_matches('/')), time, STORE, 0, 0, 0)
    }
    /// Adds new content.
    pub fn add(&mut self, name: &str, data: &[u8], crc: u32, time: u32) -> Result<(), String> {
        self.header(name, time, STORE, crc, data.len() as u64, data.len() as u64)?;
        self.out.write_all(data).map_err(write_error)
    }
    /// Copies an entry of another archive without unpacking it.
    pub fn copy(&mut self, name: &str, archive: &Archive, entry: &Entry, stored: &Stored) -> Result<(), String> {
        self.header(name, entry.time, entry.method, entry.crc, entry.compressed_size, entry.size)?;
        if stored.complete {
            return self.out.write_all(&stored.bytes).map_err(write_error);
        }
        const PIECE: u64 = 4 << 20;
        let end = stored.start + entry.compressed_size;
        for from in (stored.start..end).step_by(PIECE as usize) {
            let piece = archive.source.range(from, end.min(from + PIECE)).map_err(|_| CUT_OFF)?;
            self.out.write_all(&piece).map_err(write_error)?;
        }
        Ok(())
    }
    /// Writes the directory. Returns the output and the size of the archive.
    pub fn finish(mut self) -> Result<(W, u64), String> {
        let count = self.count.to_le_bytes();
        let (length, offset) = (u32::try_from(self.directory.len()).map_err(|_| TOO_LARGE)?, u32::try_from(self.size).map_err(|_| TOO_LARGE)?);
        let end = [&END.to_le_bytes()[..], &[0; 4], &count, &count, &length.to_le_bytes(), &offset.to_le_bytes(), &[0, 0]].concat();
        self.out.write_all(&self.directory).and_then(|()| self.out.write_all(&end)).and_then(|()| self.out.flush()).map_err(write_error)?;
        Ok((self.out, self.size + self.directory.len() as u64 + end.len() as u64))
    }
}
