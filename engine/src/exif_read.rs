//! Reads EXIF, IPTC, colour profiles, and the headers of JPEG and PNG files into named values.
//!
//! The web engine uses the exifr library for this. Names, value types and what happens to damaged data follow exifr, so
//! both engines show the same fields. Every read is checked, and the total size of what one block can produce is limited.

use indexmap::IndexMap;

use crate::tables::{EXIF_NAMES, GPS_NAMES, ICC_HEADER_NAMES, ICC_TAG_NAMES, IFD0_NAMES, INTEROP_NAMES, IPTC_NAMES};
use crate::text::{binary_text, date_from, trim, utf8};
use crate::tiff::type_size;
use crate::value::{Object, Value, number_text, text_number};

/// What was read, and whether a block had to be skipped.
#[derive(Default)]
pub struct Blocks {
    pub output: Object,
    pub failed: bool,
}

/// Data that points outside its block, or has the wrong type.
struct Damaged;
type Read<T> = Result<T, Damaged>;

/// Largest amount of values one block may unpack to. Entries can share their data, so a small file could ask for far more.
const MAX_VALUES: usize = 128 * 1024 * 1024;
/// exifr turns character codes into text with one function call, which fails for longer lists.
const MAX_CHARACTERS: usize = 120_000;

/// A block inside a larger buffer. Numbers are read from the block. Text and binary data may continue behind its end, as
/// long as they stay inside the buffer.
#[derive(Clone, Copy)]
struct View<'a> {
    buffer: &'a [u8],
    start: usize,
    len: usize,
    little: bool,
}
impl<'a> View<'a> {
    fn new(buffer: &'a [u8]) -> Self {
        View { buffer, start: 0, len: buffer.len(), little: false }
    }
    fn part(&self, start: usize, len: usize) -> Self {
        View { buffer: self.buffer, start, len, little: self.little }
    }
    fn numbers<const N: usize>(&self, offset: usize) -> Read<[u8; N]> {
        let end = offset.checked_add(N).filter(|end| *end <= self.len).ok_or(Damaged)?;
        self.buffer[self.start + offset..self.start + end].try_into().map_err(|_| Damaged)
    }
    fn u8(&self, offset: usize) -> Read<usize> {
        self.numbers::<1>(offset).map(|[byte]| usize::from(byte))
    }
    fn u16(&self, offset: usize) -> Read<usize> {
        self.numbers(offset).map(|bytes| usize::from(if self.little { u16::from_le_bytes(bytes) } else { u16::from_be_bytes(bytes) }))
    }
    fn u32(&self, offset: usize) -> Read<usize> {
        self.numbers(offset).map(|bytes| (if self.little { u32::from_le_bytes(bytes) } else { u32::from_be_bytes(bytes) }) as usize)
    }
    fn bytes(&self, offset: usize, length: usize) -> Read<&'a [u8]> {
        let from = self.start.checked_add(offset).ok_or(Damaged)?;
        from.checked_add(length).and_then(|to| self.buffer.get(from..to)).ok_or(Damaged)
    }
}

/// Text without the zeros that end it and the space around it. Empty text counts as a field without a value.
fn text_value(text: &str) -> Value {
    let text = trim(text.trim_end_matches('\0'));
    if text.is_empty() { Value::Undefined } else { Value::str(text) }
}
fn name_of(names: &[(u16, &str)], tag: u16) -> String {
    names.binary_search_by_key(&tag, |(other, _)| *other).map_or_else(|_| tag.to_string(), |index| names[index].1.to_string())
}

// ---------------------------------------------------------------- TIFF

type Directory = IndexMap<u16, Value>;

#[derive(Clone, Copy, PartialEq)]
enum Block {
    Main,
    Thumbnail,
    Exif,
    Gps,
    Interop,
}

const EXIF_POINTER: u16 = 0x8769;
const GPS_POINTER: u16 = 0x8825;
const INTEROP_POINTER: u16 = 0xa005;
const XMP: u16 = 0x02bc;
const IPTC: u16 = 0x83bb;
const ICC: u16 = 0x8773;
const MAKER_NOTE: u16 = 0x927c;
const USER_COMMENT: u16 = 0x9286;

struct TiffReader<'a> {
    view: View<'a>,
    /// Bytes that values may still use.
    left: usize,
    with_xmp: bool,
    /// Tag, position and size of the XMP, IPTC and ICC blocks in the main directory.
    embedded: Vec<(u16, usize, usize)>,
}
impl TiffReader<'_> {
    fn take(&mut self, size: usize) -> Read<()> {
        self.left = self.left.checked_sub(size).ok_or(Damaged)?;
        Ok(())
    }
    /// Reads the entries of a directory. Entries in front of a damaged one are kept.
    fn directory(&mut self, offset: usize, block: Block, out: &mut Directory) -> Read<()> {
        for index in 0..self.view.u16(offset)? {
            let entry = offset + 2 + index * 12;
            let tag = self.view.u16(entry)? as u16;
            if tag == XMP && block == Block::Main && !self.with_xmp {
                continue;
            }
            let value = self.entry(entry, tag, block)?;
            out.insert(tag, value);
        }
        Ok(())
    }
    fn entry(&mut self, entry: usize, tag: u16, block: Block) -> Read<Value> {
        let view = self.view;
        let (kind, count) = (view.u16(entry + 2)?, view.u32(entry + 4)?);
        let width = type_size(kind).ok_or(Damaged)?;
        let size = width * count;
        let offset = if size <= 4 { entry + 8 } else { view.u32(entry + 8)? };
        // Blocks inside a directory are bytes, whatever type the writer gave them. Photoshop stores IPTC as whole numbers.
        if block == Block::Main && matches!(tag, XMP | IPTC | ICC) && size > 0 {
            self.take(size)?;
            let bytes = view.bytes(offset, size)?;
            self.embedded.push((tag, offset, size));
            return Ok(Value::Bytes(bytes.into()));
        }
        if offset > view.len {
            return Err(Damaged);
        }
        match kind {
            1 | 7 => {
                self.take(count)?;
                Ok(Value::Bytes(view.bytes(offset, count)?.into()))
            }
            2 => {
                self.take(count)?;
                Ok(text_value(&utf8(view.bytes(offset, count)?)))
            }
            _ => {
                if count == 1 {
                    return number(view, kind, offset).map(Value::Num);
                }
                if offset.checked_add(size).is_none_or(|end| end > view.len) {
                    return Err(Damaged);
                }
                self.take(count.saturating_mul(8))?;
                let numbers = (0..count).map(|index| number(view, kind, offset + index * width));
                // Fractions and directory pointers are ordinary lists. The other types are typed arrays.
                if matches!(kind, 5 | 10 | 13) { numbers.map(|number| number.map(Value::Num)).collect::<Read<Vec<_>>>().map(Value::Arr) } else { numbers.collect::<Read<Vec<_>>>().map(Value::Numbers) }
            }
        }
    }
}
fn number(view: View, kind: usize, offset: usize) -> Read<f64> {
    let signed = |offset| view.u32(offset).map(|value| f64::from(value as u32 as i32));
    let unsigned = |offset| view.u32(offset).map(|value| value as f64);
    Ok(match kind {
        3 => view.u16(offset)? as f64,
        4 | 13 => unsigned(offset)?,
        5 => unsigned(offset)? / unsigned(offset + 4)?,
        6 => f64::from(view.u8(offset)? as u8 as i8),
        8 => f64::from(view.u16(offset)? as u16 as i16),
        9 => signed(offset)?,
        10 => signed(offset)? / signed(offset + 4)?,
        11 => f64::from(f32::from_bits(view.u32(offset)? as u32)),
        _ => {
            let bytes = view.numbers(offset)?;
            if view.little { f64::from_le_bytes(bytes) } else { f64::from_be_bytes(bytes) }
        }
    })
}
/// Position that a directory pointer names. Pointers of the wrong type lead nowhere.
fn position(pointer: &Value) -> Option<usize> {
    if let Value::Num(value) = pointer { (value.is_finite() && *value > -1.0).then_some(*value as usize) } else { None }
}

/// Sexagesimal coordinates to degrees. A missing part takes the place of the next one, as in exifr.
fn degrees(coordinate: &Value, reference: Option<&Value>) -> Option<Value> {
    let mut parts: Vec<Value> = match coordinate {
        Value::Arr(items) => items.clone(),
        Value::Numbers(numbers) => numbers.iter().take(4).map(|number| Value::Num(*number)).collect(),
        Value::Bytes(bytes) => bytes.iter().take(4).map(|byte| Value::Num(f64::from(*byte))).collect(),
        Value::Str(text) => text.chars().take(4).map(|character| Value::Str(character.into())).collect(),
        _ => return None,
    };
    parts.push(match reference {
        // Lists count as text here: JavaScript joins them before it adds or divides.
        Some(list @ (Value::Bytes(_) | Value::Numbers(_) | Value::Arr(_))) => Value::Str(list.to_text()),
        reference => reference.cloned().unwrap_or(Value::Undefined),
    });
    let number = |index: usize| match parts.get(index) {
        Some(Value::Num(value)) => *value,
        Some(Value::Str(text)) => text_number(text),
        _ => f64::NAN,
    };
    let opposite = matches!(parts.get(3).and_then(Value::as_str), Some("S" | "W"));
    // Text is joined instead of added, as JavaScript does.
    if let Value::Str(text) = &parts[0] {
        let joined = format!("{text}{}{}", number_text(number(1) / 60.0), number_text(number(2) / 3600.0));
        return Some(if opposite { Value::Num(-text_number(&joined)) } else { Value::Str(joined) });
    }
    let value = number(0) + number(1) / 60.0 + number(2) / 3600.0;
    Some(Value::Num(if opposite { -value } else { value }))
}

/// Reads a TIFF structure. XMP inside it is returned as "xmp" when `with_xmp` is set, and skipped otherwise.
pub fn read_tiff(data: &[u8], with_xmp: bool) -> Blocks {
    let mut blocks = Blocks::default();
    if tiff(data, with_xmp, &mut blocks).is_err() {
        blocks.failed = true;
    }
    blocks
}
fn tiff(data: &[u8], with_xmp: bool, blocks: &mut Blocks) -> Read<()> {
    let view = View { little: data.starts_with(b"II"), ..View::new(data) };
    let mut reader = TiffReader { view, left: MAX_VALUES, with_xmp, embedded: Vec::new() };
    let main_offset = view.u32(4)?;
    if main_offset < 8 {
        return Err(Damaged);
    }
    let mut main = Directory::new();
    reader.directory(main_offset, Block::Main, &mut main)?;

    // The last block counts. A record that is longer than its block is read on from the file, as the web engine does.
    let embedded = |tag: u16| match main.get(&tag) {
        Some(Value::Bytes(bytes)) if !bytes.is_empty() => Ok(reader.embedded.iter().rfind(|(other, ..)| *other == tag).map(|(_, offset, size)| View { little: false, ..view.part(*offset, *size) })),
        // Entries without data. What they count as depends on their type.
        Some(Value::Bytes(_) | Value::Arr(_)) => Ok(Some(View::new(&[]))),
        Some(Value::Numbers(_)) => Err(Damaged),
        _ => Ok(None),
    };
    let (xmp, iptc_block, icc_block) = (embedded(XMP)?, embedded(IPTC)?, embedded(ICC)?);
    if let Some(xmp) = xmp {
        blocks.output.set("xmp", utf8(xmp.bytes(0, xmp.len)?));
    }
    let mut add = |name: &str, result: Option<Read<Object>>| match result {
        Some(Ok(object)) => blocks.output.set(name, object),
        Some(Err(Damaged)) => blocks.failed = true,
        None => {}
    };
    add("iptc", iptc_block.map(iptc));
    add("icc", icc_block.map(icc));

    let pointer = |directory: &Directory, tag: u16| directory.get(&tag).filter(|value| !value.is_missing()).cloned();
    let (mut exif, mut gps, mut interop, mut thumbnail) = (Directory::new(), Directory::new(), Directory::new(), Directory::new());
    let (mut maker_note, mut user_comment, mut coordinates) = (None, None, Vec::new());
    let mut interop_pointer = pointer(&main, INTEROP_POINTER);
    if let Some(offset) = pointer(&main, EXIF_POINTER).as_ref().and_then(position)
        && reader.directory(offset, Block::Exif, &mut exif).is_ok()
    {
        if !interop_pointer.as_ref().is_some_and(Value::is_truthy) {
            interop_pointer = pointer(&exif, INTEROP_POINTER);
        }
        maker_note = exif.get(&MAKER_NOTE).filter(|value| value.is_truthy()).cloned();
        user_comment = exif.get(&USER_COMMENT).filter(|value| value.is_truthy()).cloned();
        for tag in [0xa300, 0xa301] {
            if let Some(value) = exif.get_mut(&tag) {
                match value {
                    Value::Bytes(bytes) if bytes.len() == 1 => *value = Value::Num(f64::from(bytes[0])),
                    Value::Numbers(numbers) if numbers.len() == 1 => *value = Value::Num(numbers[0]),
                    _ => {}
                }
            }
        }
    }
    if let Some(offset) = pointer(&main, GPS_POINTER).as_ref().and_then(position)
        && reader.directory(offset, Block::Gps, &mut gps).is_ok()
        && let (Some(latitude), Some(longitude)) = (gps.get(&2), gps.get(&4))
        && let Some(latitude) = degrees(latitude, gps.get(&1))
    {
        coordinates.push(("latitude", latitude));
        if let Some(longitude) = degrees(longitude, gps.get(&3)) {
            coordinates.push(("longitude", longitude));
        }
    }
    if let Some(offset) = interop_pointer.as_ref().and_then(position) {
        let _ = reader.directory(offset, Block::Interop, &mut interop);
    }
    let next = view.u16(main_offset).and_then(|count| view.u32(main_offset + 2 + count * 12));
    if let Ok(offset) = next
        && offset > 0
    {
        let _ = reader.directory(offset, Block::Thumbnail, &mut thumbnail);
    }

    let mut output = Object::new();
    for (name, block, directory, extra) in [
        ("ifd0", Block::Main, main, Vec::new()),
        ("ifd1", Block::Thumbnail, thumbnail, Vec::new()),
        ("exif", Block::Exif, exif, Vec::new()),
        ("gps", Block::Gps, gps, coordinates),
        ("interop", Block::Interop, interop, Vec::new()),
    ] {
        if directory.is_empty() {
            continue;
        }
        let names = match block {
            Block::Main | Block::Thumbnail => IFD0_NAMES,
            Block::Exif => EXIF_NAMES,
            Block::Gps => GPS_NAMES,
            Block::Interop => INTEROP_NAMES,
        };
        let mut fields = Object::new();
        for (tag, value) in directory {
            fields.set(name_of(names, tag), revive(block, tag, value)?);
        }
        extra.into_iter().for_each(|(name, value)| fields.set(name, value));
        output.set(name, fields);
    }
    for (name, value) in [("makerNote", maker_note), ("userComment", user_comment)] {
        if let Some(value) = value {
            output.set(name, value);
        }
    }
    blocks.output.extend(output);
    Ok(())
}

/// Turns the stored form of dates, versions and Windows text into readable values.
fn revive(block: Block, tag: u16, value: Value) -> Read<Value> {
    Ok(match (block, tag) {
        (Block::Main | Block::Thumbnail, 0xc68b) => match value {
            Value::Bytes(bytes) => Value::Str(utf8(&bytes)),
            Value::Undefined => Value::str(""),
            Value::Str(_) => value,
            _ => return Err(Damaged),
        },
        (Block::Main | Block::Thumbnail, 0x0132) | (Block::Exif, 0x9003 | 0x9004) => date(value),
        (Block::Main | Block::Thumbnail, 0x9c9b..=0x9c9f) => windows_text(value)?,
        (Block::Exif, 0x9000 | 0xa000) => version(value)?,
        (Block::Exif, 0xa002 | 0xa003) => match value {
            Value::Bytes(bytes) => bytes.first().map_or(Value::Undefined, |byte| Value::Num(f64::from(*byte))),
            Value::Numbers(numbers) => numbers.first().map_or(Value::Undefined, |number| Value::Num(*number)),
            Value::Arr(items) => items.into_iter().next().unwrap_or(Value::Undefined),
            _ => value,
        },
        (Block::Gps, 0) => Value::Str(list_items(&value)?.join(".")),
        (Block::Gps, 7) => Value::Str(list_items(&value)?.join(":")),
        _ => value,
    })
}
/// `Array.from(value)`, as text.
fn list_items(value: &Value) -> Read<Vec<String>> {
    Ok(match value {
        Value::Undefined | Value::Null => return Err(Damaged),
        Value::Str(text) => text.chars().map(String::from).collect(),
        Value::Bytes(bytes) => bytes.iter().map(u8::to_string).collect(),
        Value::Numbers(numbers) => numbers.iter().map(|number| number_text(*number)).collect(),
        Value::Arr(items) => items.iter().map(Value::to_text).collect(),
        _ => Vec::new(),
    })
}
/// "0230" → "2.3"
fn version(value: Value) -> Read<Value> {
    let mut items: Vec<String> = list_items(&value)?.into_iter().skip(1).collect();
    let codes = !matches!(value, Value::Str(_)) && items.get(1).is_some_and(|code| text_number(code) > 15.0);
    if codes {
        for item in &mut items {
            let code = text_number(item);
            let unit = if code.is_finite() { code.trunc().rem_euclid(65536.0) as u16 } else { 0 };
            *item = String::from_utf16_lossy(&[unit]);
        }
    }
    if items.get(2).is_some_and(|item| item == "0") {
        items.pop();
    }
    Ok(Value::Str(items.join(".")))
}
/// "2009-09-23 17:40:52 UTC" or "2010:07:06 20:45:12". Other text stays as it is.
fn date(value: Value) -> Value {
    let Value::Str(text) = value else { return Value::Undefined };
    let numbers: Vec<f64> = trim(&text).split(['-', ':', ' ']).map(text_number).collect();
    let part = |index: usize| numbers.get(index).copied();
    let day = [part(0), part(1), part(2)].map(|part| part.unwrap_or(f64::NAN));
    let time = [part(3), part(4), part(5)];
    let parsed = if time.iter().flatten().any(|part| part.is_nan()) {
        date_from(day, None)
    } else if let [Some(hours), Some(minutes), Some(seconds)] = time {
        date_from(day, Some([hours, minutes, seconds]))
    } else {
        None
    };
    parsed.map_or(Value::Str(text), Value::Date)
}
/// Titles and comments that Windows Explorer stores as UTF-16.
fn windows_text(value: Value) -> Read<Value> {
    let numbers: Vec<f64> = match &value {
        Value::Str(_) => return Ok(value),
        Value::Undefined | Value::Null => return Err(Damaged),
        Value::Bytes(bytes) => bytes.iter().map(|byte| f64::from(*byte)).collect(),
        Value::Numbers(numbers) => numbers.clone(),
        Value::Arr(items) => items.iter().map(|item| if let Value::Num(number) = item { *number } else { f64::NAN }).collect(),
        _ => Vec::new(),
    };
    if numbers.len() / 2 > MAX_CHARACTERS {
        return Err(Damaged);
    }
    let little = numbers.len() > 1 && numbers[1] == 0.0 && numbers[numbers.len() - 1] == 0.0;
    let whole = |number: Option<&f64>| number.filter(|number| number.is_finite()).map_or(0, |number| number.trunc().rem_euclid(4_294_967_296.0) as u32 as i32);
    let mut units = Vec::with_capacity(numbers.len() / 2 + 1);
    for pair in numbers.chunks(2) {
        let (first, second) = (whole(pair.first()), whole(pair.get(1)));
        let (high, low) = if little { (second, first) } else { (first, second) };
        let code = u32::try_from((high << 8) | low).ok().filter(|code| *code <= 0x10ffff).ok_or(Damaged)?;
        match u16::try_from(code) {
            Ok(unit) => units.push(unit),
            Err(_) => units.extend(char::from_u32(code).unwrap_or('\u{fffd}').encode_utf16(&mut [0; 2]).iter()),
        }
    }
    Ok(text_value(&String::from_utf16_lossy(&units)))
}

// ---------------------------------------------------------------- IPTC and colour profiles

fn iptc(view: View) -> Read<Object> {
    let mut fields: IndexMap<u16, Value> = IndexMap::new();
    let (mut offset, last) = (0, view.len.saturating_sub(1));
    while offset < last {
        if view.u8(offset)? == 0x1c && view.u8(offset + 1)? == 2 {
            let (key, size) = (view.u8(offset + 2)? as u16, view.u16(offset + 3)?);
            let text = Value::Str(binary_text(view.bytes(offset + 5, size)?));
            match fields.get_mut(&key) {
                Some(Value::Arr(items)) => items.push(text),
                Some(existing) => *existing = Value::Arr(vec![std::mem::replace(existing, Value::Null), text]),
                None => drop(fields.insert(key, text)),
            }
            offset += 5 + size;
        } else if fields.is_empty() {
            offset += 1;
        } else {
            break;
        }
    }
    let mut output = Object::new();
    fields.into_iter().for_each(|(key, value)| output.set(name_of(IPTC_NAMES, key), value));
    Ok(output)
}

fn icc(view: View) -> Read<Object> {
    if view.len < 84 {
        return Err(Damaged);
    }
    let mut output = Object::new();
    for offset in [4, 8, 12, 16, 20, 24, 36, 40, 48, 52, 64, 80] {
        let value = match offset {
            8 => Value::Str(format!("{}.{}.{}", view.u8(8)?, view.u8(9)? >> 4, view.u8(9)? % 16)),
            24 => {
                let part = |index: usize| view.u16(24 + index * 2).map(|value| value as f64);
                date_from([part(0)?, part(1)?, part(2)?], Some([part(3)?, part(4)?, part(5)?])).map_or(Value::Undefined, Value::Date)
            }
            64 => Value::from(view.u32(64)? as u32),
            _ => text_value(&utf8(view.bytes(offset, 4)?)),
        };
        output.set(name_of(ICC_HEADER_NAMES, offset as u16), value);
    }
    for index in 0..view.u32(128)? {
        let entry = 132 + index * 12;
        let code = utf8(view.bytes(entry, 4)?);
        let (offset, length) = (view.u32(entry + 4)?, view.u32(entry + 8)?);
        let kind = view.bytes(offset, 4)?;
        if offset + length > view.len {
            break;
        }
        let text = |from: usize, size: usize| view.bytes(from, size).map(|bytes| text_value(&utf8(bytes)));
        let value = match kind {
            b"desc" => text(offset + 12, view.u32(offset + 8)?.checked_sub(1).ok_or(Damaged)?)?,
            b"text" => text(offset + 8, length.checked_sub(8).ok_or(Damaged)?)?,
            b"sig " => text(offset + 8, 4)?,
            b"mluc" => translations(view, offset)?,
            _ => Value::Bytes(view.bytes(offset, length)?.into()),
        };
        if !matches!(value, Value::Undefined) {
            let name = ICC_TAG_NAMES.binary_search_by_key(&code.as_str(), |(other, _)| *other).map(|index| ICC_TAG_NAMES[index].1.to_string());
            output.set(name.unwrap_or(code), value);
        }
    }
    Ok(output)
}
/// Names in several languages. Real profiles have about 40, so a forged number is not followed.
fn translations(view: View, start: usize) -> Read<Value> {
    let (count, size) = (view.u32(start + 8)?, view.u32(start + 12)?);
    if count > 256 || (count > 1 && size < 12) {
        return Err(Damaged);
    }
    let mut names = Vec::new();
    for index in 0..count {
        let entry = start + 16 + index * size;
        let (language, country) = (utf8(view.bytes(entry, 2)?), utf8(view.bytes(entry + 2, 2)?));
        let (length, from) = (view.u32(entry + 4)?, start + view.u32(entry + 8)?);
        let units = (0..length).step_by(2).map(|index| from + index).take_while(|position| *position < view.len).map(|position| view.u16(position).map(|unit| unit as u16)).collect::<Read<Vec<_>>>()?;
        if units.len() > MAX_CHARACTERS {
            return Err(Damaged);
        }
        let text = text_value(&String::from_utf16_lossy(&units));
        if count == 1 {
            return Ok(text);
        }
        let mut name = Object::new();
        name.set("lang", language);
        name.set("country", country);
        name.set("text", text);
        names.push(Value::Obj(name));
    }
    Ok(Value::Arr(names))
}

// ---------------------------------------------------------------- Headers of JPEG and PNG files

const MAX_SEGMENT: usize = 65536;
/// Part of a file from `start`, for a segment that says it has `size` bytes.
fn segment_view<'a>(file: View<'a>, start: usize, size: Option<usize>) -> Read<View<'a>> {
    let wanted = match size.ok_or(Damaged)? {
        0 => MAX_SEGMENT,
        size => size,
    };
    if file.len > start + wanted { Ok(file.part(start, wanted)) } else { Err(Damaged) }
}

/// Reads JFIF headers, colour profiles and IPTC from a JPEG file.
pub fn read_jpeg(data: &[u8]) -> Blocks {
    jpeg(View::new(data)).unwrap_or(Blocks { failed: true, ..Default::default() })
}
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Jfif,
    Icc,
    Iptc,
}
fn jpeg(file: View) -> Read<Blocks> {
    let mut found: Vec<(Kind, View)> = Vec::new();
    let mut several_parts = false;
    let (mut offset, end) = (0, file.len.saturating_sub(2));
    while offset < end {
        if file.u8(offset)? != 255 {
            offset += 1;
            continue;
        }
        let marker = file.u8(offset + 1)?;
        if !matches!(marker, 0xe0..=0xef | 0xc0 | 0xc2 | 0xc4 | 0xdb | 0xdd | 0xda | 0xfe) {
            offset += 1;
            continue;
        }
        let length = file.u16(offset + 2)?;
        if marker == 0xda {
            break;
        }
        let header = match marker {
            0xe0 if file.bytes(offset + 4, 5)? == b"JFIF\0" => Some((Kind::Jfif, 9)),
            0xe2 if file.bytes(offset + 4, 4)? == b"ICC_" => {
                several_parts |= file.u8(offset + 17)? > 1;
                Some((Kind::Icc, 18))
            }
            0xed if file.bytes(offset + 4, 9)? == b"Photoshop" => iptc_start(file, offset, length)?.map(|size| (Kind::Iptc, size)),
            _ => None,
        };
        if let Some((kind, header)) = header {
            found.push((kind, segment_view(file, offset + header, (length + 2).checked_sub(header))?));
        }
        offset += length + 2;
    }
    let mut blocks = Blocks::default();
    let joined: Vec<u8>;
    if several_parts {
        joined = found.iter().filter(|(kind, _)| *kind == Kind::Icc).flat_map(|(_, view)| &view.buffer[view.start..view.start + view.len]).copied().collect();
        if let Some((_, view)) = found.iter_mut().find(|(kind, _)| *kind == Kind::Icc) {
            *view = View::new(&joined);
        }
    }
    let mut done: Vec<Kind> = Vec::new();
    for (kind, view) in found {
        // Only the first block of each kind counts.
        if done.contains(&kind) {
            continue;
        }
        done.push(kind);
        let (name, result) = match kind {
            Kind::Jfif => ("jfif", jfif(view)),
            Kind::Icc => ("icc", icc(view)),
            Kind::Iptc => ("iptc", iptc(view)),
        };
        match result {
            Ok(output) => blocks.output.set(name, output),
            Err(Damaged) => blocks.failed = true,
        }
    }
    Ok(blocks)
}
/// Photoshop blocks hold many resources. Returns the distance from the start of the segment to its IPTC data.
fn iptc_start(file: View, offset: usize, length: usize) -> Read<Option<usize>> {
    for index in 0..length {
        let at = offset + index;
        if file.u8(at)? == 0x38 && file.u32(at)? == 0x3842_494d && file.u16(at + 4)? == 0x0404 {
            let name = file.u8(at + 7)?;
            let name = if name == 0 { 4 } else { name + name % 2 };
            return Ok(Some(index + 8 + name));
        }
    }
    Ok(None)
}
fn jfif(view: View) -> Read<Object> {
    let mut output = Object::new();
    for (name, value) in [
        ("JFIFVersion", view.u16(0)?),
        ("ResolutionUnit", view.u8(2)?),
        ("XResolution", view.u16(3)?),
        ("YResolution", view.u16(5)?),
        ("ThumbnailWidth", view.u8(7)?),
        ("ThumbnailHeight", view.u8(8)?),
    ] {
        output.set(name, value as u32);
    }
    Ok(output)
}

/// Reads the header of a PNG file and the name of its colour profile.
pub fn read_png(data: &[u8]) -> Blocks {
    png(View::new(data)).unwrap_or(Blocks { failed: true, ..Default::default() })
}
fn png(file: View) -> Read<Blocks> {
    let (mut header, mut profile) = (None, None);
    let mut offset = 8;
    while offset < file.len {
        let (size, start) = (file.u32(offset)?, offset + 8);
        let kind = file.bytes(offset + 4, 4)?;
        file.u32(offset + 4)?;
        let slot = match kind {
            b"IHDR" => Some(&mut header),
            b"iCCP" => Some(&mut profile),
            _ => None,
        };
        if let Some(slot) = slot {
            let view = segment_view(file, start, Some(size))?;
            slot.get_or_insert(view);
        }
        offset = start + size + 4;
    }
    let mut blocks = Blocks::default();
    let Some(header) = header else { return Ok(blocks) };
    let mut name = None;
    if let Some(profile) = profile {
        match profile.bytes(0, 81) {
            Ok(start) => name = start[..80].split(|byte| *byte == 0).next().map(utf8),
            Err(Damaged) => blocks.failed = true,
        }
    }
    let fields = || -> Read<Object> {
        let mut output = Object::new();
        output.set("ImageWidth", header.u32(0)? as u32);
        output.set("ImageHeight", header.u32(4)? as u32);
        for (index, name) in ["BitDepth", "ColorType", "Compression", "Filter", "Interlace"].into_iter().enumerate() {
            output.set(name, header.u8(8 + index)? as u32);
        }
        Ok(output)
    };
    match fields() {
        Ok(mut output) => {
            if let Some(name) = name {
                output.set("ProfileName", name);
            }
            blocks.output.set("ihdr", output);
        }
        Err(Damaged) => blocks.failed = true,
    }
    Ok(blocks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exif_block(entries: &[(u16, u16, u32, [u8; 4])], data: &[u8]) -> Vec<u8> {
        let mut out = b"II\x2a\0\x08\0\0\0".to_vec();
        out.extend((entries.len() as u16).to_le_bytes());
        for (tag, kind, count, value) in entries {
            out.extend(tag.to_le_bytes());
            out.extend(kind.to_le_bytes());
            out.extend(count.to_le_bytes());
            out.extend(value);
        }
        out.extend([0; 4]);
        out.extend(data);
        out
    }
    #[test]
    fn dates_and_versions_become_readable() {
        assert_eq!(date(Value::str("2024:01:02 03:04:05")).to_text(), "2024:01:02 03:04:05");
        assert_eq!(date(Value::str("2024:01:02")), Value::str("2024:01:02"));
        assert_eq!(date(Value::str("2024-01-02 UTC")).to_text(), "2024:01:02 00:00:00");
        assert_eq!(date(Value::Num(5.0)), Value::Undefined);
        assert_eq!(version(Value::Bytes(b"0230"[..].into())).ok(), Some(Value::str("2.3")));
        assert_eq!(version(Value::Bytes(b"0221"[..].into())).ok(), Some(Value::str("2.2.1")));
        assert_eq!(windows_text(Value::Bytes(b"A\0b\0\0\0"[..].into())).ok(), Some(Value::str("Ab")));
    }
    #[test]
    fn iptc_stored_as_numbers_is_read() {
        let block = exif_block(&[(0x010f, 2, 4, *b"Cam\0"), (IPTC, 4, 2, 38u32.to_le_bytes())], b"\x1c\x02\x69\0\x02Hi\0");
        let blocks = read_tiff(&block, false);
        assert!(!blocks.failed);
        assert_eq!(blocks.output.object("iptc").and_then(|iptc| iptc.get("Headline")), Some(&Value::str("Hi")));
        assert_eq!(blocks.output.object("ifd0").and_then(|main| main.get("Make")), Some(&Value::str("Cam")));
    }
    #[test]
    fn entries_that_share_data_cannot_fill_the_memory() {
        let entries: Vec<_> = (0..60_000u32).map(|tag| (tag as u16 | 1, 2, 720_000, 8u32.to_le_bytes())).collect();
        let started = std::time::Instant::now();
        assert!(read_tiff(&exif_block(&entries, &[]), false).failed);
        assert!(started.elapsed().as_secs() < 5);
    }
}
