//! File formats, and the chunks of PNG, WebP and GIF files.

use memchr::memchr;

use crate::jpeg::Jpeg;
use crate::text::{at, be32, contains, latin1, le32, slice, utf8};

pub const SUPPORTED_FORMATS: &str = "JPEG, PNG, WebP, AVIF, HEIC, TIFF, or GIF";
pub const PNG_XMP_KEY: &str = "XML:com.adobe.xmp";
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const MAX_PACKETS: usize = 500_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Format {
    Jpeg,
    Png,
    Webp,
    Avif,
    Heic,
    Tiff,
    Gif,
}
impl Format {
    /// The format of a file, from its first bytes. Its name does not have to be right.
    pub fn detect(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(&[255, 216]) {
            return Some(Format::Jpeg);
        }
        if bytes.starts_with(PNG_SIGNATURE) {
            return Some(Format::Png);
        }
        if bytes.starts_with(b"RIFF") && slice(bytes, 8, 12) == b"WEBP" {
            return Some(Format::Webp);
        }
        if slice(bytes, 4, 8) == b"ftyp" {
            let brands = slice(bytes, 8, 40);
            let any = |names: &[&[u8]]| names.iter().any(|name| contains(brands, name));
            if any(&[b"avif", b"avis"]) {
                return Some(Format::Avif);
            }
            if any(&[b"heic", b"heix", b"hevc", b"hevx", b"mif1", b"msf1"]) {
                return Some(Format::Heic);
            }
        }
        if bytes.starts_with(&[73, 73, 42]) || (bytes.starts_with(b"MM") && at(bytes, 3) == 42) {
            return Some(Format::Tiff);
        }
        (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")).then_some(Format::Gif)
    }
    pub fn mime(self) -> &'static str {
        match self {
            Format::Jpeg => "image/jpeg",
            Format::Png => "image/png",
            Format::Webp => "image/webp",
            Format::Avif => "image/avif",
            Format::Heic => "image/heic",
            Format::Tiff => "image/tiff",
            Format::Gif => "image/gif",
        }
    }
    pub fn extension(self) -> &'static str {
        match self {
            Format::Jpeg => "jpg",
            Format::Png => "png",
            Format::Webp => "webp",
            Format::Avif => "avif",
            Format::Heic => "heic",
            Format::Tiff => "tiff",
            Format::Gif => "gif",
        }
    }
    /// Metadata can be changed inside the file.
    pub fn is_editable(self) -> bool {
        matches!(self, Format::Jpeg | Format::Png | Format::Webp)
    }
}

/// An image file, split into the parts its format is made of.
pub enum Image<'a> {
    Jpeg(Jpeg<'a>),
    /// PNG and WebP.
    Chunks(Chunks<'a>),
    Other { bytes: &'a [u8], format: Format },
}
impl<'a> Image<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, String> {
        Ok(match Format::detect(bytes).ok_or_else(|| format!("Unsupported or corrupt image header. Use {SUPPORTED_FORMATS}."))? {
            Format::Jpeg => Image::Jpeg(Jpeg::parse(bytes)),
            format @ (Format::Png | Format::Webp) => Image::Chunks(Chunks::parse(bytes, format)?),
            format => Image::Other { bytes, format },
        })
    }
    pub fn format(&self) -> Format {
        match self {
            Image::Jpeg(_) => Format::Jpeg,
            Image::Chunks(chunks) => chunks.format,
            Image::Other { format, .. } => *format,
        }
    }
    pub fn bytes(&self) -> &'a [u8] {
        match self {
            Image::Jpeg(jpeg) => jpeg.bytes,
            Image::Chunks(chunks) => chunks.bytes,
            Image::Other { bytes, .. } => bytes,
        }
    }
    /// The EXIF payload exactly as stored in the container.
    pub fn exif(&self) -> Option<&'a [u8]> {
        match self {
            Image::Jpeg(jpeg) => jpeg.exif().map(|segment| segment.data),
            Image::Chunks(chunks) => chunks.packets.iter().find(|packet| packet.is_exif()).map(|packet| packet.data),
            Image::Other { .. } => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Packet<'a> {
    pub kind: [u8; 4],
    pub data: &'a [u8],
    /// The complete chunk as stored.
    pub packet: &'a [u8],
}
impl Packet<'_> {
    pub fn is_exif(&self) -> bool {
        matches!(&self.kind, b"eXIf" | b"EXIF")
    }
    pub fn is_text(&self) -> bool {
        matches!(&self.kind, b"tEXt" | b"zTXt" | b"iTXt")
    }
    pub fn is_c2pa(&self) -> bool {
        matches!(&self.kind, b"caBX" | b"C2PA")
    }
    /// An XMP packet of a PNG or WebP file.
    pub fn is_xmp(&self) -> bool {
        &self.kind == b"XMP " || (self.is_text() && self.text_key() == PNG_XMP_KEY)
    }
    /// A lowercase first letter marks PNG chunks a viewer can ignore.
    pub fn is_optional(&self) -> bool {
        self.kind[0].is_ascii_lowercase()
    }
    /// Keyword of a PNG text chunk, or an empty text when it is missing or too long.
    pub fn text_key(&self) -> String {
        self.key_length().map(|end| latin1(&self.data[..end])).unwrap_or_default()
    }
    pub fn key_length(&self) -> Option<usize> {
        memchr(0, slice(self.data, 0, 80)).filter(|end| *end >= 1)
    }
    pub fn name(&self) -> String {
        utf8(&self.kind)
    }
}
/// ImageMagick stores EXIF, IPTC and XMP blocks as hexadecimal text under these keywords.
pub fn is_raw_profile(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    key.strip_prefix("raw profile type ").is_some_and(|name| !name.starts_with("icc") && !name.starts_with("icm"))
}

pub struct Chunks<'a> {
    pub bytes: &'a [u8],
    pub format: Format,
    pub packets: Vec<Packet<'a>>,
}
impl<'a> Chunks<'a> {
    fn parse(bytes: &'a [u8], format: Format) -> Result<Self, String> {
        let mut packets = Vec::new();
        let kind = |offset: usize| [bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]];
        if format == Format::Png {
            let mut offset = 8;
            while offset + 12 <= bytes.len() {
                let length = be32(bytes, offset);
                if offset + length + 12 > bytes.len() {
                    return Err("Truncated PNG chunk.".into());
                }
                let packet = Packet { kind: kind(offset + 4), data: &bytes[offset + 8..offset + 8 + length], packet: &bytes[offset..offset + length + 12] };
                packets.push(packet);
                offset += length + 12;
                if &packet.kind == b"IEND" {
                    return Ok(Chunks { bytes, format, packets });
                }
                if packets.len() > MAX_PACKETS {
                    return Err("The PNG image has too many chunks.".into());
                }
            }
            return Err("Incomplete PNG image.".into());
        }
        let end = le32(bytes, 4) + 8;
        if end > bytes.len() {
            return Err("Truncated WebP image.".into());
        }
        let mut offset = 12;
        while offset + 8 <= end {
            let length = le32(bytes, offset + 4);
            let next = offset + 8 + length + length % 2;
            if next > end {
                return Err("Truncated WebP chunk.".into());
            }
            packets.push(Packet { kind: kind(offset), data: &bytes[offset + 8..offset + 8 + length], packet: &bytes[offset..next] });
            offset = next;
            if packets.len() > MAX_PACKETS {
                return Err("The WebP image has too many chunks.".into());
            }
        }
        Ok(Chunks { bytes, format, packets })
    }
    /// Chunks defined by the PNG and WebP specifications. Anything else is checked for embedded provenance.
    pub fn is_standard(&self, packet: &Packet) -> bool {
        match self.format {
            Format::Png => is_known_png(&packet.kind),
            _ => is_rendering_webp(&packet.kind) || &packet.kind == b"EXIF",
        }
    }
    /// Rebuilds the file from its chunks. `map` returns the bytes to write for each chunk, or None to drop it.
    /// WebP feature flags are updated to match the chunks that remain.
    pub fn rewrite(&self, mut map: impl FnMut(&Packet<'a>) -> Option<std::borrow::Cow<'a, [u8]>>) -> Vec<u8> {
        let mut chunks: Vec<([u8; 4], std::borrow::Cow<[u8]>)> = self.packets.iter().filter_map(|packet| map(packet).map(|out| (packet.kind, out))).collect();
        if self.format == Format::Png {
            let mut out = self.bytes[..8].to_vec();
            chunks.iter().for_each(|(_, chunk)| out.extend_from_slice(chunk));
            return out;
        }
        let has = |kind: &[u8; 4]| chunks.iter().any(|(other, _)| other == kind);
        let flags = if has(b"ICCP") { 0x20 } else { 0 } | if has(b"EXIF") { 8 } else { 0 } | if has(b"XMP ") { 4 } else { 0 };
        for (kind, chunk) in &mut chunks {
            if kind == b"VP8X" {
                let mut data = slice(chunk, 8, 18).to_vec();
                if let Some(first) = data.first_mut() {
                    *first = (*first & !0x2c) | flags;
                }
                *chunk = webp_chunk(b"VP8X", &data).into();
            }
        }
        webp_file(chunks.iter().map(|(_, chunk)| &**chunk))
    }
    /// Writes a WebP file with only the chunks that show the image, and new metadata.
    pub fn webp_with(&self, xmp: Option<&[u8]>, exif: Option<&[u8]>) -> Result<Vec<u8>, String> {
        let mut chunks: Vec<([u8; 4], std::borrow::Cow<[u8]>)> = self.packets.iter().filter(|packet| is_rendering_webp(&packet.kind)).map(|packet| (packet.kind, packet.packet.into())).collect();
        let extended = self.packets.iter().find(|packet| &packet.kind == b"VP8X").map(|packet| packet.data.to_vec());
        let header = match extended {
            Some(data) => Some((data, false)),
            None if xmp.is_some() || exif.is_some() => {
                let frame = self.packets.iter().find(|packet| matches!(&packet.kind, b"VP8 " | b"VP8L")).ok_or("WebP frame header unavailable.")?;
                let d = |index: usize| usize::from(at(frame.data, index));
                let lossless = &frame.kind == b"VP8L";
                let (width, height) = if lossless {
                    (1 + ((d(2) & 63) << 8 | d(1)), 1 + ((d(4) & 15) << 10 | d(3) << 2 | d(2) >> 6))
                } else {
                    ((d(7) << 8 | d(6)) & 0x3fff, (d(9) << 8 | d(8)) & 0x3fff)
                };
                let size = |value: usize| (value as u32).wrapping_sub(1).to_le_bytes();
                let (width, height) = (size(width), size(height));
                Some((vec![if lossless && d(4) & 16 != 0 { 16 } else { 0 }, 0, 0, 0, width[0], width[1], width[2], height[0], height[1], height[2]], true))
            }
            None => None,
        };
        if let Some((mut data, added)) = header {
            if let Some(first) = data.first_mut() {
                *first = (*first & !12) | if xmp.is_some() { 4 } else { 0 } | if exif.is_some() { 8 } else { 0 };
            }
            let chunk = webp_chunk(b"VP8X", &data);
            if added {
                chunks.insert(0, (*b"VP8X", chunk.into()));
            } else if let Some((_, first)) = chunks.iter_mut().find(|(kind, _)| kind == b"VP8X") {
                *first = chunk.into();
            }
        }
        if let Some(exif) = exif {
            chunks.push((*b"EXIF", webp_chunk(b"EXIF", exif).into()));
        }
        if let Some(xmp) = xmp {
            chunks.push((*b"XMP ", webp_chunk(b"XMP ", xmp).into()));
        }
        Ok(webp_file(chunks.iter().map(|(_, chunk)| &**chunk)))
    }
}

pub fn is_rendering_png(kind: &[u8; 4]) -> bool {
    matches!(kind, b"IHDR" | b"PLTE" | b"IDAT" | b"IEND" | b"tRNS" | b"gAMA" | b"cHRM" | b"sRGB" | b"iCCP" | b"sBIT" | b"acTL" | b"fcTL" | b"fdAT" | b"cICP" | b"mDCV" | b"cLLI")
}
pub fn is_known_png(kind: &[u8; 4]) -> bool {
    is_rendering_png(kind) || matches!(kind, b"bKGD" | b"hIST" | b"pHYs" | b"sPLT" | b"tIME" | b"eXIf" | b"tEXt" | b"zTXt" | b"iTXt")
}
fn is_rendering_webp(kind: &[u8; 4]) -> bool {
    matches!(kind, b"VP8X" | b"VP8 " | b"VP8L" | b"ALPH" | b"ANIM" | b"ANMF" | b"ICCP")
}
pub fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = Vec::with_capacity(data.len() + 12);
    chunk.extend_from_slice(&(data.len() as u32).to_be_bytes());
    chunk.extend_from_slice(kind);
    chunk.extend_from_slice(data);
    let crc = crate::text::crc32(&chunk[4..]);
    chunk.extend_from_slice(&crc.to_be_bytes());
    chunk
}
/// An uncompressed international text chunk.
pub fn png_text(key: &str, value: &[u8]) -> Vec<u8> {
    png_chunk(b"iTXt", &[key.as_bytes(), &[0; 5], value].concat())
}
pub fn webp_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut chunk = [&kind[..], &(data.len() as u32).to_le_bytes(), data].concat();
    if data.len() % 2 == 1 {
        chunk.push(0);
    }
    chunk
}
fn webp_file<'a>(chunks: impl Iterator<Item = &'a [u8]>) -> Vec<u8> {
    let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
    chunks.for_each(|chunk| out.extend_from_slice(chunk));
    let size = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&size.to_le_bytes());
    out
}

// ---------------------------------------------------------------- GIF

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum GifKind {
    Header,
    Image,
    Extension,
    Trailer,
}
pub struct GifBlock<'a> {
    pub kind: GifKind,
    /// Extension label: 0xF9 graphic control, 0xFE comment, 0x01 plain text, 0xFF application.
    pub label: u8,
    /// Application identifier and authentication code, for example "NETSCAPE2.0" or "XMP DataXMP".
    pub app: Option<String>,
    /// The complete block as stored.
    pub packet: &'a [u8],
    /// Extension data with the sub-block lengths removed.
    pub payload: Vec<u8>,
}
impl GifBlock<'_> {
    /// Extensions that affect how a GIF plays or looks: timing, text, looping and the ICC colour profile.
    pub fn is_rendering(&self) -> bool {
        self.kind != GifKind::Extension || matches!(self.label, 0xf9 | 0x01) || (self.label == 0xff && matches!(self.app.as_deref(), Some("NETSCAPE2.0" | "ANIMEXTS1.0" | "ICCRGBG1012")))
    }
    pub fn is_xmp(&self) -> bool {
        self.app.as_deref() == Some("XMP DataXMP")
    }
}
fn color_table_size(flags: u8) -> usize {
    if flags & 0x80 != 0 { 3 << ((flags & 7) + 1) } else { 0 }
}
/// Splits a GIF into its blocks. Data after the trailer is not returned.
pub fn gif_blocks(bytes: &[u8]) -> Result<Vec<GifBlock<'_>>, String> {
    if bytes.len() < 14 {
        return Err("Corrupt GIF header.".into());
    }
    let block = |kind, label, app, from, to, payload| GifBlock { kind, label, app, packet: slice(bytes, from, to), payload };
    let sub_blocks = |mut position: usize, collect: bool| {
        let mut parts: Vec<&[u8]> = Vec::new();
        while position < bytes.len() {
            let size = usize::from(bytes[position]);
            if size == 0 {
                return Ok((position + 1, parts));
            }
            if collect {
                parts.push(slice(bytes, position + 1, position + 1 + size));
            }
            position += 1 + size;
        }
        Err("Truncated GIF block.".to_string())
    };
    let mut offset = 13 + color_table_size(bytes[10]);
    let mut blocks = vec![block(GifKind::Header, 0, None, 0, offset, Vec::new())];
    while offset < bytes.len() {
        if blocks.len() > MAX_PACKETS {
            return Err("The GIF image has too many blocks.".into());
        }
        let start = offset;
        match bytes[offset] {
            0x3b => {
                blocks.push(block(GifKind::Trailer, 0, None, start, start + 1, Vec::new()));
                return Ok(blocks);
            }
            0x2c => {
                if offset + 11 > bytes.len() {
                    return Err("Truncated GIF image.".into());
                }
                // Image descriptor (10 bytes), local colour table, LZW minimum code size, then the data sub-blocks.
                (offset, _) = sub_blocks(offset + 10 + color_table_size(bytes[offset + 9]) + 1, false)?;
                blocks.push(block(GifKind::Image, 0, None, start, offset, Vec::new()));
            }
            0x21 => {
                let label = at(bytes, offset + 1);
                let (end, parts) = sub_blocks(offset + 2, true)?;
                let app = parts.first().filter(|part| label == 0xff && part.len() == 11).map(|part| utf8(part));
                offset = end;
                let payload = parts[usize::from(app.is_some())..].concat();
                blocks.push(block(GifKind::Extension, label, app, start, end, payload));
            }
            _ => return Err("Corrupt GIF block.".into()),
        }
    }
    Err("GIF trailer is missing.".into())
}
