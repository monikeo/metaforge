//! Reads and rewrites EXIF blocks (TIFF structure) without interpreting them more than an edit needs.
//!
//! Every entry is kept as raw bytes, so tags this app does not know survive an edit, and the byte order stays as the camera
//! wrote it. Each count and offset is checked against the block size first: a forged count is skipped.

use std::borrow::Cow;

use crate::tables::{EXIF_TYPES, GPS_TYPES, IMAGE_TYPES, INTEROP_TYPES};
use crate::text::{at, be16, be32, le16, le32};

pub const ASCII: u16 = 2;
pub const SHORT: u16 = 3;
const LONG: u16 = 4;

#[derive(Clone, Debug)]
pub struct Entry<'a> {
    pub kind: u16,
    pub count: u32,
    pub bytes: Cow<'a, [u8]>,
    /// Position in the source block, for values stored outside the directory.
    offset: Option<usize>,
}
impl Entry<'_> {
    pub fn text(mut bytes: Vec<u8>) -> Self {
        if bytes.last() != Some(&0) {
            bytes.push(0);
        }
        Entry { kind: ASCII, count: bytes.len() as u32, bytes: bytes.into(), offset: None }
    }
    pub fn bytes(bytes: Vec<u8>) -> Self {
        Entry { kind: 1, count: bytes.len() as u32, bytes: bytes.into(), offset: None }
    }
    pub fn short(value: u16, little: bool) -> Self {
        Entry { kind: SHORT, count: 1, bytes: if little { value.to_le_bytes() } else { value.to_be_bytes() }.to_vec().into(), offset: None }
    }
    fn long(value: usize, little: bool) -> Self {
        let value = value as u32;
        Entry { kind: LONG, count: 1, bytes: if little { value.to_le_bytes() } else { value.to_be_bytes() }.to_vec().into(), offset: None }
    }
}

/// A directory. Entries keep the order in which they were read or added.
#[derive(Clone, Debug, Default)]
pub struct Directory<'a>(Vec<(u16, Entry<'a>)>);
impl<'a> Directory<'a> {
    pub fn get(&self, tag: u16) -> Option<&Entry<'a>> {
        self.0.iter().find(|(other, _)| *other == tag).map(|(_, entry)| entry)
    }
    pub fn has(&self, tag: u16) -> bool {
        self.get(tag).is_some()
    }
    pub fn set(&mut self, tag: u16, entry: Entry<'a>) {
        match self.0.iter_mut().find(|(other, _)| *other == tag) {
            Some((_, slot)) => *slot = entry,
            None => self.0.push((tag, entry)),
        }
    }
    pub fn remove(&mut self, tag: u16) {
        self.0.retain(|(other, _)| *other != tag);
    }
    pub fn clear(&mut self) {
        self.0.clear();
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ifd {
    Main = 0,
    Exif = 1,
    Gps = 2,
    Interop = 3,
    Thumbnail = 4,
}
impl Ifd {
    fn known_types(self) -> &'static [(u16, u16)] {
        match self {
            Ifd::Main | Ifd::Thumbnail => IMAGE_TYPES,
            Ifd::Exif => EXIF_TYPES,
            Ifd::Gps => GPS_TYPES,
            Ifd::Interop => INTEROP_TYPES,
        }
    }
    /// The value type of a tag, or None for tags this app cannot name.
    pub fn type_of(self, tag: u16) -> Option<u16> {
        let types = self.known_types();
        types.binary_search_by_key(&tag, |(other, _)| *other).ok().map(|index| types[index].1)
    }
}
const IFDS: [Ifd; 5] = [Ifd::Main, Ifd::Exif, Ifd::Gps, Ifd::Interop, Ifd::Thumbnail];

#[derive(Clone, Debug, Default)]
pub struct Exif<'a> {
    pub little: bool,
    directories: [Directory<'a>; 5],
    thumbnail: Option<&'a [u8]>,
    /// True when entries were skipped because they point outside the block or have an unknown type.
    pub damaged: bool,
}

/// Bytes per value for each TIFF type.
pub fn type_size(kind: usize) -> Option<usize> {
    [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4].get(kind).copied().filter(|size| *size > 0)
}
const POINTER_EXIF: u16 = 0x8769;
const POINTER_GPS: u16 = 0x8825;
const POINTER_INTEROP: u16 = 0xa005;
const THUMBNAIL_OFFSET: u16 = 0x0201;
const THUMBNAIL_LENGTH: u16 = 0x0202;
/// Directory and strip offsets that would point nowhere once the block is rebuilt. They only occur in raw and TIFF files.
const UNSUPPORTED_POINTERS: [u16; 3] = [0x014a, 0x0111, 0x0144];
const MAKER_NOTE: u16 = 0x927c;
const MAX_ENTRIES: usize = 1000;

/// The TIFF block without the "Exif\0\0" prefix that JPEG (and some PNG and WebP writers) put in front of it.
pub fn tiff_block(data: &[u8]) -> &[u8] {
    data.strip_prefix(b"Exif\0\0").unwrap_or(data)
}
fn even(value: usize) -> usize {
    value + value % 2
}

impl<'a> Exif<'a> {
    pub fn read(data: &'a [u8]) -> Result<Self, String> {
        let block = tiff_block(data);
        let mut exif = Exif { little: block.starts_with(b"II"), ..Default::default() };
        if block.len() < 8 || (!exif.little && !block.starts_with(b"MM")) {
            return Err("The EXIF block is damaged.".into());
        }
        let first = exif.read_directory(block, exif.long(block, 4), Ifd::Main);
        exif.follow(block, Ifd::Main, POINTER_EXIF, Ifd::Exif);
        exif.follow(block, Ifd::Main, POINTER_GPS, Ifd::Gps);
        exif.follow(block, Ifd::Exif, POINTER_INTEROP, Ifd::Interop);
        for tag in UNSUPPORTED_POINTERS {
            exif.directories[0].remove(tag);
        }
        if first != 0 {
            exif.read_directory(block, first, Ifd::Thumbnail);
            let number = |tag| exif.number(Ifd::Thumbnail, tag);
            if let (Some(offset), Some(length)) = (number(THUMBNAIL_OFFSET), number(THUMBNAIL_LENGTH)) {
                exif.thumbnail = block.get(offset..offset + length).filter(|thumbnail| !thumbnail.is_empty());
            }
            // Uncompressed thumbnails use strips; without a JPEG thumbnail the directory describes nothing that is kept.
            if exif.thumbnail.is_none() {
                exif.directories[Ifd::Thumbnail as usize].clear();
            }
        }
        Ok(exif)
    }
    fn short(&self, block: &[u8], index: usize) -> usize {
        if self.little { le16(block, index) } else { be16(block, index) }
    }
    fn long(&self, block: &[u8], index: usize) -> usize {
        if self.little { le32(block, index) } else { be32(block, index) }
    }
    /// Reads a directory and returns the position of the next one.
    fn read_directory(&mut self, block: &'a [u8], offset: usize, target: Ifd) -> usize {
        let count = self.short(block, offset);
        if offset < 8 || offset + 2 > block.len() || count > MAX_ENTRIES || offset + 2 + count * 12 > block.len() {
            self.damaged = true;
            return 0;
        }
        for index in 0..count {
            let entry = offset + 2 + index * 12;
            let (tag, kind, values) = (self.short(block, entry) as u16, self.short(block, entry + 2), self.long(block, entry + 4));
            let Some(width) = type_size(kind) else {
                self.damaged = true;
                continue;
            };
            let size = width * values;
            if size == 0 {
                continue;
            }
            let position = if size <= 4 { entry + 8 } else { self.long(block, entry + 8) };
            let Some(bytes) = position.checked_add(size).and_then(|end| block.get(position..end)) else {
                self.damaged = true;
                continue;
            };
            let directory = &mut self.directories[target as usize];
            if !directory.has(tag) {
                directory.0.push((tag, Entry { kind: kind as u16, count: values as u32, bytes: bytes.into(), offset: (size > 4).then_some(position) }));
            }
        }
        let next = offset + 2 + count * 12;
        if next + 4 <= block.len() { self.long(block, next) } else { 0 }
    }
    fn follow(&mut self, block: &'a [u8], source: Ifd, tag: u16, target: Ifd) {
        let pointer = self.number(source, tag);
        self.directories[source as usize].remove(tag);
        if let Some(pointer) = pointer {
            self.read_directory(block, pointer, target);
        }
    }
    /// The first value of an integer entry.
    pub fn number(&self, ifd: Ifd, tag: u16) -> Option<usize> {
        let entry = self.directory(ifd).get(tag)?;
        match entry.kind {
            1 | 7 => Some(usize::from(at(&entry.bytes, 0))),
            SHORT => Some(self.short(&entry.bytes, 0)),
            LONG | 13 => Some(self.long(&entry.bytes, 0)),
            _ => None,
        }
    }
    pub fn directory(&self, ifd: Ifd) -> &Directory<'a> {
        &self.directories[ifd as usize]
    }
    pub fn directory_mut(&mut self, ifd: Ifd) -> &mut Directory<'a> {
        &mut self.directories[ifd as usize]
    }
    pub fn is_empty(&self) -> bool {
        self.thumbnail.is_none() && self.directories.iter().all(Directory::is_empty)
    }
    /// Clears the GPS directory and the places that can repeat it: MakerNotes, the embedded thumbnail, and tags this app
    /// cannot name.
    pub fn clear_location(&mut self) {
        self.directory_mut(Ifd::Gps).clear();
        self.directory_mut(Ifd::Thumbnail).clear();
        self.thumbnail = None;
        self.directory_mut(Ifd::Exif).remove(MAKER_NOTE);
        for ifd in IFDS {
            self.directory_mut(ifd).0.retain(|(tag, _)| ifd.type_of(*tag).is_some());
        }
    }

    /// Writes the block. MakerNotes hold offsets relative to the start of the original block, so they go back to their
    /// original position when it is still free; other applications can then keep reading lens and focus data after an edit.
    pub fn write(&self) -> Vec<u8> {
        let little = self.little;
        let [mut main, mut detail, gps, interop, mut first] = self.directories.clone();
        let (has_detail, has_gps, has_interop) = (!detail.is_empty() || !interop.is_empty(), !gps.is_empty(), !interop.is_empty());
        let thumbnail = self.thumbnail.filter(|_| !first.is_empty());
        // Placeholders reserve the directory entries; their values are set once every position is known.
        if has_detail {
            main.set(POINTER_EXIF, Entry::long(0, little));
        }
        if has_gps {
            main.set(POINTER_GPS, Entry::long(0, little));
        }
        if has_interop {
            detail.set(POINTER_INTEROP, Entry::long(0, little));
        }
        if let Some(thumbnail) = thumbnail {
            first.set(THUMBNAIL_OFFSET, Entry::long(0, little));
            first.set(THUMBNAIL_LENGTH, Entry::long(thumbnail.len(), little));
        }
        let note = detail.get(MAKER_NOTE).filter(|note| note.bytes.len() > 4).and_then(|note| note.offset.map(|from| (from, even(from + note.bytes.len()))));
        let (mut cursor, mut limit) = (8, 8);
        let mut allocate = |size: usize| {
            // A block that would overlap the reserved MakerNote position continues after it.
            if let Some((from, to)) = note
                && cursor < to
                && cursor + size > from
            {
                cursor = to;
            }
            let position = cursor;
            cursor = even(cursor + size);
            limit = limit.max(cursor);
            position
        };
        let mut directories = [main, detail, gps, interop, first];
        let present = [true, has_detail, has_gps, has_interop, thumbnail.is_some()];
        let mut positions = [0; 5];
        for ifd in 0..5 {
            if present[ifd] {
                positions[ifd] = allocate(6 + directories[ifd].0.len() * 12);
            }
        }
        let note = note.filter(|(from, to)| *from >= 8 && (0..5).all(|ifd| !present[ifd] || positions[ifd] >= *to || positions[ifd] + 6 + directories[ifd].0.len() * 12 <= *from));
        let mut values: [Vec<Option<usize>>; 5] = Default::default();
        for ifd in 0..5 {
            if present[ifd] {
                values[ifd] = directories[ifd].0.iter().map(|(tag, entry)| {
                    let kept = note.filter(|_| ifd == Ifd::Exif as usize && *tag == MAKER_NOTE).map(|(from, _)| from);
                    (entry.bytes.len() > 4).then(|| kept.unwrap_or_else(|| allocate(entry.bytes.len())))
                }).collect();
            }
        }
        let thumbnail_position = thumbnail.map_or(0, |thumbnail| allocate(thumbnail.len()));
        if let Some((_, to)) = note {
            limit = limit.max(to);
        }
        if has_detail {
            directories[0].set(POINTER_EXIF, Entry::long(positions[1], little));
        }
        if has_gps {
            directories[0].set(POINTER_GPS, Entry::long(positions[2], little));
        }
        if has_interop {
            directories[1].set(POINTER_INTEROP, Entry::long(positions[3], little));
        }
        if thumbnail.is_some() {
            directories[4].set(THUMBNAIL_OFFSET, Entry::long(thumbnail_position, little));
        }

        let mut out = vec![0; limit];
        let short = |out: &mut Vec<u8>, at: usize, value: u16| out[at..at + 2].copy_from_slice(&if little { value.to_le_bytes() } else { value.to_be_bytes() });
        let long = |out: &mut Vec<u8>, at: usize, value: u32| out[at..at + 4].copy_from_slice(&if little { value.to_le_bytes() } else { value.to_be_bytes() });
        out[..2].copy_from_slice(if little { b"II" } else { b"MM" });
        short(&mut out, 2, 42);
        long(&mut out, 4, positions[0] as u32);
        for ifd in (0..5).filter(|ifd| present[*ifd]) {
            let (start, entries) = (positions[ifd], &directories[ifd].0);
            short(&mut out, start, entries.len() as u16);
            let mut order: Vec<usize> = (0..entries.len()).collect();
            order.sort_by_key(|index| entries[*index].0);
            for (index, source) in order.into_iter().enumerate() {
                let (record, (tag, entry)) = (start + 2 + index * 12, &entries[source]);
                short(&mut out, record, *tag);
                short(&mut out, record + 2, entry.kind);
                long(&mut out, record + 4, entry.count);
                let position = match values[ifd][source] {
                    Some(position) => {
                        long(&mut out, record + 8, position as u32);
                        position
                    }
                    None => record + 8,
                };
                out[position..position + entry.bytes.len()].copy_from_slice(&entry.bytes);
            }
            let next = if ifd == 0 && thumbnail.is_some() { positions[4] } else { 0 };
            long(&mut out, start + 2 + entries.len() * 12, next as u32);
        }
        if let Some(thumbnail) = thumbnail {
            out[thumbnail_position..thumbnail_position + thumbnail.len()].copy_from_slice(thumbnail);
        }
        out
    }
}
