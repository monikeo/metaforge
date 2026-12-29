//! Finds the metadata inside HEIC and AVIF files. Both keep EXIF and XMP as "items" listed in one table and located by
//! another, and an item may be split up or stored inside the header. Every size and offset is checked against the file.

use crate::text::{at, be16, be32, slice};

#[derive(Default)]
pub struct HeifMetadata {
    pub exif: Vec<Vec<u8>>,
    pub xmp: Vec<Vec<u8>>,
    pub icc: Option<Vec<u8>>,
    /// True when the file lists metadata that could not be read, so it must not be reported as clean.
    pub damaged: bool,
}

/// Real files hold a handful of metadata items. More, or larger, ones are reported as unreadable.
const MAX_ITEMS: usize = 32;
const MAX_EXTENTS: usize = 256;
const MAX_ITEM_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Exif,
    Xmp,
}

fn be64(bytes: &[u8], index: usize) -> u64 {
    (be32(bytes, index) as u64) << 32 | be32(bytes, index + 4) as u64
}
fn boxes(bytes: &[u8]) -> impl Iterator<Item = (&[u8], &[u8])> {
    let mut position = 0;
    std::iter::from_fn(move || {
        if position + 8 > bytes.len() {
            return None;
        }
        let (mut size, mut header) = (be32(bytes, position) as u64, 8);
        if size == 1 && position + 16 <= bytes.len() {
            (size, header) = (be64(bytes, position + 8), 16);
        } else if size == 0 {
            // Size zero means "up to the end of the file".
            size = (bytes.len() - position) as u64;
        }
        if size < header || size > (bytes.len() - position) as u64 {
            position = bytes.len();
            return None;
        }
        let (start, end) = (position, position + size as usize);
        position = end;
        Some((&bytes[start + 4..start + 8], &bytes[start + header as usize..end]))
    })
}
fn child<'a>(bytes: Option<&'a [u8]>, kind: &[u8]) -> Option<&'a [u8]> {
    boxes(bytes?).find(|(other, _)| *other == kind).map(|(_, data)| data)
}

/// Reads fields one after another, and fails at the end of the data.
struct Cursor<'a> {
    bytes: &'a [u8],
    at: usize,
}
impl Cursor<'_> {
    fn uint(&mut self, size: usize) -> Option<u64> {
        let from = self.at;
        self.at += size;
        if size != 0 && self.at > self.bytes.len() {
            return None;
        }
        match size {
            0 => Some(0),
            2 => Some(be16(self.bytes, from) as u64),
            4 => Some(be32(self.bytes, from) as u64),
            8 => Some(be64(self.bytes, from)),
            _ => None,
        }
    }
}

/// The items that hold metadata, by item number.
fn metadata_items(table: &[u8]) -> Option<Vec<(u64, Kind)>> {
    let mut items: Vec<(u64, Kind)> = Vec::new();
    for (kind, data) in boxes(slice(table, if at(table, 0) != 0 { 8 } else { 6 }, table.len())) {
        if kind != b"infe" || data.first().is_some_and(|version| *version < 2) {
            continue;
        }
        let size = if at(data, 0) == 2 { 2 } else { 4 };
        let id = Cursor { bytes: data, at: 4 }.uint(size)?;
        let name = 4 + size + 2;
        let found = match slice(data, name, name + 4) {
            b"Exif" => Kind::Exif,
            // "mime" items name their content type after a free-text item name.
            b"mime" if slice(data, name + 4, name + 600).split(|byte| *byte == 0).nth(1) == Some(b"application/rdf+xml") => Kind::Xmp,
            _ => continue,
        };
        match items.iter_mut().find(|(other, _)| *other == id) {
            Some((_, slot)) => *slot = found,
            None => items.push((id, found)),
        }
    }
    Some(items)
}

/// Collects the parts of the wanted items. The parts of all other items are skipped without being read.
fn locate_items(table: &[u8], wanted: &[(u64, Kind)], file: &[u8], header: Option<&[u8]>) -> Option<Vec<(u64, Option<Vec<u8>>)>> {
    let mut found: Vec<(u64, Option<Vec<u8>>)> = Vec::new();
    let version = at(table, 0);
    let size = |byte: usize, high: bool| usize::from(if high { at(table, byte) >> 4 } else { at(table, byte) & 15 });
    let (offset_size, length_size, base_size, index_size, id_size) = (size(4, true), size(4, false), size(5, true), if version != 0 { size(5, false) } else { 0 }, if version == 2 { 4 } else { 2 });
    let mut cursor = Cursor { bytes: table, at: 6 };
    let mut left = cursor.uint(id_size)?;
    while left > 0 && found.len() < wanted.len() {
        left -= 1;
        let id = cursor.uint(id_size)?;
        let method = if version != 0 { cursor.uint(2)? & 15 } else { 0 };
        cursor.uint(2)?;
        let base = cursor.uint(base_size)?;
        let count = cursor.uint(2)? as usize;
        let next = cursor.at + count * (index_size + offset_size + length_size);
        if wanted.iter().any(|(other, _)| *other == id) && !found.iter().any(|(other, _)| *other == id) {
            let source = match method {
                0 => Some(file),
                1 => header,
                _ => None,
            };
            let mut data = source.filter(|_| count > 0 && count <= MAX_EXTENTS).map(|_| Vec::new());
            for _ in 0..count {
                let (Some(source), Some(parts)) = (source, &mut data) else { break };
                cursor.uint(index_size)?;
                let start = base.checked_add(cursor.uint(offset_size)?)?;
                let length = match cursor.uint(length_size)? {
                    0 => (source.len() as u64).saturating_sub(start),
                    length => length,
                };
                let end = start.checked_add(length)?;
                if length == 0 || end > source.len() as u64 || parts.len() as u64 + length > MAX_ITEM_BYTES {
                    data = None;
                } else {
                    parts.extend_from_slice(&source[start as usize..end as usize]);
                }
            }
            found.push((id, data));
        }
        cursor.at = next;
    }
    Some(found)
}

/// EXIF items start with the distance to the TIFF header. Some writers leave the distance out or count it differently.
fn exif_block(item: &[u8]) -> Option<&[u8]> {
    if item.len() <= 8 {
        return None;
    }
    let start = [4 + be32(item, 0), 4, 10, 0, 6].into_iter().find(|start| start + 8 <= item.len() && matches!(&item[*start..start + 2], b"II" | b"MM"))?;
    Some(&item[start..])
}

pub fn heif_metadata(bytes: &[u8]) -> HeifMetadata {
    let mut result = HeifMetadata::default();
    // The version field comes before the boxes inside "meta".
    let meta = child(Some(bytes), b"meta").map(|meta| slice(meta, 4, meta.len()));
    // "prof" and "rICC" carry a colour profile. The other kinds only name a colour space.
    if let Some(properties) = child(child(meta, b"iprp"), b"ipco") {
        result.icc = boxes(properties).find(|(kind, data)| *kind == b"colr" && matches!(slice(data, 0, 4), b"prof" | b"rICC")).map(|(_, data)| data[4..].to_vec());
    }
    let Some(items) = child(meta, b"iinf") else { return result };
    let Some(wanted) = metadata_items(items) else {
        result.damaged = true;
        return result;
    };
    if wanted.is_empty() {
        return result;
    }
    let locations = child(meta, b"iloc").filter(|_| wanted.len() <= MAX_ITEMS);
    let Some(found) = locations.and_then(|locations| locate_items(locations, &wanted, bytes, child(meta, b"idat"))) else {
        result.damaged = true;
        return result;
    };
    for (id, kind) in wanted {
        let item = found.iter().find(|(other, _)| *other == id).and_then(|(_, data)| data.as_deref());
        match (kind, if kind == Kind::Exif { item.and_then(exif_block) } else { item }) {
            (Kind::Exif, Some(data)) => result.exif.push(data.to_vec()),
            (Kind::Xmp, Some(data)) => result.xmp.push(data.to_vec()),
            _ => result.damaged = true,
        }
    }
    result
}
