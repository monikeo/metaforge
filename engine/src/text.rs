//! Text, date and byte helpers. Texts are cut and measured in UTF-16 units, as the web engine does.

use std::borrow::Cow;
use std::io::Read;

use memchr::memmem;

use crate::value::{Date, Value};

// ---------------------------------------------------------------- Bytes

/// The byte at a position, or 0 behind the end.
pub fn at(bytes: &[u8], index: usize) -> u8 {
    bytes.get(index).copied().unwrap_or(0)
}
pub fn slice(bytes: &[u8], from: usize, to: usize) -> &[u8] {
    let to = to.min(bytes.len());
    &bytes[from.min(to)..to]
}
pub fn be16(bytes: &[u8], index: usize) -> usize {
    usize::from(at(bytes, index)) << 8 | usize::from(at(bytes, index + 1))
}
pub fn be32(bytes: &[u8], index: usize) -> usize {
    be16(bytes, index) << 16 | be16(bytes, index + 2)
}
pub fn le16(bytes: &[u8], index: usize) -> usize {
    usize::from(at(bytes, index + 1)) << 8 | usize::from(at(bytes, index))
}
pub fn le32(bytes: &[u8], index: usize) -> usize {
    le16(bytes, index + 2) << 16 | le16(bytes, index)
}
pub fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    memmem::find(haystack, needle).is_some()
}
pub fn crc32(bytes: &[u8]) -> u32 {
    crc32fast::hash(bytes)
}

pub fn utf8(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)).into_owned()
}
const WINDOWS_1252: [char; 32] = [
    '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž', '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}', 'ž', 'Ÿ',
];
/// What browsers call Latin-1 is Windows-1252.
pub fn latin1(bytes: &[u8]) -> String {
    if bytes.is_ascii() {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    bytes.iter().map(|byte| if (0x80..0xa0).contains(byte) { WINDOWS_1252[usize::from(byte - 0x80)] } else { char::from(*byte) }).collect()
}
/// One character for each byte.
pub fn binary_text(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| char::from(*byte)).collect()
}

/// Unpacks zlib data. Fails for damaged data, data after the end, and results above `limit`.
pub fn inflate(bytes: &[u8], limit: usize) -> Option<Vec<u8>> {
    let mut decoder = flate2::bufread::ZlibDecoder::new(bytes);
    let mut out = Vec::new();
    decoder.by_ref().take(limit as u64 + 1).read_to_end(&mut out).ok()?;
    (out.len() <= limit && decoder.total_in() == bytes.len() as u64).then_some(out)
}

// ---------------------------------------------------------------- Text

pub fn is_space(character: char) -> bool {
    matches!(character, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}
pub fn length(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.chars().map(char::len_utf16).sum() }
}
/// The first `count` UTF-16 units. A character that is cut in half becomes a replacement character.
pub fn prefix(text: &str, count: usize) -> Cow<'_, str> {
    if text.len() <= count {
        return Cow::Borrowed(text);
    }
    let mut units = 0;
    for (index, character) in text.char_indices() {
        if units == count {
            return Cow::Borrowed(&text[..index]);
        }
        units += character.len_utf16();
        if units > count {
            return Cow::Owned(format!("{}\u{fffd}", &text[..index]));
        }
    }
    Cow::Borrowed(text)
}
/// One line, at most 140 characters long.
pub fn preview(text: &str) -> String {
    let flat = collapse(text);
    let flat = trim(&flat);
    if length(flat) > 140 { format!("{}…", prefix(flat, 137)) } else { flat.to_string() }
}
fn collapse(text: &str) -> String {
    let mut out = String::with_capacity(text.len().min(1024));
    let mut space = false;
    for character in text.chars() {
        if is_space(character) {
            if !space {
                out.push(' ');
            }
            space = true;
        } else {
            out.push(character);
            space = false;
        }
    }
    out
}
/// Removes a trailing file extension, but not a dot in a folder name.
pub fn without_extension(path: &str) -> &str {
    match path.rfind(['.', '/']) {
        Some(at) if path.as_bytes()[at] == b'.' && at + 1 < path.len() => &path[..at],
        _ => path,
    }
}

/// Plain text of a metadata value: strings, numbers, XMP language alternatives, or lists of those.
pub fn plain(value: &Value) -> String {
    match value {
        Value::Str(text) => text.clone(),
        Value::Num(_) | Value::Bool(_) => value.to_text(),
        Value::Date(date) => format_date(*date),
        Value::Arr(items) => {
            let preferred = items.iter().find(|item| item.as_object().and_then(|item| item.get("lang")).and_then(Value::as_str) == Some("x-default"));
            match preferred {
                Some(item) => plain(item),
                None => items.iter().map(plain).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(", "),
            }
        }
        Value::Obj(object) => ["value", "x-default"].iter().filter_map(|key| object.get(key)).find(|value| !value.is_missing()).map(plain).unwrap_or_default(),
        _ => String::new(),
    }
}
/// The first candidate that holds text.
pub fn first_text(candidates: &[Option<&Value>]) -> String {
    candidates.iter().flatten().map(|value| trim(&plain(value)).to_string()).find(|text| !text.is_empty()).unwrap_or_default()
}
pub fn text_list(value: Option<&Value>) -> Vec<String> {
    let texts = match value {
        Some(Value::Arr(items)) => items.iter().map(plain).collect(),
        Some(value) => vec![plain(value)],
        None => Vec::new(),
    };
    texts.iter().map(|text| trim(text).to_string()).filter(|text| !text.is_empty()).collect()
}

// ---------------------------------------------------------------- Dates

const DAY: i64 = 86_400_000;

/// Days since 1970 of a date in the Gregorian calendar. Months may be outside 1 to 12 and days outside the month.
pub fn days_from(year: i64, month: i64, day: i64) -> i64 {
    let (year, month) = (year + (month - 1).div_euclid(12), (month - 1).rem_euclid(12) + 1);
    let shifted = if month <= 2 { year - 1 } else { year };
    let era = shifted.div_euclid(400);
    let year_of_era = shifted.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5;
    era * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year - 719_468 + day - 1
}
/// Year, month, day, hours, minutes, seconds.
pub fn parts(date: Date) -> [i64; 6] {
    let (days, time) = (date.0.div_euclid(DAY), date.0.rem_euclid(DAY) / 1000);
    let shifted = days + 719_468;
    let (era, day_of_era) = (shifted.div_euclid(146_097), shifted.rem_euclid(146_097));
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let from_march = (5 * day_of_year + 2) / 153;
    let month = if from_march < 10 { from_march + 3 } else { from_march - 9 };
    [year_of_era + era * 400 + i64::from(month <= 2), month, day_of_year - (153 * from_march + 2) / 5 + 1, time / 3600, time / 60 % 60, time % 60]
}
/// `new Date(year, month - 1, day)` with a time: out-of-range parts roll over, and years below 100 mean 1900 and later.
pub fn date_from(numbers: [f64; 3], time: Option<[f64; 3]>) -> Option<Date> {
    let whole = |value: f64| (value.is_finite() && value.abs() < 1e9).then_some(value.trunc() as i64);
    let (year, month, day) = (whole(numbers[0])?, whole(numbers[1])?, whole(numbers[2])?);
    let year = if (0..100).contains(&year) { year + 1900 } else { year };
    let mut milliseconds = days_from(year, month, day) * DAY;
    if let Some(time) = time {
        milliseconds += ((whole(time[0])? * 60 + whole(time[1])?) * 60 + whole(time[2])?) * 1000;
    }
    (milliseconds.abs() <= 8_640_000_000_000_000).then_some(Date(milliseconds))
}
fn pad(value: i64, width: usize) -> String {
    format!("{:0>width$}", value.to_string())
}
/// EXIF stores local wall-clock time as "YYYY:MM:DD HH:MM:SS".
pub fn format_date(date: Date) -> String {
    let [year, month, day, hours, minutes, seconds] = parts(date);
    format!("{}:{month:02}:{day:02} {hours:02}:{minutes:02}:{seconds:02}", pad(year, 4))
}
pub fn iso_date(date: Date) -> String {
    let [year, month, day, hours, minutes, seconds] = parts(date);
    let year = if (0..=9999).contains(&year) { pad(year, 4) } else { format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs()) };
    format!("{year}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{:03}Z", date.0.rem_euclid(1000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_roll_over_like_the_web_engine() {
        let date = |y, m, d, time| date_from([y, m, d], time).map(format_date);
        assert_eq!(date(2024.0, 2.0, 30.0, Some([25.0, 61.0, 5.0])).unwrap(), "2024:03:02 02:01:05");
        assert_eq!(date(0.0, 0.0, 0.0, Some([0.0; 3])).unwrap(), "1899:11:30 00:00:00");
        assert_eq!(date(1970.0, 1.0, 1.0, None).unwrap(), "1970:01:01 00:00:00");
        assert_eq!(date(2000.0, 2.0, 29.0, None).unwrap(), "2000:02:29 00:00:00");
        assert_eq!(date(f64::NAN, 1.0, 1.0, None), None);
        assert_eq!(iso_date(Date(-1)), "1969-12-31T23:59:59.999Z");
    }
    #[test]
    fn text_is_cut_in_utf16_units() {
        assert_eq!(prefix("ab😀c", 3), "ab\u{fffd}");
        assert_eq!(prefix("ab😀c", 4), "ab😀");
        assert_eq!(length("ab😀c"), 5);
        assert_eq!(without_extension("a.b/c"), "a.b/c");
        assert_eq!(without_extension("a.b/c.tar.gz"), "a.b/c.tar");
        assert_eq!(without_extension("name."), "name.");
    }
    #[test]
    fn unpacking_stops_at_the_limit_and_at_damage() {
        use std::io::Write;
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::best());
        encoder.write_all(&vec![7; 100_000]).unwrap();
        let mut packed = encoder.finish().unwrap();
        assert_eq!(inflate(&packed, 100_000).unwrap().len(), 100_000);
        assert!(inflate(&packed, 99_999).is_none());
        assert!(inflate(&packed[..packed.len() - 3], 200_000).is_none());
        packed.push(0);
        assert!(inflate(&packed, 200_000).is_none());
    }
}
