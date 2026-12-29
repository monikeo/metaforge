//! Reads and analyses an image's metadata without decoding the picture: AI labels, AI workflow, and privacy findings.
//! Runs on every import, and again on every cleaned file to verify what is saved.

use std::sync::LazyLock;

use memchr::memchr;
use regex::Regex;

use crate::container::{Format, Image, Packet, gif_blocks, is_raw_profile, png_chunk};
use crate::exif_read::{Blocks, read_jpeg, read_png, read_tiff};
use crate::heif::heif_metadata;
use crate::jpeg::{APP0, APP2, APP13, EOI, Jpeg, packet};
use crate::pattern::any_case;
use crate::privacy::{Privacy, analyze_privacy};
use crate::provenance::{Provenance, Region, RegionKind, is_prompt_key, scan_provenance};
use crate::text::{binary_text, inflate, latin1, length, slice, trim, utf8};
use crate::tiff::{Exif, Ifd, tiff_block};
use crate::value::{Object, Value, parse_json, text_number, to_json};
use crate::writer::{MIRRORED_FIELDS, read_snapshot};
use crate::xmp::parse_xmp;

/// Largest text, XMP packet and EXIF block that is read. Larger ones are reported as unreadable rather than skipped silently.
const TEXT_LIMIT: usize = 8 * 1024 * 1024;
const EXIF_LIMIT: usize = 4 * 1024 * 1024;

const UNREADABLE: &str = "Some metadata blocks could not be read. Sanitize the image before sharing it.";

pub struct Scan {
    pub format: Format,
    /// Everything that was read, grouped as the interface shows it: exif, gps, iptc, xmp, pngChunks and more.
    pub raw: Object,
    pub workflow: Object,
    pub provenance: Provenance,
    pub privacy: Privacy,
}
impl Scan {
    pub fn into_value(self) -> Object {
        let mut out = Object::new();
        out.set("format", self.format.mime());
        out.set("rawMetadata", self.raw);
        out.set("privacyReport", self.privacy.to_value());
        out.set("aiWorkflow", self.workflow);
        out.set("aiProvenance", self.provenance.to_value());
        out
    }
}

/// EXIF UserComment starts with an 8-byte character code. Text without one stays as it is.
fn decode_comment(value: &Value, little: bool) -> Value {
    let bytes: Vec<u8> = match value {
        Value::Str(text) => {
            if !["ASCII\0\0\0", "UNICODE\0", "JIS\0\0\0\0\0", "\0\0\0\0\0\0\0\0"].iter().any(|code| text.starts_with(code)) {
                return value.clone();
            }
            text.chars().map(|character| character.encode_utf16(&mut [0; 2])[0] as u8).collect()
        }
        Value::Bytes(bytes) => bytes.to_vec(),
        Value::Arr(items) if items.iter().all(|item| matches!(item, Value::Num(number) if number.fract() == 0.0)) => {
            let numbers: Vec<i64> = items.iter().map(|item| if let Value::Num(number) = item { *number as i64 } else { 0 }).collect();
            // The character code is compared as text, so larger numbers cannot be part of one.
            if numbers.iter().take(8).any(|number| number & 0xffff > 255) {
                return value.clone();
            }
            numbers.into_iter().map(|number| number as u8).collect()
        }
        _ => return value.clone(),
    };
    let (code, body) = bytes.split_at(bytes.len().min(8));
    let text = if code == b"UNICODE\0" {
        let mut units: Vec<u16> = body.chunks(2).map(|pair| [pair[0], pair.get(1).copied().unwrap_or(0)]).map(if little { u16::from_le_bytes } else { u16::from_be_bytes }).collect();
        let latin = |unit: &u16| (1..256).contains(unit);
        let other: Vec<u16> = units.iter().map(|unit| unit.swap_bytes()).filter(latin).collect();
        // The text follows the byte order of the TIFF header, as the EXIF spec intends, unless Latin text shows that it was
        // written the other way round. Common characters such as 一 (U+4E00), 最 (U+6700) and the wide space (U+3000) look like a
        // single letter or zero when their bytes are swapped, so only spaces, punctuation, other digits, or a majority count.
        if other.len() > units.iter().filter(|unit| latin(unit)).count() && (other.iter().any(|unit| *unit < 0x4e && *unit != 0x30) || other.len() * 2 > units.len()) {
            units.iter_mut().for_each(|unit| *unit = unit.swap_bytes());
        }
        String::from_utf16_lossy(units.strip_prefix(&[0xfeff]).unwrap_or(&units))
    } else if code.starts_with(b"ASCII") || code == [0; 8] {
        utf8(body)
    } else {
        return value.clone();
    };
    Value::str(text.trim_end_matches('\0'))
}
/// UTF-16 text without a single zero byte (Chinese, Khmer) does not show its byte order, so it has to come from the EXIF block.
fn is_unicode_comment(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Str(text)) => text.starts_with("UNICODE"),
        Some(Value::Bytes(bytes)) => bytes.starts_with(b"UNICODE"),
        _ => false,
    }
}

#[derive(Default)]
struct PngText {
    /// Text by keyword. The values of a repeated keyword are joined, so none is hidden behind the last one.
    text: Object,
    /// Keywords whose text is damaged or too large to read.
    unreadable: Vec<String>,
    /// XMP packets, and whether they were compressed (compressed packets cannot be searched in the file itself).
    xmp: Vec<(String, bool)>,
}
fn read_png_text(packets: &[Packet]) -> PngText {
    let mut content = PngText::default();
    for packet in packets.iter().filter(|packet| packet.is_text()) {
        let Some(end) = packet.key_length() else { continue };
        let (key, start, data) = (packet.text_key(), end + 1, packet.data);
        let from = |start: usize| slice(data, start, data.len());
        let (value, compressed) = match &packet.kind {
            b"iTXt" => {
                // Compression flag, compression method, language tag, translated keyword, then the text.
                let language = memchr(0, from(start + 2)).map(|at| start + 2 + at);
                let Some(translated) = language.and_then(|at| memchr(0, from(at + 1)).map(|next| at + 1 + next)) else { continue };
                (from(translated + 1), data.get(start) == Some(&1))
            }
            b"zTXt" => (if data.get(start) == Some(&0) { from(start + 1) } else { &[] }, true),
            _ => (from(start), false),
        };
        let unpacked = if compressed { inflate(value, TEXT_LIMIT) } else { (value.len() <= TEXT_LIMIT).then(|| value.to_vec()) };
        let Some(value) = unpacked else {
            if !content.unreadable.contains(&key) {
                content.unreadable.push(key);
            }
            continue;
        };
        if key == crate::container::PNG_XMP_KEY {
            content.xmp.push((utf8(&value), compressed));
            continue;
        }
        let decoded = if &packet.kind == b"tEXt" { latin1(&value) } else { utf8(&value) };
        match content.text.get_mut(&key) {
            Some(Value::Str(text)) => {
                text.push('\n');
                text.push_str(&decoded);
            }
            _ => content.text.set(key, decoded),
        }
    }
    content
}
/// Decodes an ImageMagick "Raw profile type …" value: the profile name, its length, then hexadecimal bytes.
pub fn decode_raw_profile(value: &str) -> Vec<u8> {
    let hex: Vec<u8> = trim(value).split('\n').skip(2).flat_map(str::bytes).filter_map(|digit| char::from(digit).to_digit(16)).map(|digit| digit as u8).collect();
    hex.chunks_exact(2).map(|pair| pair[0] << 4 | pair[1]).collect()
}

/// Wraps blocks in a minimal JPEG, so they are read like the blocks of a photo.
fn wrap_jpeg(segments: &[Vec<u8>]) -> Vec<u8> {
    [&[255, 0xd8][..], &segments.concat(), &[255, EOI]].concat()
}

/// Everything found so far, and the first reason why the result is incomplete.
#[derive(Default)]
struct Reader<'a> {
    raw: Object,
    warning: Option<&'static str>,
    xmp: Vec<String>,
    unpacked: Vec<Region<'a>>,
}
impl Reader<'_> {
    fn warn(&mut self, message: &'static str) {
        self.warning.get_or_insert(message);
    }
    /// Adds blocks and fields that are missing, so the native values of the file always win.
    fn fill_missing(&mut self, source: Object) {
        for (key, value) in source {
            match value {
                Value::Obj(mut fields) => {
                    if let Some(Value::Obj(existing)) = self.raw.get_mut(&key).map(std::mem::take) {
                        fields.extend(existing);
                    }
                    self.raw.set(key, fields);
                }
                value if self.raw.get(&key).is_none_or(Value::is_missing) => self.raw.set(key, value),
                _ => {}
            }
        }
    }
    fn blocks(&mut self, blocks: Blocks) {
        if blocks.failed {
            self.warn(UNREADABLE);
        }
        self.fill_missing(blocks.output);
    }
    /// Reads an EXIF block after checking every count and offset. Damaged entries are left out.
    fn exif(&mut self, data: &[u8]) {
        let blocks = if data.len() > EXIF_LIMIT {
            None
        } else {
            Exif::read(data).ok().map(|exif| {
                let blocks = if exif.damaged { read_tiff(&exif.write(), false) } else { read_tiff(tiff_block(data), false) };
                Blocks { failed: blocks.failed || exif.damaged, ..blocks }
            })
        };
        if blocks.as_ref().is_none_or(|blocks| blocks.failed) {
            self.warn("Some EXIF entries are damaged and were skipped. Sanitize the image before sharing it.");
        }
        if let Some(blocks) = blocks {
            self.fill_missing(blocks.output);
        }
    }
    /// Merges an XMP packet: camera fields join the EXIF block, and every other namespace joins one xmp block.
    fn xmp_packet(&mut self, xml: &str) -> Result<(), String> {
        if length(xml) > TEXT_LIMIT {
            return Err("XMP exceeds the reading limit.".into());
        }
        let mut namespaces = parse_xmp(xml)?;
        namespaces.remove("mf");
        let mut camera = Object::new();
        for (prefix, block) in [("tiff", "ifd0"), ("exif", "exif")] {
            if let Some(Value::Obj(fields)) = namespaces.remove(prefix) {
                camera.set(block, fields);
            }
        }
        self.fill_missing(camera);
        for (_, fields) in namespaces {
            let Value::Obj(mut fields) = fields else { continue };
            if let Some(Value::Obj(existing)) = self.raw.get_mut("xmp").map(std::mem::take) {
                fields.extend(existing);
            }
            self.raw.set("xmp", fields);
        }
        Ok(())
    }
    fn jpeg(&mut self, jpeg: &Jpeg, native: Option<&[u8]>) {
        let blocks: Vec<Vec<u8>> = jpeg
            .segments
            .iter()
            .filter(|segment| (matches!(segment.marker, APP0 | APP13) || segment.is_icc()) && !segment.after_scan)
            .map(|segment| jpeg.bytes[segment.start..segment.end].to_vec())
            .collect();
        if !blocks.is_empty() {
            self.blocks(read_jpeg(&wrap_jpeg(&blocks)));
        }
        // Readers only use the first EXIF block. Others can still give away a location or a serial number.
        for segment in jpeg.segments.iter().filter(|segment| segment.is_exif() && Some(segment.data.as_ptr()) != native.map(<[u8]>::as_ptr)) {
            self.exif(segment.data);
        }
        self.xmp.extend(jpeg.xmp_packets());
    }
    fn png(&mut self, bytes: &[u8], packets: &[Packet], text: &PngText) -> Result<(), String> {
        let head = packets.iter().filter(|packet| matches!(&packet.kind, b"IHDR" | b"iCCP")).flat_map(|packet| packet.packet).copied();
        let head: Vec<u8> = bytes[..8].iter().copied().chain(head).chain(png_chunk(b"IEND", &[])).collect();
        self.blocks(read_png(&head));
        for (xml, compressed) in &text.xmp {
            self.xmp.push(xml.clone());
            if *compressed {
                self.unpacked.push(Region { location: "PNG XMP chunk".into(), data: xml.clone().into_bytes().into(), kind: RegionKind::Xmp });
            }
        }
        for (key, value) in text.text.iter().filter(|(key, _)| is_raw_profile(key)) {
            let profile = decode_raw_profile(value.as_str().unwrap_or_default());
            self.unpacked.push(Region { location: format!("PNG “{key}”"), data: profile.clone().into(), kind: RegionKind::Xmp });
            let key = key.to_ascii_lowercase();
            if key.ends_with("xmp") {
                self.xmp.push(utf8(&profile));
            } else if profile.starts_with(b"http://ns.adobe.com/xap/1.0/") {
                self.xmp.push(utf8(slice(&profile, 29, profile.len())));
            } else if key.ends_with("iptc") || key.ends_with("8bim") {
                if profile.len() < 65000 {
                    let block = if profile.starts_with(b"Photoshop") { profile } else { [b"Photoshop 3.0\0", &profile[..]].concat() };
                    self.blocks(read_jpeg(&wrap_jpeg(&[packet(APP13, &block)?])));
                }
            } else {
                self.exif(&profile);
            }
        }
        Ok(())
    }
    /// HEIC and AVIF. Returns the first EXIF block.
    fn heif(&mut self, bytes: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let found = heif_metadata(bytes);
        if found.damaged {
            self.warn(UNREADABLE);
        }
        found.exif.iter().for_each(|block| self.exif(block));
        self.xmp.extend(found.xmp.iter().map(|packet| utf8(packet)));
        if let Some(icc) = found.icc.filter(|icc| !icc.is_empty()) {
            let count = icc.len().div_ceil(60000);
            let segments = icc.chunks(60000).enumerate().map(|(index, part)| packet(APP2, &[b"ICC_PROFILE\0", &[(index + 1) as u8, count as u8][..], part].concat())).collect::<Result<Vec<_>, _>>()?;
            self.blocks(read_jpeg(&wrap_jpeg(&segments)));
        }
        Ok(found.exif.into_iter().next())
    }
}

pub fn scan(bytes: &[u8]) -> Result<Scan, String> {
    if bytes.is_empty() {
        return Err("The image is empty.".into());
    }
    Ok(scan_image(&Image::parse(bytes)?))
}
pub fn scan_image(image: &Image) -> Scan {
    let (bytes, format, embedded) = (image.bytes(), image.format(), read_snapshot(image));
    let mut reader = Reader::default();
    let mut native = image.exif().map(<[u8]>::to_vec);
    if let Some(native) = image.exif() {
        reader.exif(native);
    }
    let mut png = None;
    let read = match image {
        Image::Jpeg(jpeg) => {
            reader.jpeg(jpeg, image.exif());
            Ok(())
        }
        Image::Chunks(chunks) if format == Format::Png => {
            let text = png.insert(read_png_text(&chunks.packets));
            reader.png(bytes, &chunks.packets, text)
        }
        Image::Chunks(chunks) => {
            reader.xmp.extend(chunks.packets.iter().filter(|packet| &packet.kind == b"XMP ").map(|packet| utf8(packet.data)));
            Ok(())
        }
        // GIF XMP is stored as plain text in front of a 258-byte trailer.
        Image::Other { format: Format::Gif, .. } => gif_blocks(bytes).map(|blocks| {
            reader.xmp.extend(blocks.iter().filter(|block| block.is_xmp()).map(|block| utf8(slice(block.packet, 14, block.packet.len().saturating_sub(258)))));
        }),
        Image::Other { format: Format::Tiff, .. } => {
            let mut blocks = read_tiff(bytes, true);
            if let Some(Value::Str(xmp)) = blocks.output.remove("xmp")
                && !xmp.is_empty()
            {
                reader.xmp.push(xmp);
            }
            reader.blocks(blocks);
            Ok(())
        }
        Image::Other { .. } => reader.heif(bytes).map(|exif| native = exif),
    };
    if read.is_err() {
        reader.warn(UNREADABLE);
    }
    for xml in std::mem::take(&mut reader.xmp) {
        if reader.xmp_packet(&xml).is_err() {
            reader.warn("Some XMP metadata could not be read. Sanitize the image before sharing it.");
        }
    }
    let PngText { text, unreadable, .. } = png.unwrap_or_default();
    if !unreadable.is_empty() {
        reader.warn("Some PNG text is damaged or too large to read. Sanitize the image before sharing it.");
    }

    let Reader { mut raw, warning, unpacked, .. } = reader;
    let mut exif = if let Some(Value::Obj(main)) = raw.remove("ifd0") { main } else { Object::new() };
    if let Some(Value::Obj(detail)) = raw.get_mut("exif").map(std::mem::take) {
        exif.extend(detail);
    }
    if is_unicode_comment(exif.get("UserComment"))
        && let Some(block) = native.as_deref().and_then(|native| Exif::read(native).ok())
        && let Some(comment) = block.directory(Ifd::Exif).get(0x9286)
    {
        let decoded = match decode_comment(&Value::Bytes(comment.bytes.as_ref().into()), block.little) {
            Value::Bytes(bytes) => Value::Str(binary_text(&bytes)),
            decoded => decoded,
        };
        if raw.get("userComment").is_some_and(|comment| !matches!(comment, Value::Undefined)) {
            raw.set("userComment", decoded.clone());
        }
        exif.set("UserComment", decoded);
    }
    for block in [&mut exif, &mut raw] {
        for key in ["UserComment", "userComment"] {
            if let Some(comment) = block.get_mut(key).filter(|comment| !matches!(comment, Value::Undefined)) {
                *comment = decode_comment(comment, false);
            }
        }
    }
    raw.set("exif", exif);

    let native_metadata = embedded.is_some().then(|| raw.clone());
    if let Some(mut snapshot) = embedded {
        // Another tool rewrote the visible XMP fields after MetaForge saved them, so those native values win.
        if snapshot.xmp_changed {
            for (section, fields) in MIRRORED_FIELDS {
                if let Some(section) = snapshot.metadata.object_mut(section) {
                    section.retain(|key, _| !fields.contains(&key.as_str()));
                }
            }
        }
        for (key, fields) in snapshot.metadata {
            let Value::Obj(fields) = fields else { continue };
            if snapshot.exif_changed && (key == "exif" || key == "gps") {
                continue;
            }
            let mut merged = if let Some(Value::Obj(existing)) = raw.get_mut(&key).map(std::mem::take) { existing } else { Object::new() };
            merged.extend(fields);
            raw.set(key, merged);
        }
    }
    if !text.is_empty() {
        raw.set("pngChunks", text.clone());
    }
    if !unreadable.is_empty() {
        raw.set("pngUnreadable", Value::Arr(unreadable.iter().map(Value::str).collect()));
    }
    let privacy = Privacy { warning, ..analyze_privacy(&raw, native_metadata.as_ref()) };
    let workflow = detect_workflow(&raw, &text);
    // A keyword that only AI tools use counts even when its text cannot be read.
    let unread: Vec<&String> = unreadable.iter().filter(|key| is_prompt_key(key)).collect();
    let provenance = if unread.is_empty() {
        scan_provenance(image, &raw, unpacked)
    } else {
        let (mut raw, mut text) = (raw.clone(), text);
        unread.into_iter().for_each(|key| text.set(key.as_str(), "(could not be read)"));
        raw.set("pngChunks", text);
        scan_provenance(image, &raw, unpacked)
    };
    Scan { format, raw, workflow, provenance, privacy }
}

// ---------------------------------------------------------------- AI workflows

/// `first || second || …`
fn first_truthy(candidates: &[Option<&Value>]) -> Value {
    candidates.iter().flatten().find(|value| value.is_truthy()).map_or_else(|| Value::str(""), |value| (*value).clone())
}
fn capture(pattern: &LazyLock<Regex>, text: &str) -> Option<String> {
    pattern.captures(text).and_then(|found| found.get(1)).map(|found| trim(found.as_str()).to_string())
}
/// The number at the start of a text that only holds digits and dots.
fn leading_number(text: &str) -> f64 {
    let end = text.match_indices('.').nth(1).map_or(text.len(), |(at, _)| at);
    text[..end].parse().unwrap_or(f64::NAN)
}

fn detect_workflow(raw: &Object, png: &Object) -> Object {
    static STEPS_START: LazyLock<Regex> = LazyLock::new(|| any_case("Steps:"));
    static NEGATIVE: LazyLock<Regex> = LazyLock::new(|| any_case(r"Negative prompt:\s*"));
    static STEPS: LazyLock<Regex> = LazyLock::new(|| any_case(r"Steps:\s*(\d+)"));
    static SAMPLER: LazyLock<Regex> = LazyLock::new(|| any_case(r"Sampler:\s*([^,\n]+)"));
    static CFG: LazyLock<Regex> = LazyLock::new(|| any_case(r"CFG scale:\s*([\d.]+)"));
    static SEED: LazyLock<Regex> = LazyLock::new(|| any_case(r"Seed:\s*(\d+)"));
    static MODEL: LazyLock<Regex> = LazyLock::new(|| any_case(r"Model:\s*([^,\n]+)"));

    let mut combined = raw.clone();
    for section in ["exif", "xmp"] {
        if let Some(fields) = raw.object(section) {
            combined.extend(fields.clone());
        }
    }
    for key in ["UserComment", "userComment"] {
        if let Some(comment) = combined.get_mut(key).filter(|comment| !matches!(comment, Value::Undefined)) {
            *comment = decode_comment(comment, false);
        }
    }
    let field = |key: &str| combined.get(key);
    let parameters = first_truthy(&[png.get("parameters"), field("parameters"), field("UserComment"), field("userComment"), field("ImageDescription")]);
    let prompt = first_truthy(&[png.get("prompt"), field("prompt")]);
    let workflow = first_truthy(&[png.get("workflow"), field("workflow")]);
    let json = |value: &Value| to_json(value, false).unwrap_or_default();
    let mut out = Object::new();
    out.set("detected", true);

    let is_graph = |text: &str| text.contains("class_type") && text.contains("inputs");
    let comfy_prompt = if let Value::Str(text) = &prompt { is_graph(text) } else { is_graph(&json(&prompt)) };
    if comfy_prompt || workflow.as_str().is_some_and(|text| text.contains("\"nodes\"")) {
        let (mut texts, mut seed, mut steps, mut sampler) = (String::new(), String::new(), Value::Undefined, Value::Undefined);
        let parsed = if let Value::Str(text) = &prompt { parse_json(text).unwrap_or(Value::Null) } else { prompt.clone() };
        let nodes: Vec<&Value> = match &parsed {
            Value::Obj(nodes) => nodes.iter().map(|(_, node)| node).collect(),
            Value::Arr(nodes) => nodes.iter().collect(),
            _ => Vec::new(),
        };
        for node in nodes.into_iter().filter_map(Value::as_object) {
            let inputs = node.object("inputs");
            let input = |key: &str| inputs.and_then(|inputs| inputs.get(key));
            let encodes_text = match node.get("class_type") {
                None | Some(Value::Null | Value::Undefined) => false,
                Some(Value::Str(name)) => name.contains("CLIPTextEncode"),
                Some(Value::Arr(names)) => names.contains(&Value::str("CLIPTextEncode")),
                // The web engine stops reading a graph here, and keeps what it found so far.
                Some(_) => break,
            };
            if let Some(text) = input("text").filter(|text| encodes_text && text.is_truthy()) {
                if !texts.is_empty() {
                    texts.push_str(" | ");
                }
                texts.push_str(&text.to_text());
            }
            if let Some(value) = input("seed") {
                seed = value.to_text();
            }
            if let Some(value) = input("steps") {
                steps = Value::Num(match value {
                    Value::Num(number) => *number,
                    Value::Bool(value) => f64::from(u8::from(*value)),
                    Value::Null => 0.0,
                    Value::Obj(_) => f64::NAN,
                    value => text_number(&value.to_text()),
                });
            }
            if let Some(value) = input("sampler_name").filter(|value| value.is_truthy()) {
                sampler = Value::Str(value.to_text());
            }
        }
        let source = if workflow.is_truthy() { &workflow } else { &prompt };
        out.set("type", "ComfyUI");
        out.set("rawWorkflow", if let Value::Str(text) = source { text.clone() } else { json(source) });
        out.set("prompt", if texts.is_empty() { "ComfyUI Graph Node Network Detected".into() } else { texts });
        out.set("seed", seed);
        out.set("steps", steps);
        out.set("sampler", sampler);
        return out;
    }

    combined.extend(png.clone());
    for (key, value) in [("parameters", &parameters), ("prompt", &prompt), ("workflow", &workflow)] {
        combined.set(key, value.clone());
    }
    let serialized = to_json(&Value::Obj(combined), true).unwrap_or_default();
    let settings = parameters.as_str().unwrap_or(&serialized);
    if settings.contains("Steps:") && settings.contains("Sampler:") {
        let (mut positive, mut negative) = (String::new(), String::new());
        let text = parameters.as_str();
        if let Some(text) = text {
            if let Some(found) = NEGATIVE.find(text) {
                let rest = &text[found.end()..];
                negative = trim(&rest[..STEPS_START.find(rest).map_or(rest.len(), |steps| steps.start())]).to_string();
                positive = trim(&text[..found.start()]).to_string();
            } else if let Some(at) = text.find("Steps:") {
                positive = trim(&text[..at]).to_string();
            }
        }
        let read = |pattern: &LazyLock<Regex>| text.and_then(|text| capture(pattern, text));
        let optional = |value: Option<Value>| value.unwrap_or(Value::Undefined);
        out.set("type", "Stable Diffusion");
        out.set("rawWorkflow", if parameters.is_truthy() { parameters.clone() } else { Value::Str(serialized.clone()) });
        out.set("prompt", if positive.is_empty() { "Stable Diffusion Generation Parameters".into() } else { positive });
        out.set("negativePrompt", negative);
        out.set("steps", optional(read(&STEPS).map(|steps| Value::Num(steps.parse().unwrap_or(f64::NAN)))));
        out.set("sampler", optional(read(&SAMPLER).map(Value::Str)));
        out.set("cfg", optional(read(&CFG).map(|cfg| Value::Num(leading_number(&cfg)))));
        out.set("seed", optional(read(&SEED).map(Value::Str)));
        out.set("model", optional(read(&MODEL).map(Value::Str)));
        return out;
    }
    if ["--v ", "--ar ", "Midjourney"].iter().any(|name| serialized.contains(name)) {
        let description = raw.object("xmp").and_then(|xmp| xmp.get("Description")).or_else(|| raw.object("exif").and_then(|exif| exif.get("Description")));
        let description = png.get("Description").or(description).or(raw.get("Description")).filter(|text| text.as_str().is_some()).cloned();
        out.set("type", "Midjourney");
        out.set("rawWorkflow", serialized);
        out.set("prompt", description.unwrap_or(Value::Undefined));
        return out;
    }
    out.set("detected", false);
    out.set("type", "None");
    out.set("rawWorkflow", Value::Null);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comments_follow_the_byte_order_of_the_file() {
        let comment = |text: &str, little: bool| {
            let units = text.encode_utf16().flat_map(|unit| if little { unit.to_le_bytes() } else { unit.to_be_bytes() });
            Value::Bytes(b"UNICODE\0".iter().copied().chain(units).collect())
        };
        for little in [true, false] {
            for text in ["parameters", "មនុស្ស", "一只猫"] {
                assert_eq!(decode_comment(&comment(text, little), little), Value::str(text), "{text} {little}");
            }
        }
        assert_eq!(decode_comment(&Value::str("Plain"), true), Value::str("Plain"));
    }
    #[test]
    fn empty_and_foreign_files_are_refused() {
        assert!(scan(&[]).is_err() && scan(b"not an image").is_err());
        assert!(scan(&[255, 0xd8]).is_ok_and(|scan| scan.raw.object("exif").is_some_and(Object::is_empty)));
    }
}
