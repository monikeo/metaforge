//! Removes AI labels, locations, device identifiers, or all metadata, and checks the result.

use std::borrow::Cow;
use std::sync::LazyLock;

use regex::Regex;

use crate::container::{Format, GifKind, Image, gif_blocks, is_raw_profile};
use crate::jpeg::{APP1, APP11, APP13, APP14, COM, Keep, rendering_segment};
use crate::pattern::any_case;
use crate::provenance::{AI_SECTIONS, RegionKind, c2pa_declares_ai, c2pa_instances, classify_field, generator_in, has_ai_manifest, is_ai_keyword, is_keyword_key, keyword_items, normalize_key, packet_has_label, text_mentions_ai};
use crate::reader::{Scan, decode_raw_profile, scan, scan_image};
use crate::tables::{EXIF_TAGS, IMAGE_TAGS};
use crate::text::{first_text, is_space, latin1};
use crate::tiff::{Exif, Ifd};
use crate::value::{Object, Value, parse_json, to_json};
use crate::writer::{Convert, FieldEdit, Strictness, rewrite_exif, strip_all, strip_location, write_metadata};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    /// AI labels and AI metadata only. Everything else stays.
    Ai,
    /// The above, plus location, serial numbers, owner, host, software, document IDs, MakerNotes and thumbnails.
    Private,
    /// Every metadata block, keeping the colour profile and orientation.
    All,
}
impl Level {
    pub fn name(self) -> &'static str {
        match self {
            Level::Ai => "ai",
            Level::Private => "private",
            Level::All => "all",
        }
    }
    pub fn parse(name: &str) -> Option<Self> {
        [Level::Ai, Level::Private, Level::All].into_iter().find(|level| level.name() == name)
    }
}

/// Coordinates and place names. All of them are removed together, so no copy survives in XMP or IPTC.
fn is_location(name: &str) -> bool {
    name.starts_with("gps")
        || matches!(
            name,
            "latitude" | "longitude" | "altitude" | "city" | "state" | "country" | "countrycode" | "countryname" | "countryprimarylocationname" | "countryprimarylocationcode" | "provincestate"
                | "sublocation" | "location" | "locationcreated" | "locationshown" | "worldregion"
        )
}
/// Device, ownership, and document-tracking identifiers.
fn is_device(name: &str) -> bool {
    matches!(
        name,
        "bodyserialnumber" | "cameraserialnumber" | "lensserialnumber" | "serialnumber" | "internalserialnumber" | "cameraownername" | "ownername" | "imageuniqueid" | "hostcomputer" | "makernote"
            | "software" | "processingsoftware" | "creatortool" | "history" | "ingredients" | "pantry" | "derivedfrom" | "documentid" | "instanceid" | "originaldocumentid" | "preservedfilename"
            | "rawfilename" | "originalrawfilename" | "documentname" | "thumbnails"
    )
}
/// Previews and other embedded files are stored as long base64 text. No caption or keyword is this long.
fn is_embedded_file(value: &Value) -> bool {
    value.as_str().is_some_and(|text| crate::text::length(text) > 65536)
}

fn without_location(source: &Object) -> Object {
    let mut raw = source.clone();
    raw.remove("gps");
    for section in ["exif", "iptc", "xmp"] {
        if let Some(block) = raw.object_mut(section) {
            block.retain(|key, _| !is_location(&normalize_key(key)));
        }
    }
    if let Some(texts) = raw.object_mut("pngChunks") {
        texts.retain(|key, _| !is_raw_profile(key));
    }
    raw
}
fn clear_device(exif: &mut Exif) {
    exif.clear_location();
    for (ifd, tags, names) in [
        (Ifd::Main, IMAGE_TAGS, &["HostComputer", "Software", "ProcessingSoftware", "CameraSerialNumber", "DocumentName"][..]),
        (Ifd::Exif, EXIF_TAGS, &["BodySerialNumber", "LensSerialNumber", "CameraOwnerName", "ImageUniqueID"]),
    ] {
        for (_, tag) in tags.iter().filter(|(name, _)| names.contains(name)) {
            exif.directory_mut(ifd).remove(*tag);
        }
    }
}
fn profile_mentions_ai(value: &str) -> bool {
    let profile = decode_raw_profile(value);
    let text = latin1(&profile);
    packet_has_label(&profile, RegionKind::Xmp) || text_mentions_ai(&text) || generator_in(&text, true).is_some()
}

struct CleanedRaw {
    raw: Object,
    edits: Vec<FieldEdit>,
    changed: bool,
}
/// Removes AI fields (and, for the private level, device and location fields) from parsed metadata. Returns the matching
/// EXIF changes, so the file and the parsed copy stay in step.
fn clean_raw(source: &Object, private: bool, drops_manifest: bool) -> CleanedRaw {
    static MANIFEST: LazyLock<Regex> = LazyLock::new(|| any_case("c2pa|jumbf"));
    let mut out = CleanedRaw { raw: source.clone(), edits: Vec::new(), changed: false };
    if private && out.raw.get("gps").is_some_and(Value::is_truthy) {
        out.raw.remove("gps");
        out.changed = true;
    }
    // Text that cannot be read cannot be checked, so it does not go into a cleaned file.
    if out.raw.remove("pngUnreadable").is_some() {
        out.changed = true;
    }
    for (section, _) in AI_SECTIONS {
        let (is_exif, is_png) = (section == "exif", section == "pngChunks");
        let Some(block) = out.raw.object_mut(section) else { continue };
        let (edits, changed) = (&mut out.edits, &mut out.changed);
        block.retain(|key, value| {
            let name = normalize_key(key);
            let mut remove = (is_png && is_raw_profile(key) && (private || profile_mentions_ai(&value.to_text())))
                || (private && !is_png && is_embedded_file(value))
                || (private && (is_location(&name) || is_device(&name) || (is_png && matches!(name.as_str(), "software" | "source"))))
                // An XMP pointer to a removed manifest would dangle.
                || ((drops_manifest || private) && name == "provenance" && MANIFEST.is_match(&value.to_text()));
            if !remove && is_keyword_key(key) {
                let items = keyword_items(value);
                let kept: Vec<String> = items.iter().filter(|item| !is_ai_keyword(item)).cloned().collect();
                if kept.len() == items.len() {
                    return true;
                }
                *changed = true;
                if !kept.is_empty() {
                    if is_exif {
                        edits.push(FieldEdit { key: key.clone(), value: Some(kept.join(";")) });
                        *value = Value::Str(kept.join(";"));
                    } else {
                        *value = Value::Arr(kept.into_iter().map(Value::Str).collect());
                    }
                    return true;
                }
                remove = true;
            }
            if !remove && classify_field(key, value).is_none() {
                return true;
            }
            *changed = true;
            if is_exif {
                edits.push(FieldEdit { key: key.clone(), value: None });
            }
            false
        });
    }
    out
}

/// Removes C2PA manifests and any packet that still carries an AI label after the metadata rewrite.
fn strip_provenance(image: &Image, level: Level) -> Result<Vec<u8>, String> {
    let labels_only = level == Level::Ai;
    match image {
        Image::Jpeg(jpeg) => {
            // "AI labels only" keeps camera-signed Content Credentials that declare no AI; the other levels remove every manifest.
            let manifests = c2pa_instances(&jpeg.jumbf_boxes(), labels_only);
            let first = image.exif().map(<[u8]>::as_ptr);
            jpeg.rewrite(
                |segment| {
                    let data = segment.data;
                    // Readers ignore every EXIF block after the first.
                    if segment.is_exif() {
                        return (Some(data.as_ptr()) == first).into();
                    }
                    match (segment.marker, segment.jumbf_instance()) {
                        // Other JUMBF boxes (JPEG XT HDR data, JPEG 360) are image content and stay.
                        (APP11, Some(instance)) => (!manifests.contains(&instance)).into(),
                        (COM, _) => (labels_only && !packet_has_label(data, RegionKind::Text)).into(),
                        (APP1 | APP13, _) => (!packet_has_label(data, RegionKind::Xmp) && (labels_only || !segment.is_extended_xmp())).into(),
                        _ if !labels_only => rendering_segment(segment),
                        (marker, _) => Keep::from(marker < 0xe3 || marker == APP14 || !packet_has_label(data, RegionKind::Text)),
                    }
                },
                Vec::new(),
                // Appended data is dropped, except Ultra HDR gain maps and other indexed images at the "AI labels only" level.
                labels_only,
            )
        }
        Image::Chunks(chunks) => Ok(chunks.rewrite(|chunk| {
            let keep = if chunk.is_c2pa() {
                labels_only && !c2pa_declares_ai(chunk.data)
            } else if chunk.is_xmp() {
                !packet_has_label(chunk.data, RegionKind::Xmp)
            } else if !chunks.is_standard(chunk) {
                // Every unknown WebP chunk can be ignored by a viewer, and so can optional PNG chunks.
                !packet_has_label(chunk.data, RegionKind::Opaque) && (labels_only || !(chunks.format == Format::Webp || chunk.is_optional()))
            } else {
                true
            };
            keep.then_some(Cow::Borrowed(chunk.packet))
        })),
        // Comments, XMP and application blocks that carry AI markers are dropped, and so is data after the trailer.
        Image::Other { bytes, format: Format::Gif } => Ok(gif_blocks(bytes)?
            .iter()
            .filter(|block| {
                block.kind != GifKind::Extension
                    || block.is_rendering()
                    || !match block.label {
                        0xfe => packet_has_label(&block.payload, RegionKind::Text),
                        _ => packet_has_label(block.packet, if block.is_xmp() { RegionKind::Xmp } else { RegionKind::Opaque }),
                    }
            })
            .map(|block| block.packet)
            .collect::<Vec<_>>()
            .concat()),
        Image::Other { bytes, .. } => Ok(bytes.to_vec()),
    }
}

/// Why a cleaned file is not clean enough for `level`, or None when it is.
pub fn cleaning_problem(scan: &Scan, level: Level) -> Option<String> {
    let remaining = &scan.provenance.signals;
    if !remaining.is_empty() {
        let labels: Vec<&str> = remaining.iter().take(2).map(|signal| signal.finding.label.as_str()).collect();
        return Some(format!("{} AI marker(s) could not be removed safely ({})", remaining.len(), labels.join(", ")));
    }
    let leaks: Vec<&str> = [(level != Level::Ai && scan.privacy.has_gps, "location"), (level == Level::Private && scan.privacy.has_device_serial, "device identifiers")]
        .into_iter()
        .filter_map(|(found, name)| found.then_some(name))
        .collect();
    (!leaks.is_empty()).then(|| format!("Some {} could not be removed safely", leaks.join(" and ")))
}

/// Creator and copyright to keep, unless they themselves name an AI tool.
fn attribution(raw: &Object) -> Vec<(&'static str, String)> {
    let field = |section: &str, key: &str| raw.object(section).and_then(|block| block.get(key));
    [
        ("Artist", first_text(&[field("exif", "Artist"), field("iptc", "Byline"), field("xmp", "creator")])),
        ("Copyright", first_text(&[field("exif", "Copyright"), field("iptc", "CopyrightNotice"), field("xmp", "rights")])),
    ]
    .into_iter()
    .filter(|(key, text)| !text.is_empty() && classify_field(key, &Value::str(text)).is_none())
    .collect()
}
fn exif_only(fields: impl IntoIterator<Item = (&'static str, Value)>) -> Object {
    let mut exif = Object::new();
    fields.into_iter().for_each(|(key, value)| exif.set(key, value));
    let mut raw = Object::new();
    raw.set("exif", exif);
    raw
}

/// Removes AI labels and AI metadata, and at higher levels more. JPEG, PNG, WebP and GIF files keep their compressed image.
/// HEIC, AVIF and TIFF files are converted to PNG.
pub fn remove_ai(image: &Image, raw: &Object, level: Level, keep_attribution: bool, convert: &dyn Convert) -> Result<Vec<u8>, String> {
    let format = image.format();
    if format == Format::Gif && level == Level::Ai {
        return strip_provenance(image, level);
    }
    if level == Level::All || !format.is_editable() {
        let stripped = strip_all(image, convert)?;
        let kept = if level != Level::All || keep_attribution { attribution(raw) } else { Vec::new() };
        // GIF has no EXIF block to hold attribution.
        if kept.is_empty() || !Format::detect(&stripped).is_some_and(Format::is_editable) {
            return Ok(stripped);
        }
        let edits: Vec<FieldEdit> = kept.iter().map(|(key, text)| FieldEdit { key: key.to_string(), value: Some(text.clone()) }).collect();
        let raw = exif_only(kept.into_iter().map(|(key, text)| (key, Value::Str(text))));
        return write_metadata(&Image::parse(&stripped)?, &raw, &edits, Strictness::Edit);
    }
    let private = level == Level::Private;
    let drops_manifest = has_ai_manifest(image);
    let native = if private { rewrite_exif(image, clear_device)? } else { Cow::Borrowed(image.bytes()) };
    let CleanedRaw { raw: cleaned, edits, changed } = clean_raw(raw, private, drops_manifest);
    // IPTC and XMP packets can hold previews and nested fields, so the private level always rebuilds them from what was checked.
    let rebuild = private && matches!(image, Image::Jpeg(jpeg) if jpeg.segments.iter().any(|segment| segment.marker == APP13 || (segment.marker == APP1 && !segment.is_exif())));
    let written = if changed || rebuild { Cow::Owned(write_metadata(&Image::parse(&native)?, &cleaned, &edits, if private { Strictness::Private } else { Strictness::Clean })?) } else { native };
    strip_provenance(&Image::parse(&written)?, level)
}

// ---------------------------------------------------------------- Complete edits

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Edit {
    RemoveAi { level: Level, keep_attribution: bool },
    RemoveAll,
    /// Everything except the artist and copyright.
    ForSocial,
    RemoveLocation,
    RemoveSerials,
}
pub struct Edited {
    pub bytes: Vec<u8>,
    /// The edited file, read again.
    pub scan: Scan,
}
fn finish(bytes: Vec<u8>) -> Result<Edited, String> {
    let scan = scan(&bytes)?;
    Ok(Edited { bytes, scan })
}

fn is_identifier(key: &str) -> bool {
    let name: String = key.chars().filter(char::is_ascii_alphabetic).map(|character| character.to_ascii_lowercase()).collect();
    ["serialnumber", "ownername", "makernote", "imageuniqueid"].iter().any(|part| name.contains(part))
}
fn without_identifiers(value: &Value) -> Value {
    match value {
        Value::Arr(items) => Value::Arr(items.iter().map(without_identifiers).collect()),
        Value::Obj(object) => Value::Obj(object_without_identifiers(object)),
        Value::Str(text) if text.trim_start_matches(is_space).starts_with(['[', '{']) => {
            parse_json(text).and_then(|parsed| to_json(&without_identifiers(&parsed), false)).map_or_else(|| value.clone(), Value::Str)
        }
        _ => value.clone(),
    }
}
fn object_without_identifiers(object: &Object) -> Object {
    let mut out = Object::new();
    object.iter().filter(|(key, _)| !is_identifier(key)).for_each(|(key, value)| out.set(key.as_str(), without_identifiers(value)));
    out
}

fn for_social(image: &Image, raw: &Object, convert: &dyn Convert) -> Result<Edited, String> {
    let cleaned = finish(strip_all(image, convert)?)?;
    let field = |section: &str, key: &str| raw.object(section).and_then(|block| block.get(key)).filter(|value| value.is_truthy()).cloned();
    let kept: Vec<(&'static str, Value)> = [("Artist", "Byline"), ("Copyright", "CopyrightNotice")].into_iter().filter_map(|(exif, iptc)| Some((exif, field("exif", exif).or_else(|| field("iptc", iptc))?))).collect();
    // GIF, HEIC, AVIF and TIFF results have no block that attribution can be written to.
    if kept.is_empty() || cleaned.scan.format == Format::Gif {
        return Ok(cleaned);
    }
    let mut metadata = cleaned.scan.raw.clone();
    metadata.extend(exif_only(kept));
    finish(write_metadata(&Image::parse(&cleaned.bytes)?, &metadata, &[], Strictness::Edit)?)
}
fn remove_location(image: &Image, raw: &Object, convert: &dyn Convert) -> Result<Edited, String> {
    // Remove only the location: native GPS (with the MakerNotes and thumbnail that can repeat it) and location fields in XMP
    // and IPTC. Titles, captions, keywords, and copyright stay. Formats that cannot be rewritten fall back to the cleaning below.
    let in_place = || -> Result<Edited, String> {
        let native = rewrite_exif(image, |exif| exif.clear_location())?;
        finish(write_metadata(&Image::parse(&native)?, &without_location(raw), &[], Strictness::Private)?)
    };
    if let Ok(edited) = in_place()
        && !edited.scan.privacy.has_gps
        && edited.scan.privacy.warning.is_none()
    {
        return Ok(edited);
    }
    let cleaned = finish(strip_location(image, convert)?)?;
    // Coordinates can also be embedded in free-form EXIF comments.
    if cleaned.scan.privacy.has_gps { finish(strip_all(image, convert)?) } else { Ok(cleaned) }
}
fn remove_serials(image: &Image, raw: &Object) -> Result<Edited, String> {
    let mut kept = object_without_identifiers(raw);
    kept.remove("pngChunks");
    let mut keys: Vec<&str> = raw.object("exif").into_iter().flat_map(Object::iter).map(|(key, _)| key.as_str()).filter(|key| is_identifier(key)).collect();
    keys.extend(["BodySerialNumber", "LensSerialNumber", "CameraSerialNumber", "CameraOwnerName", "MakerNote", "ImageUniqueID"]);
    let edits: Vec<FieldEdit> = keys.into_iter().map(|key| FieldEdit { key: key.to_string(), value: None }).collect();
    let edited = finish(write_metadata(image, &kept, &edits, Strictness::Private)?)?;
    if edited.scan.privacy.has_device_serial || edited.scan.privacy.warning.is_some() {
        return Err("Some device identifiers could not be removed safely. Use full social sanitization for this image.".into());
    }
    Ok(edited)
}

/// Applies an edit, and reads the result again to verify it. `raw` is the metadata of an earlier scan of the same image.
pub fn apply(image: &Image, raw: &Object, edit: Edit, convert: &dyn Convert) -> Result<Edited, String> {
    match edit {
        Edit::RemoveAll => finish(strip_all(image, convert)?),
        Edit::ForSocial => for_social(image, raw, convert),
        Edit::RemoveLocation => remove_location(image, raw, convert),
        Edit::RemoveSerials => remove_serials(image, raw),
        Edit::RemoveAi { level, keep_attribution } => {
            let edited = finish(remove_ai(image, raw, level, keep_attribution, convert)?)?;
            match cleaning_problem(&edited.scan, level) {
                None => Ok(edited),
                Some(problem) => Err(format!("{problem}. {}", if level == Level::All { "The image was left unchanged." } else { "Use the Everything level for this image." })),
            }
        }
    }
}
/// Reads an image and applies an edit to it.
pub fn clean(bytes: &[u8], edit: Edit, convert: &dyn Convert) -> Result<Edited, String> {
    let image = Image::parse(bytes)?;
    apply(&image, &scan_image(&image).raw, edit, convert)
}
