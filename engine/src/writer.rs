//! Writes metadata into images, and removes it. The compressed image is always passed through unchanged.

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::Regex;

use crate::container::{Chunks, Format, Image, PNG_XMP_KEY, gif_blocks, is_known_png, is_rendering_png, png_chunk, png_text, webp_chunk};
use crate::jpeg::{APP1, APP11, APP13, COM, Jpeg, Keep, XMP_HEADER, mentions_coordinates, packet, rendering_segment};
use crate::pattern::exact;
use crate::provenance::{snapshot_range, without_snapshot};
use crate::tables::{EXIF_TAGS, IMAGE_TAGS};
use crate::text::{contains, crc32, first_text, format_date, length, text_list, utf8};
use crate::tiff::{ASCII, Entry, Exif, Ifd};
use crate::value::{Object, Value, object_json, parse_json, to_json};

const ORIENTATION: u16 = 0x0112;

// ---------------------------------------------------------------- EXIF

/// A change to an EXIF field: new text, or None to remove the field.
#[derive(Clone, Debug)]
pub struct FieldEdit {
    pub key: String,
    pub value: Option<String>,
}

/// Fields that readers show under another name than the EXIF standard.
fn standard_name(key: &str) -> &str {
    match key {
        "ISO" => "ISOSpeedRatings",
        "SerialNumber" => "BodySerialNumber",
        "OwnerName" => "CameraOwnerName",
        "LensInfo" => "LensSpecification",
        "ModifyDate" => "DateTime",
        "CreateDate" => "DateTimeDigitized",
        "ExposureCompensation" => "ExposureBiasValue",
        "FocalLengthIn35mmFormat" => "FocalLengthIn35mmFilm",
        "ImageHeight" => "ImageLength",
        "SubfileType" => "NewSubfileType",
        "OldSubfileType" => "SubfileType",
        "DNGLensInfo" => "LensInfo",
        "PrintIM" => "PrintImageMatching",
        "NumberofInks" => "NumberOfInks",
        "TIFF-EPStandardID" => "TIFFEPStandardID",
        "Thresholding" => "Threshholding",
        _ => key,
    }
}
fn tag_number(tags: &[(&str, u16)], name: &str) -> Option<u16> {
    tags.binary_search_by_key(&name, |(other, _)| *other).ok().map(|index| tags[index].1)
}
/// Applies edits in place. Removals clear every directory that defines the tag; updates target the one that holds it.
fn apply_edits(exif: &mut Exif, edits: &[FieldEdit]) -> Result<(), String> {
    for edit in edits {
        let name = standard_name(&edit.key);
        let newer = match name {
            "OffsetTime" => Some(0x9010),
            "OffsetTimeOriginal" => Some(0x9011),
            "OffsetTimeDigitized" => Some(0x9012),
            _ => None,
        };
        let candidates: Vec<(Ifd, u16)> = match newer {
            Some(tag) => vec![(Ifd::Exif, tag)],
            None => [(Ifd::Exif, tag_number(EXIF_TAGS, name)), (Ifd::Main, tag_number(IMAGE_TAGS, name))].into_iter().filter_map(|(ifd, tag)| Some((ifd, tag?))).collect(),
        };
        let Some(text) = &edit.value else {
            candidates.iter().for_each(|(ifd, tag)| exif.directory_mut(*ifd).remove(*tag));
            continue;
        };
        let Some((ifd, tag)) = candidates.iter().find(|(ifd, tag)| exif.directory(*ifd).has(*tag)).or(candidates.first()).copied() else { continue };
        let entry = match if newer.is_some() { Some(ASCII) } else { ifd.type_of(tag) } {
            Some(ASCII) => Entry::text(text.chars().filter(|character| !matches!(character, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}')).collect::<String>().into_bytes()),
            // Windows Explorer XP* tags store UTF-16LE text as BYTE arrays.
            Some(1) if edit.key.starts_with("XP") => Entry::bytes(text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect()),
            _ => return Err(format!("{}: Invalid value.", edit.key)),
        };
        exif.directory_mut(ifd).set(tag, entry);
    }
    Ok(())
}
fn exif_block(exif: &Exif) -> Vec<u8> {
    [&b"Exif\0\0"[..], &exif.write()].concat()
}

/// Rewrites the native EXIF block (JPEG APP1, PNG eXIf, WebP EXIF) in place. Files without one are returned as they are.
pub fn rewrite_exif<'a>(image: &Image<'a>, change: impl FnOnce(&mut Exif)) -> Result<Cow<'a, [u8]>, String> {
    let Some(current) = image.exif() else { return Ok(Cow::Borrowed(image.bytes())) };
    let mut exif = Exif::read(current)?;
    change(&mut exif);
    Ok(Cow::Owned(match image {
        Image::Jpeg(jpeg) => {
            let insert = if exif.is_empty() { Vec::new() } else { vec![packet(APP1, &exif_block(&exif))?] };
            jpeg.rewrite(|segment| (!segment.is_exif()).into(), insert, true)?
        }
        Image::Chunks(chunks) => {
            let block = exif.write();
            chunks.rewrite(|packet| {
                Some(match &packet.kind {
                    b"eXIf" => png_chunk(b"eXIf", &block).into(),
                    b"EXIF" => webp_chunk(b"EXIF", &block).into(),
                    _ => packet.packet.into(),
                })
            })
        }
        Image::Other { bytes, .. } => bytes.to_vec(),
    }))
}

// ---------------------------------------------------------------- MetaForge's XMP packet

fn escape(text: &str, quotes: bool) -> Cow<'_, str> {
    if !text.contains(['<', '>', '&', '"', '\'']) {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len() + 32);
    for character in text.chars() {
        match character {
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '&' => out.push_str("&amp;"),
            '"' if quotes => out.push_str("&quot;"),
            '\'' if quotes => out.push_str("&apos;"),
            _ => out.push(character),
        }
    }
    Cow::Owned(out)
}
fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let known = [("&lt;", '<'), ("&gt;", '>'), ("&amp;", '&'), ("&quot;", '"'), ("&apos;", '\'')].into_iter().find(|(name, _)| rest.starts_with(name));
        let (character, size) = known.map_or(('&', 1), |(name, character)| (character, name.len()));
        out.push(character);
        rest = &rest[size..];
    }
    out + rest
}

/// Fields MetaForge mirrors between IPTC and Dublin Core. External XMP edits make the stored copies stale.
pub const MIRRORED_FIELDS: [(&str, &[&str]); 2] = [
    ("iptc", &["Headline", "ObjectName", "Caption", "Keywords", "Byline", "CopyrightNotice"]),
    ("xmp", &["title", "description", "rights", "creator", "subject", "altText"]),
];
/// The copy of the metadata that MetaForge stores in its XMP packet.
pub struct Snapshot {
    pub metadata: Object,
    /// Another tool changed the native EXIF block, or the visible XMP fields, after the copy was made.
    pub exif_changed: bool,
    pub xmp_changed: bool,
}
pub fn read_snapshot(image: &Image) -> Option<Snapshot> {
    let packets: Vec<&[u8]> = match image {
        Image::Jpeg(jpeg) => jpeg.segments.iter().filter(|segment| segment.is_xmp() && !segment.after_scan).map(|segment| segment.data).collect(),
        Image::Chunks(chunks) => chunks.packets.iter().filter(|packet| matches!(&packet.kind, b"iTXt" | b"XMP ")).map(|packet| packet.data).collect(),
        Image::Other { .. } => return None,
    };
    packets.into_iter().filter(|data| contains(data, b"<mf:Metadata>")).find_map(|data| {
        let xml = utf8(data);
        let range = snapshot_range(&xml)?;
        // Invalid optional packets must not hide native metadata.
        let Value::Obj(raw) = parse_json(&unescape(&xml[range.start..range.end]))? else { return None };
        let mut metadata = Object::new();
        for key in ["exif", "gps", "iptc", "xmp", "pngChunks"] {
            if let Some(section) = raw.object(key) {
                metadata.set(key, section.clone());
            }
        }
        let integrity = raw.object("integrity");
        let exif_changed = integrity.and_then(|integrity| integrity.get("exif")).is_some_and(|stored| *stored != image.exif().map_or(Value::Null, |exif| Value::from(crc32(exif))));
        let xmp_changed = match (integrity.and_then(|integrity| integrity.get("xmp")), xml.find("<x:xmpmeta"), xml.rfind("</x:xmpmeta>")) {
            (Some(stored @ Value::Num(_)), Some(open), Some(close)) if close > open => *stored != Value::from(fingerprint(&xml[open..close + "</x:xmpmeta>".len()])),
            _ => false,
        };
        Some(Snapshot { metadata, exif_changed, xmp_changed })
    })
}
fn fingerprint(xml: &str) -> u32 {
    crc32(without_snapshot(xml).as_bytes())
}

#[derive(Default)]
struct CarryOver {
    declarations: String,
    attributes: String,
    content: String,
}
const CONTAINER_NS: &str = "http://ns.google.com/photos/1.0/container/";
const ITEM_NS: &str = "http://ns.google.com/photos/1.0/container/item/";
const HDR_NS: &str = "http://ns.adobe.com/hdr-gain-map/1.0/";

/// The prefix a packet declares for a namespace, unless MetaForge's own packet needs that prefix.
fn prefix_of<'a>(xml: &'a str, uri: &str) -> Option<&'a str> {
    xml.match_indices("xmlns:").find_map(|(at, start)| {
        let name = &xml[at + start.len()..];
        let size = name.bytes().take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')).count();
        let found = (1..=41).contains(&size) && name.as_bytes()[0].is_ascii_alphabetic() && name[size..].strip_prefix("=\"").and_then(|rest| rest.strip_prefix(uri)).is_some_and(|rest| rest.starts_with('"'));
        found.then(|| &name[..size])
    }).filter(|prefix| !["x", "rdf", "xml", "dc", "Iptc4xmpCore", "mf"].contains(prefix))
}
/// The gain map version, written as an attribute or as an element.
fn gain_map_version<'a>(xml: &'a str, prefix: &str) -> Option<&'a str> {
    let value = |rest: &'a str, end: &str, excluded: &[char]| rest.split_once(end).map(|(value, _)| value).filter(|value| length(value) <= 40 && !value.contains(excluded));
    let attribute = format!("{prefix}:Version=\"");
    let found = xml.match_indices(&attribute).filter(|(at, _)| xml[..*at].ends_with(crate::text::is_space)).find_map(|(at, _)| value(&xml[at + attribute.len()..], "\"", &['<', '>', '&']));
    let element = format!("<{prefix}:Version>");
    found.or_else(|| xml.match_indices(&element).find_map(|(at, _)| value(&xml[at + element.len()..], "</", &['<', '&'])))
}
/// Ultra HDR markers in the primary XMP: the gain map version and the directory that lists the gain map. MetaForge writes
/// its own XMP packet, so these are carried over as they are to keep the gain map recognisable.
fn ultra_hdr(jpeg: &Jpeg, extended: bool) -> Option<CarryOver> {
    static PREFIXES: LazyLock<Regex> = LazyLock::new(|| exact(r"</?([\w.-]+):|\s([\w.-]+):[\w.-]+="));
    let xml = utf8(jpeg.xmp()?.data);
    let (container, item, gain_map) = (prefix_of(&xml, CONTAINER_NS), prefix_of(&xml, ITEM_NS), prefix_of(&xml, HDR_NS));
    let version = gain_map.and_then(|prefix| gain_map_version(&xml, prefix).filter(|version| !version.is_empty()).map(|version| (prefix, version)));
    let directory = container.and_then(|prefix| {
        let (open, close) = (xml.find(&format!("<{prefix}:Directory>"))?, format!("</{prefix}:Directory>"));
        let directory = &xml[open..open + xml[open..].find(&close)? + close.len()];
        // The directory is copied as it is, so it may only use prefixes that are declared again here.
        let known = |name: &str| name == "rdf" || name == "xml" || name == prefix || Some(name) == item;
        PREFIXES.captures_iter(directory).all(|found| found.get(1).or(found.get(2)).is_some_and(|name| known(name.as_str()))).then_some((prefix, directory))
    });
    // The main packet names the extended packet that belongs to it. Portrait photos keep their depth map there.
    let guid = extended.then(|| jpeg.extended_xmp_guid()).flatten();
    if version.is_none() && directory.is_none() && guid.is_none() {
        return None;
    }
    let join = |parts: [Option<String>; 4]| parts.into_iter().flatten().collect::<Vec<_>>().join(" ");
    Some(CarryOver {
        declarations: join([
            guid.is_some().then(|| "xmlns:xmpNote=\"http://ns.adobe.com/xmp/note/\"".into()),
            version.map(|(prefix, _)| format!("xmlns:{prefix}=\"{HDR_NS}\"")),
            directory.map(|(prefix, _)| format!("xmlns:{prefix}=\"{CONTAINER_NS}\"")),
            directory.and(item).map(|item| format!("xmlns:{item}=\"{ITEM_NS}\"")),
        ]),
        attributes: join([version.map(|(prefix, version)| format!("{prefix}:Version=\"{version}\"")), guid.map(|guid| format!("xmpNote:HasExtendedXMP=\"{guid}\"")), None, None]),
        content: directory.map_or_else(String::new, |(_, directory)| directory.to_string()),
    })
}

fn snapshot_section(key: &str, section: &Object) -> Object {
    if key != "exif" {
        return section.clone();
    }
    let mut out = Object::new();
    for (name, value) in section.iter().filter(|(name, value)| *name != "MakerNote" && !value.is_binary()) {
        out.set(name.as_str(), if let Value::Date(date) = value { Value::Str(format_date(*date)) } else { value.clone() });
    }
    out
}
fn xmp_packet(raw: &Object, exif: Option<&[u8]>, carry: &CarryOver) -> Vec<u8> {
    let field = |section: &str, name: &str| raw.object(section).and_then(|section| section.get(name));
    // GPS stays in native EXIF only, so removing it with other tools cannot leave a copy behind in this packet.
    let mut snapshot = Object::new();
    for key in ["exif", "iptc", "xmp", "pngChunks"] {
        if let Some(section) = raw.object(key) {
            snapshot.set(key, snapshot_section(key, section));
        }
    }
    // Empty elements are left out: readers would otherwise report blank values (or the language tag) as content.
    let alternative = |name: &str, candidates: &[Option<&Value>]| {
        let text = first_text(candidates);
        if text.is_empty() { String::new() } else { format!("<dc:{name}><rdf:Alt><rdf:li xml:lang=\"x-default\">{}</rdf:li></rdf:Alt></dc:{name}>", escape(&text, true)) }
    };
    let list = |name: &str, container: &str, candidates: &[Option<&Value>]| {
        let items = candidates.iter().map(|candidate| text_list(*candidate)).find(|items| !items.is_empty()).unwrap_or_default();
        if items.is_empty() {
            return String::new();
        }
        let items: String = items.iter().map(|item| format!("<rdf:li>{}</rdf:li>", escape(item, true))).collect();
        format!("<dc:{name}><rdf:{container}>{items}</rdf:{container}></dc:{name}>")
    };
    let mut head = String::from(concat!(
        r#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" "#,
        r#"xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" xmlns:mf="https://metaforge.local/ns/1.0/""#
    ));
    for part in [&carry.declarations, &carry.attributes] {
        if !part.is_empty() {
            head.push(' ');
            head.push_str(part);
        }
    }
    head.push('>');
    head.push_str(&carry.content);
    head.push_str(&alternative("title", &[field("iptc", "Headline"), field("iptc", "ObjectName"), field("xmp", "title")]));
    head.push_str(&alternative("description", &[field("iptc", "Caption"), field("xmp", "description"), field("exif", "ImageDescription")]));
    head.push_str(&alternative("rights", &[field("exif", "Copyright"), field("iptc", "CopyrightNotice"), field("xmp", "rights")]));
    head.push_str(&list("creator", "Seq", &[field("exif", "Artist"), field("iptc", "Byline"), field("xmp", "creator")]));
    head.push_str(&list("subject", "Bag", &[field("iptc", "Keywords"), field("xmp", "subject")]));
    let alt_text = first_text(&[field("xmp", "altText")]);
    if !alt_text.is_empty() {
        head.push_str(&format!("<Iptc4xmpCore:AltTextAccessibility>{}</Iptc4xmpCore:AltTextAccessibility>", escape(&alt_text, true)));
    }
    let tail = "</rdf:Description></rdf:RDF></x:xmpmeta>";
    // Fingerprints let a later import detect whether another tool changed native EXIF or the visible XMP fields.
    let mut integrity = Object::new();
    integrity.set("exif", exif.map_or(Value::Null, |exif| Value::from(crc32(exif))));
    integrity.set("xmp", fingerprint(&format!("{head}<mf:Metadata></mf:Metadata>{tail}")));
    snapshot.set("integrity", integrity);
    format!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>{head}<mf:Metadata>{}</mf:Metadata>{tail}<?xpacket end=\"w\"?>",
        escape(&object_json(&snapshot, false), false)
    )
    .into_bytes()
}
/// A JPEG packet holds 64 KB. Bulky XMP fields are left out of an oversized snapshot, so the edit itself can still be saved.
fn fitting_xmp_packet(raw: &Object, exif: Option<&[u8]>, carry: &CarryOver) -> Vec<u8> {
    /// Previews, and lists that grow with every save. They are the first to go when space runs out.
    const BULKY: [&str; 6] = ["Thumbnails", "DocumentAncestors", "History", "Pantry", "Ingredients", "Manifest"];
    let limit = 65533 - XMP_HEADER.len();
    let mut out = xmp_packet(raw, exif, carry);
    if out.len() <= limit {
        return out;
    }
    let mut sizes: Vec<(bool, usize, String)> = raw
        .object("xmp")
        .into_iter()
        .flat_map(Object::iter)
        .map(|(key, value)| (!BULKY.contains(&key.as_str()), to_json(value, false).map_or(0, |json| length(&json)), key.clone()))
        .filter(|(_, size, _)| *size > 1000)
        .collect();
    sizes.sort_by_key(|(ordinary, size, _)| (*ordinary, std::cmp::Reverse(*size)));
    let mut raw = raw.clone();
    for (_, _, key) in sizes {
        if out.len() <= limit {
            break;
        }
        if let Some(xmp) = raw.object_mut("xmp") {
            xmp.remove(&key);
        }
        out = xmp_packet(&raw, exif, carry);
    }
    out
}

// ---------------------------------------------------------------- Writing and cleaning

/// What a rewrite may leave out besides the fields that change.
#[derive(Clone, Copy, PartialEq)]
pub enum Strictness {
    /// An edit. Everything that is not part of it stays.
    Edit,
    /// A cleaning step: drops PNG text that could not be read, and extended XMP.
    Clean,
    /// Privacy cleaning: also drops everything whose contents cannot be checked, such as secondary images, vendor segments,
    /// previews, unknown chunks, and Content Credentials that repeat coordinates.
    Private,
}

/// Writes metadata into a copy of the image.
pub fn write_metadata(image: &Image, raw: &Object, edits: &[FieldEdit], strictness: Strictness) -> Result<Vec<u8>, String> {
    let (private, cleaning) = (strictness == Strictness::Private, strictness != Strictness::Edit);
    let current = image.exif();
    let is_jpeg = matches!(image, Image::Jpeg(_));
    let mut replaced: Option<Vec<u8>> = None;
    // JPEG files get an EXIF block when they have none. PNG and WebP files keep new tags in XMP.
    if !edits.is_empty() && (current.is_some() || (is_jpeg && edits.iter().any(|edit| edit.value.is_some()))) {
        let mut exif = current.map_or_else(|| Ok(Exif::default()), Exif::read)?;
        apply_edits(&mut exif, edits)?;
        replaced = Some(if is_jpeg { exif_block(&exif) } else { exif.write() });
    }
    let exif = replaced.as_deref().or(current);
    match image {
        Image::Jpeg(jpeg) => {
            let located: Vec<usize> = if private { jpeg.jumbf_boxes().into_iter().filter(|(_, data)| mentions_coordinates(data)).map(|(instance, _)| instance).collect() } else { Vec::new() };
            let carry = if private { None } else { ultra_hdr(jpeg, !cleaning) }.unwrap_or_default();
            let xmp = fitting_xmp_packet(raw, exif, &carry);
            let mut insert = Vec::new();
            if let Some(exif) = &replaced {
                insert.push(packet(APP1, exif)?);
            }
            insert.push(packet(APP1, &[XMP_HEADER, &xmp].concat())?);
            let first = current.map(<[u8]>::as_ptr);
            jpeg.rewrite(
                |segment| {
                    if segment.is_extended_xmp() {
                        return (!cleaning).into();
                    }
                    match segment.marker {
                        APP1 => (segment.is_exif() && replaced.is_none() && (!private || Some(segment.data.as_ptr()) == first)).into(),
                        APP13 => Keep::No,
                        _ if !private => Keep::Yes,
                        COM => (!segment.after_scan).into(),
                        APP11 if segment.jumbf_instance().is_some() => segment.jumbf_instance().is_some_and(|instance| !located.contains(&instance)).into(),
                        _ => rendering_segment(segment),
                    }
                },
                insert,
                !private,
            )
        }
        Image::Chunks(chunks) if chunks.format == Format::Webp => chunks.webp_with(Some(&xmp_packet(raw, exif, &CarryOver::default())), exif),
        Image::Chunks(chunks) => Ok(write_png(chunks, raw, exif, replaced.is_some(), strictness)),
        Image::Other { .. } => Err("Tag writing supports JPEG, PNG, and WebP. Export JSON for this format, or sanitize a copy to PNG first.".into()),
    }
}
fn write_png(chunks: &Chunks, raw: &Object, exif: Option<&[u8]>, replaced: bool, strictness: Strictness) -> Vec<u8> {
    let texts = raw.object("pngChunks").cloned().unwrap_or_default();
    let unreadable: Vec<&str> = if let Some(Value::Arr(keys)) = raw.get("pngUnreadable") { keys.iter().filter_map(Value::as_str).collect() } else { Vec::new() };
    let mut stored: Vec<String> = Vec::new();
    let mut out = chunks.rewrite(|chunk| {
        let keep = match &chunk.kind {
            b"IEND" => false,
            b"eXIf" => return Some(if replaced { png_chunk(b"eXIf", exif.unwrap_or_default()).into() } else { chunk.packet.into() }),
            _ if chunk.is_text() => {
                let key = chunk.text_key();
                if key == PNG_XMP_KEY {
                    false
                } else if texts.has(&key) {
                    // Text is copied as it is stored, so compressed text stays compressed and repeated keywords all survive.
                    stored.push(key);
                    true
                } else {
                    unreadable.contains(&key.as_str()) && strictness == Strictness::Edit
                }
            }
            kind if strictness == Strictness::Private && !is_known_png(kind) && chunk.is_optional() => kind == b"caBX" && !mentions_coordinates(chunk.data),
            _ => true,
        };
        keep.then_some(chunk.packet.into())
    });
    for (key, value) in texts.iter().filter(|(key, _)| *key != PNG_XMP_KEY && !stored.contains(key)) {
        out.extend(png_text(key, value.to_text().as_bytes()));
    }
    out.extend(png_text(PNG_XMP_KEY, &xmp_packet(raw, exif, &CarryOver::default())));
    out.extend(png_chunk(b"IEND", &[]));
    out
}

/// Turns pictures that cannot be cleaned in place (HEIC, AVIF, TIFF) into PNG files. The engine itself decodes no images.
pub trait Convert: Sync {
    fn to_png(&self, image: &[u8]) -> Result<Vec<u8>, String>;
}
/// For uses without an image decoder.
pub struct NoConversion;
impl Convert for NoConversion {
    fn to_png(&self, _: &[u8]) -> Result<Vec<u8>, String> {
        Err("This format has to be converted to PNG, and no converter is available.".into())
    }
}

/// Removes every metadata block. Keeps the compressed image and what decides how it looks: colour profile, colour
/// transform, transparency, animation, and, for rotated JPEGs, a minimal EXIF block that holds only the orientation.
/// HEIC, AVIF and TIFF files cannot be rewritten and are converted to PNG.
pub fn strip_all(image: &Image, convert: &dyn Convert) -> Result<Vec<u8>, String> {
    match image {
        Image::Jpeg(jpeg) => {
            // Unreadable EXIF has no orientation to keep.
            let orientation = image.exif().and_then(|exif| Exif::read(exif).ok()).and_then(|exif| exif.number(Ifd::Main, ORIENTATION)).unwrap_or(1);
            let mut insert = Vec::new();
            if (2..=8).contains(&orientation) {
                let mut minimal = Exif::default();
                minimal.directory_mut(Ifd::Main).set(ORIENTATION, Entry::short(orientation as u16, false));
                insert.push(packet(APP1, &exif_block(&minimal))?);
            }
            jpeg.rewrite(rendering_segment, insert, false)
        }
        Image::Chunks(chunks) if chunks.format == Format::Webp => chunks.webp_with(None, None),
        Image::Chunks(chunks) => Ok(chunks.rewrite(|chunk| is_rendering_png(&chunk.kind).then_some(chunk.packet.into()))),
        Image::Other { bytes, format: Format::Gif } => Ok(gif_blocks(bytes)?.iter().filter(|block| block.is_rendering()).map(|block| block.packet).collect::<Vec<_>>().concat()),
        Image::Other { bytes, .. } => convert.to_png(bytes),
    }
}
/// Fallback for files whose metadata cannot be edited in place. Keeps camera EXIF without the location, and drops every
/// other packet.
pub fn strip_location(image: &Image, convert: &dyn Convert) -> Result<Vec<u8>, String> {
    let Image::Jpeg(jpeg) = image else { return strip_all(image, convert) };
    let mut insert = Vec::new();
    // An EXIF block that cannot be read cannot be checked for a location either, so it is removed.
    if let Some(mut exif) = image.exif().and_then(|exif| Exif::read(exif).ok()) {
        exif.clear_location();
        if !exif.is_empty()
            && let Ok(packet) = packet(APP1, &exif_block(&exif))
        {
            insert.push(packet);
        }
    }
    jpeg.rewrite(rendering_segment, insert, false)
}
