//! JPEG segments: reading them, and rewriting them while the compressed image is passed through.

use std::borrow::Cow;

use memchr::memchr;

use crate::text::{at, be16, be32, contains, latin1, slice, utf8};

pub const SOS: u8 = 0xda;
pub const EOI: u8 = 0xd9;
pub const COM: u8 = 0xfe;
pub const APP0: u8 = 0xe0;
pub const APP1: u8 = 0xe1;
pub const APP2: u8 = 0xe2;
pub const APP11: u8 = 0xeb;
pub const APP13: u8 = 0xed;
pub const APP14: u8 = 0xee;

pub const XMP_HEADER: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
const EXTENDED_XMP_HEADER: &[u8] = b"http://ns.adobe.com/xmp/extension/\0";

#[derive(Clone, Copy, Debug)]
pub struct Segment<'a> {
    pub marker: u8,
    pub data: &'a [u8],
    /// Position of the whole segment, including the marker. For a scan, `end` is after its compressed data.
    pub start: usize,
    pub end: usize,
    /// Stored after the first scan, where readers rarely look but metadata can still sit.
    pub after_scan: bool,
}
impl Segment<'_> {
    fn is(&self, marker: u8, prefix: &[u8]) -> bool {
        self.marker == marker && self.data.starts_with(prefix)
    }
    pub fn is_exif(&self) -> bool {
        self.is(APP1, b"Exif\0")
    }
    pub fn is_xmp(&self) -> bool {
        self.is(APP1, XMP_HEADER)
    }
    pub fn is_extended_xmp(&self) -> bool {
        self.is(APP1, EXTENDED_XMP_HEADER)
    }
    pub fn is_icc(&self) -> bool {
        self.is(APP2, b"ICC_PROFILE\0")
    }
    fn is_mpf(&self) -> bool {
        self.is(APP2, b"MPF\0")
    }
    /// Box instance number of a JUMBF segment.
    pub fn jumbf_instance(&self) -> Option<usize> {
        (self.marker == APP11 && self.data.len() >= 16 && self.data.starts_with(b"JP")).then(|| be16(self.data, 2))
    }
}

/// A JPEG file split into segments, following every scan of progressive files.
pub struct Jpeg<'a> {
    pub bytes: &'a [u8],
    pub segments: Vec<Segment<'a>>,
    /// Position of the end marker, and the first byte after it.
    end: Result<(usize, usize), &'static str>,
}

/// Segments that can follow a scan: tables for the next scan, the next scan itself, comments, and application data.
fn follows_scan(marker: u8) -> bool {
    matches!(marker, 0xc4 | 0xcc | 0xda..=0xdd | 0xfe | 0xe0..=0xef)
}
/// End of the compressed data that starts at `from`: the position of the next real marker.
fn scan_end(bytes: &[u8], from: usize) -> Option<usize> {
    let mut index = from;
    loop {
        index += memchr(255, bytes.get(index..)?)?;
        let next = *bytes.get(index + 1)?;
        // Stuffed zeros, restart markers and fill bytes belong to the compressed data.
        if next == EOI {
            return Some(index);
        }
        if follows_scan(next) {
            // In damaged files a marker can be chance data. A real segment ends inside the file, in front of another marker.
            let length = be16(bytes, index + 2);
            let after = index + 2 + length;
            if length >= 2 && after < bytes.len() && (next == SOS || bytes[after] == 255) {
                return Some(index);
            }
        }
        index += 1;
    }
}

impl<'a> Jpeg<'a> {
    pub fn parse(bytes: &'a [u8]) -> Self {
        let mut jpeg = Jpeg { bytes, segments: Vec::new(), end: Err("Incomplete JPEG image.") };
        let (mut offset, mut after_scan) = (2, false);
        while offset + 1 < bytes.len() {
            let start = offset;
            if bytes[offset] != 255 {
                jpeg.end = Err("Corrupt JPEG marker.");
                break;
            }
            while at(bytes, offset) == 255 {
                offset += 1;
            }
            let marker = at(bytes, offset);
            offset += 1;
            if marker == EOI {
                jpeg.end = Ok((start, offset));
                break;
            }
            let length = be16(bytes, offset);
            if length < 2 || offset + length > bytes.len() {
                jpeg.end = Err("Truncated JPEG packet.");
                break;
            }
            let data = &bytes[offset + 2..offset + length];
            let mut end = offset + length;
            if marker == SOS {
                match scan_end(bytes, end) {
                    Some(position) => end = position,
                    None => {
                        jpeg.end = Err("JPEG end marker is missing.");
                        break;
                    }
                }
            }
            jpeg.segments.push(Segment { marker, data, start, end, after_scan });
            after_scan |= marker == SOS;
            offset = end;
        }
        jpeg
    }
    /// Bytes appended after the image: secondary images, motion-photo video, or anything else.
    pub fn trailer(&self) -> &'a [u8] {
        self.end.map_or(&[], |(_, end)| &self.bytes[end..])
    }
    /// The first EXIF block in front of the image data, which is the one readers use.
    pub fn exif(&self) -> Option<&Segment<'a>> {
        self.segments.iter().find(|segment| segment.is_exif() && !segment.after_scan)
    }
    pub fn xmp(&self) -> Option<&Segment<'a>> {
        self.segments.iter().find(|segment| segment.is_xmp() && !segment.after_scan)
    }
    /// Identifier that links extended XMP to the main packet.
    pub fn extended_xmp_guid(&self) -> Option<String> {
        let segment = self.segments.iter().find(|segment| segment.is_extended_xmp() && !segment.after_scan)?;
        let guid = slice(segment.data, EXTENDED_XMP_HEADER.len(), EXTENDED_XMP_HEADER.len() + 32);
        (guid.len() == 32 && guid.iter().all(u8::is_ascii_hexdigit)).then(|| latin1(guid))
    }
    /// The XMP packets as text: the main packets, then extended XMP reassembled from its numbered chunks.
    pub fn xmp_packets(&self) -> Vec<String> {
        let mut packets = Vec::new();
        let mut extended: Vec<(&[u8], Vec<(usize, &[u8])>)> = Vec::new();
        for segment in &self.segments {
            if segment.is_xmp() {
                packets.push(utf8(&segment.data[XMP_HEADER.len()..]));
            } else if segment.is_extended_xmp() && segment.data.len() > 75 {
                // Header, GUID (32 bytes), full length (4), offset of this chunk (4), then the text.
                let from = EXTENDED_XMP_HEADER.len();
                let (guid, chunk) = (&segment.data[from..from + 32], (be32(segment.data, from + 36), &segment.data[from + 40..]));
                match extended.iter_mut().find(|(other, _)| *other == guid) {
                    Some((_, chunks)) => chunks.push(chunk),
                    None => extended.push((guid, vec![chunk])),
                }
            }
        }
        for (_, mut chunks) in extended {
            chunks.sort_by_key(|(offset, _)| *offset);
            packets.push(utf8(&chunks.iter().map(|(_, data)| *data).collect::<Vec<_>>().concat()));
        }
        packets
    }
    /// JUMBF boxes by instance number. Packets after the first one of a box repeat its header.
    pub fn jumbf_boxes(&self) -> Vec<(usize, Vec<u8>)> {
        let mut boxes: Vec<(usize, Vec<u8>)> = Vec::new();
        for segment in &self.segments {
            let Some(instance) = segment.jumbf_instance() else { continue };
            let header = if be32(segment.data, 4) <= 1 { 0 } else if be32(segment.data, 8) == 1 { 16 } else { 8 };
            let part = slice(segment.data, 8 + header, segment.data.len());
            match boxes.iter_mut().find(|(other, _)| *other == instance) {
                Some((_, data)) => data.extend_from_slice(part),
                None => boxes.push((instance, part.to_vec())),
            }
        }
        boxes
    }

    /// Rewrites the segments while the compressed image is passed through.
    ///
    /// Inserted segments follow the leading JFIF/EXIF segments, which some decoders expect first. Data after the primary
    /// image is dropped unless `secondary_images` is set and a Multi-Picture Format index describes it (Ultra HDR gain
    /// maps, camera previews). Then the images are kept and the index is updated for the new primary size.
    pub fn rewrite(&self, mut keep: impl FnMut(&Segment) -> Keep, insert: Vec<Vec<u8>>, secondary_images: bool) -> Result<Vec<u8>, String> {
        let (end_marker, end) = self.end?;
        let mut parts: Vec<Cow<[u8]>> = vec![Cow::Borrowed(&self.bytes[..2])];
        let mut pending = Some(insert);
        // Position in `parts`, start of the TIFF header inside the segment, and its position in the source file.
        let mut index: Option<(usize, usize, usize)> = None;
        for segment in &self.segments {
            let kept = if segment.marker == SOS { Keep::Yes } else { keep(segment) };
            if matches!(kept, Keep::No) || (segment.is_mpf() && index.is_some()) {
                continue;
            }
            if segment.marker != APP0 && !segment.is_exif() {
                parts.extend(pending.take().unwrap_or_default().into_iter().map(Cow::Owned));
            }
            let packet = match kept {
                Keep::Replace(packet) => Cow::Owned(packet),
                _ => Cow::Borrowed(&self.bytes[segment.start..segment.end]),
            };
            if segment.is_mpf() {
                // The TIFF header of the index follows "MPF\0".
                index = Some((parts.len(), (packet.len() + 4).saturating_sub(segment.data.len()), segment.end - segment.data.len() + 4));
            }
            parts.push(packet);
        }
        parts.extend(pending.take().unwrap_or_default().into_iter().map(Cow::Owned));
        parts.push(Cow::Borrowed(&self.bytes[end_marker..end]));
        if let Some((position, tiff, source_tiff)) = index {
            let trailing = &self.bytes[end..];
            let mut patched = parts[position].to_vec();
            let size = |parts: &[Cow<[u8]>]| parts.iter().map(|part| part.len()).sum::<usize>();
            let (primary, tiff_position) = (size(&parts), size(&parts[..position]) + tiff);
            let shift = (primary as i64 - end as i64) - (tiff_position as i64 - source_tiff as i64);
            if secondary_images && trailing.is_empty() {
                // Nothing to update: the index stays as it is.
            } else if secondary_images && patch_mpf_index(&mut patched, tiff, shift, primary as u32, self.bytes, source_tiff) {
                parts[position] = Cow::Owned(patched);
                parts.push(Cow::Borrowed(trailing));
            } else {
                // Without the images it describes, the index would point past the end of the file.
                parts.remove(position);
            }
        }
        Ok(parts.concat())
    }
}

/// What happens to a segment when a JPEG is rewritten.
pub enum Keep {
    Yes,
    No,
    Replace(Vec<u8>),
}
impl From<bool> for Keep {
    fn from(keep: bool) -> Self {
        if keep { Keep::Yes } else { Keep::No }
    }
}

pub fn packet(marker: u8, data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() > 65533 {
        return Err("Metadata exceeds the JPEG packet limit (64 KB). Shorten the tag content.".into());
    }
    let length = (data.len() + 2) as u16;
    Ok([&[255, marker][..], &length.to_be_bytes(), data].concat())
}

/// Content Credentials can repeat the camera's EXIF, including the location.
pub fn mentions_coordinates(data: &[u8]) -> bool {
    contains(data, b"atitude") || contains(data, b"ATITUDE")
}

/// What a decoder needs to show the image: tables, frames and scans, the JFIF header, the Adobe colour transform, and the
/// ICC profile. JFIF and Adobe headers are cut to their defined length, because JFIF can carry an uncompressed preview.
pub fn rendering_segment(segment: &Segment) -> Keep {
    let header = |data: &[u8]| packet(segment.marker, data).map_or(Keep::No, Keep::Replace);
    if segment.marker < APP0 {
        return Keep::Yes;
    }
    if segment.is(APP0, b"JFIF\0") {
        return if segment.data.len() <= 14 { Keep::Yes } else { header(&[&segment.data[..12], &[0, 0]].concat()) };
    }
    if segment.is(APP14, b"Adobe") {
        return if segment.data.len() <= 12 { Keep::Yes } else { header(&segment.data[..12]) };
    }
    segment.is_icc().into()
}

/// Updates a Multi-Picture Format index (CIPA DC-007) after the primary image changed size. Entry offsets are relative to the
/// TIFF header inside the index. Returns false when the index cannot be read or an entry does not point at an image.
fn patch_mpf_index(segment: &mut [u8], tiff: usize, shift: i64, primary: u32, source: &[u8], source_tiff: usize) -> bool {
    if tiff + 8 > segment.len() {
        return false;
    }
    let little = match &segment[tiff..tiff + 2] {
        b"II" => true,
        b"MM" => false,
        _ => return false,
    };
    let read16 = |segment: &[u8], at| if little { crate::text::le16(segment, at) } else { be16(segment, at) };
    let read32 = |segment: &[u8], at| if little { crate::text::le32(segment, at) } else { be32(segment, at) };
    let write32 = |segment: &mut [u8], at: usize, value: u32| segment[at..at + 4].copy_from_slice(&if little { value.to_le_bytes() } else { value.to_be_bytes() });
    let ifd = tiff + read32(segment, tiff + 4);
    if ifd + 2 > segment.len() {
        return false;
    }
    for index in 0..read16(segment, ifd) {
        let entry = ifd + 2 + index * 12;
        if entry + 12 > segment.len() {
            return false;
        }
        if read16(segment, entry) != 0xb002 {
            continue;
        }
        let (images, table) = (read32(segment, entry + 4) / 16, tiff + read32(segment, entry + 8));
        if images == 0 || table + images * 16 > segment.len() {
            return false;
        }
        for image in 0..images {
            let record = table + image * 16;
            let offset = read32(segment, record + 8);
            // The primary image has offset 0; only its size changes.
            if offset == 0 {
                write32(segment, record + 4, primary);
                continue;
            }
            let position = source_tiff + offset;
            let moved = offset as i64 + shift;
            if moved <= 0 || at(source, position) != 0xff || at(source, position + 1) != 0xd8 {
                return false;
            }
            write32(segment, record + 8, moved as u32);
        }
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progressive_scans_and_late_segments_are_found() {
        let mut bytes = vec![255, 0xd8];
        bytes.extend(packet(SOS, b"scan").unwrap());
        bytes.extend([1, 255, 0, 2, 255, 0xd0, 3]);
        bytes.extend(packet(COM, b"late").unwrap());
        bytes.extend(packet(SOS, b"next").unwrap());
        bytes.extend([4, 255, EOI, 9, 9]);
        let jpeg = Jpeg::parse(&bytes);
        assert_eq!(jpeg.segments.iter().map(|segment| (segment.marker, segment.after_scan)).collect::<Vec<_>>(), [(SOS, false), (COM, true), (SOS, true)]);
        assert_eq!(jpeg.trailer(), [9, 9]);
        assert_eq!(jpeg.rewrite(|_| Keep::Yes, Vec::new(), true).unwrap(), &bytes[..bytes.len() - 2]);
        assert!(Jpeg::parse(&bytes[..bytes.len() - 4]).rewrite(|_| Keep::Yes, Vec::new(), true).is_err());
    }
}
