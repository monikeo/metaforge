//! Metadata values, with the rules JavaScript uses for them.
//!
//! MetaForge stores a JSON copy of the fields it knows inside the image. The web engine and this one must write the same
//! bytes, so property order, number formatting and JSON escaping follow JavaScript exactly.

use std::sync::Arc;

use indexmap::IndexMap;

use crate::text::format_date;

/// A date and time without a zone, in milliseconds. EXIF stores local wall-clock time.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Date(pub i64);

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Value {
    /// A field that is present without a value. JSON leaves it out.
    #[default]
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Value>),
    /// Binary data, such as MakerNotes.
    Bytes(Arc<[u8]>),
    /// A list of numbers from an EXIF tag. JavaScript keeps these in typed arrays, which JSON copies leave out.
    Numbers(Vec<f64>),
    Date(Date),
    Obj(Object),
}

impl Value {
    pub fn str(text: impl Into<String>) -> Self {
        Value::Str(text.into())
    }
    pub fn as_str(&self) -> Option<&str> {
        if let Value::Str(text) = self { Some(text) } else { None }
    }
    pub fn as_object(&self) -> Option<&Object> {
        if let Value::Obj(object) = self { Some(object) } else { None }
    }
    pub fn is_missing(&self) -> bool {
        matches!(self, Value::Undefined | Value::Null)
    }
    /// Binary data and number lists, which are never searched or stored as text.
    pub fn is_binary(&self) -> bool {
        matches!(self, Value::Bytes(_) | Value::Numbers(_))
    }
    /// What JavaScript treats as true.
    pub fn is_truthy(&self) -> bool {
        match self {
            Value::Undefined | Value::Null => false,
            Value::Bool(value) => *value,
            Value::Num(value) => *value != 0.0 && !value.is_nan(),
            Value::Str(text) => !text.is_empty(),
            _ => true,
        }
    }
    /// The text JavaScript shows for a value.
    pub fn to_text(&self) -> String {
        match self {
            Value::Undefined => "undefined".into(),
            Value::Null => "null".into(),
            Value::Bool(value) => value.to_string(),
            Value::Num(value) => number_text(*value),
            Value::Str(text) => text.clone(),
            Value::Arr(items) => items.iter().map(|item| if item.is_missing() { String::new() } else { item.to_text() }).collect::<Vec<_>>().join(","),
            Value::Bytes(bytes) => bytes.iter().map(u8::to_string).collect::<Vec<_>>().join(","),
            Value::Numbers(numbers) => numbers.iter().map(|value| number_text(*value)).collect::<Vec<_>>().join(","),
            Value::Date(date) => format_date(*date),
            Value::Obj(_) => "[object Object]".into(),
        }
    }
}
impl From<&str> for Value {
    fn from(text: &str) -> Self {
        Value::Str(text.to_string())
    }
}
impl From<String> for Value {
    fn from(text: String) -> Self {
        Value::Str(text)
    }
}
impl From<bool> for Value {
    fn from(value: bool) -> Self {
        Value::Bool(value)
    }
}
impl From<u64> for Value {
    fn from(value: u64) -> Self {
        Value::Num(value as f64)
    }
}
impl From<u32> for Value {
    fn from(value: u32) -> Self {
        Value::Num(f64::from(value))
    }
}

/// Whole numbers sort in front of other property names in JavaScript.
fn index_key(key: &str) -> Option<u32> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 10 || !bytes.iter().all(u8::is_ascii_digit) || (bytes[0] == b'0' && bytes.len() > 1) {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

/// An object whose properties keep the order JavaScript gives them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Object(IndexMap<String, Value>);

impl Object {
    pub fn new() -> Self {
        Self::default()
    }
    /// Sets a property. An existing one keeps its position.
    pub fn set(&mut self, key: impl Into<String>, value: impl Into<Value>) {
        let (key, value) = (key.into(), value.into());
        if let Some(slot) = self.0.get_mut(&key) {
            *slot = value;
        } else if let Some(index) = index_key(&key) {
            let at = self.0.partition_point(|other, _| index_key(other).is_some_and(|other| other < index));
            self.0.shift_insert(at, key, value);
        } else {
            self.0.insert(key, value);
        }
    }
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.get(key)
    }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut Value> {
        self.0.get_mut(key)
    }
    /// The object stored under `key`, if there is one.
    pub fn object(&self, key: &str) -> Option<&Object> {
        self.0.get(key).and_then(Value::as_object)
    }
    pub fn object_mut(&mut self, key: &str) -> Option<&mut Object> {
        if let Some(Value::Obj(object)) = self.0.get_mut(key) { Some(object) } else { None }
    }
    pub fn has(&self, key: &str) -> bool {
        self.0.contains_key(key)
    }
    pub fn remove(&mut self, key: &str) -> Option<Value> {
        self.0.shift_remove(key)
    }
    pub fn retain(&mut self, keep: impl FnMut(&String, &mut Value) -> bool) {
        self.0.retain(keep);
    }
    pub fn iter(&self) -> impl DoubleEndedIterator<Item = (&String, &Value)> {
        self.0.iter()
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    /// `{ ...self, ...other }`
    pub fn extend(&mut self, other: Object) {
        for (key, value) in other.0 {
            self.set(key, value);
        }
    }
    /// `{ ...first, ...self }`
    pub fn prepend(&mut self, first: Object) {
        let own = std::mem::replace(self, first);
        self.extend(own);
    }
}
impl IntoIterator for Object {
    type Item = (String, Value);
    type IntoIter = indexmap::map::IntoIter<String, Value>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}
impl From<Object> for Value {
    fn from(object: Object) -> Self {
        Value::Obj(object)
    }
}

/// The shortest text that reads back as the same number, laid out as JavaScript does.
pub fn number_text(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if value == 0.0 {
        return "0".into();
    }
    if value.fract() == 0.0 && value.abs() < 1e15 {
        return (value as i64).to_string();
    }
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits: String = mantissa.chars().filter(|character| *character != '.').collect();
    let (count, point) = (digits.len() as i32, exponent.parse::<i32>().unwrap_or(0) + 1);
    let zeros = |count: i32| "0".repeat(count.max(0) as usize);
    let body = if count <= point && point <= 21 {
        digits + &zeros(point - count)
    } else if 0 < point && point <= 21 {
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", zeros(-point))
    } else {
        let sign = if point > 0 { '+' } else { '-' };
        let tail = if count > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{tail}e{sign}{}", &digits[..1], (point - 1).abs())
    };
    if value < 0.0 { format!("-{body}") } else { body }
}

/// Reads a number the way `Number(text)` does.
pub fn text_number(text: &str) -> f64 {
    let text = crate::text::trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return if digits.starts_with(['+', '-']) { f64::NAN } else { u64::from_str_radix(digits, radix).map_or(f64::NAN, |value| value as f64) };
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    if !unsigned.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'.' | b'e' | b'E' | b'+' | b'-')) || !unsigned.bytes().any(|byte| byte.is_ascii_digit()) {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

// ---------------------------------------------------------------- JSON

fn write_text(text: &str, out: &mut String) {
    out.push('"');
    let mut start = 0;
    for (at, byte) in text.bytes().enumerate() {
        let escape: &str = match byte {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            8 => "\\b",
            9 => "\\t",
            10 => "\\n",
            12 => "\\f",
            13 => "\\r",
            0..=31 => "",
            _ => continue,
        };
        out.push_str(&text[start..at]);
        if escape.is_empty() { out.push_str(&format!("\\u{byte:04x}")) } else { out.push_str(escape) }
        start = at + 1;
    }
    out.push_str(&text[start..]);
    out.push('"');
}

/// Appends a value as JSON. Returns false, and writes nothing, for values JSON leaves out.
fn write_json(value: &Value, out: &mut String, skip_binary: bool) -> bool {
    match value {
        Value::Undefined => return false,
        Value::Bytes(_) | Value::Numbers(_) if skip_binary => return false,
        Value::Null => out.push_str("null"),
        Value::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Value::Num(value) => {
            if value.is_finite() { out.push_str(&number_text(*value)) } else { out.push_str("null") }
        }
        Value::Str(text) => write_text(text, out),
        Value::Date(date) => {
            out.push('"');
            out.push_str(&crate::text::iso_date(*date));
            out.push('"');
        }
        Value::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                if !write_json(item, out, skip_binary) {
                    out.push_str("null");
                }
            }
            out.push(']');
        }
        Value::Bytes(bytes) => write_indexed(bytes.iter().map(|byte| f64::from(*byte)), out),
        Value::Numbers(numbers) => write_indexed(numbers.iter().copied(), out),
        Value::Obj(object) => write_object(object, out, skip_binary),
    }
    true
}
fn write_indexed(numbers: impl Iterator<Item = f64>, out: &mut String) {
    out.push('{');
    for (index, number) in numbers.enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str(&format!("\"{index}\":"));
        write_json(&Value::Num(number), out, false);
    }
    out.push('}');
}
fn write_object(object: &Object, out: &mut String, skip_binary: bool) {
    out.push('{');
    let mut first = true;
    for (key, value) in object.iter() {
        let before = out.len();
        if !first {
            out.push(',');
        }
        write_text(key, out);
        out.push(':');
        if write_json(value, out, skip_binary) { first = false } else { out.truncate(before) }
    }
    out.push('}');
}
/// `JSON.stringify(value)`. With `skip_binary`, binary data is left out as if it were missing.
pub fn to_json(value: &Value, skip_binary: bool) -> Option<String> {
    let mut out = String::new();
    write_json(value, &mut out, skip_binary).then_some(out)
}
pub fn object_json(object: &Object, skip_binary: bool) -> String {
    let mut out = String::new();
    write_object(object, &mut out, skip_binary);
    out
}

/// Nesting that ordinary metadata never reaches. Deeper text is treated as text that is not JSON.
const MAX_JSON_DEPTH: usize = 400;

struct Json<'a> {
    text: &'a str,
    at: usize,
}
impl Json<'_> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }
    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }
    fn eat(&mut self, byte: u8) -> Option<()> {
        (self.peek()? == byte).then(|| self.at += 1)
    }
    fn word(&mut self, word: &str, value: Value) -> Option<Value> {
        self.text[self.at..].starts_with(word).then(|| {
            self.at += word.len();
            value
        })
    }
    fn hex(&mut self) -> Option<u16> {
        let digits = self.text.get(self.at..self.at + 4).filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))?;
        self.at += 4;
        u16::from_str_radix(digits, 16).ok()
    }
    fn string(&mut self) -> Option<String> {
        self.eat(b'"')?;
        let mut out = String::new();
        loop {
            let start = self.at;
            while !matches!(self.peek()?, b'"' | b'\\' | 0..=31) {
                self.at += 1;
            }
            out.push_str(&self.text[start..self.at]);
            match self.peek()? {
                b'"' => {
                    self.at += 1;
                    return Some(out);
                }
                b'\\' => {
                    self.at += 2;
                    match self.text.as_bytes().get(self.at - 1)? {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let mut units = vec![self.hex()?];
                            while self.text[self.at..].starts_with("\\u") {
                                self.at += 2;
                                units.push(self.hex()?);
                            }
                            out.push_str(&String::from_utf16_lossy(&units));
                        }
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
    }
    fn number(&mut self) -> Option<Value> {
        let start = self.at;
        let digits = |json: &mut Self| {
            let from = json.at;
            while json.peek().is_some_and(|byte| byte.is_ascii_digit()) {
                json.at += 1;
            }
            (json.at > from).then_some(())
        };
        let _ = self.eat(b'-');
        if self.eat(b'0').is_none() {
            digits(self)?;
        }
        if self.eat(b'.').is_some() {
            digits(self)?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            digits(self)?;
        }
        self.text[start..self.at].parse().ok().map(Value::Num)
    }
    fn value(&mut self, depth: usize) -> Option<Value> {
        if depth > MAX_JSON_DEPTH {
            return None;
        }
        self.space();
        let value = match self.peek()? {
            b'{' => {
                self.at += 1;
                let mut object = Object::new();
                self.space();
                if self.eat(b'}').is_none() {
                    loop {
                        self.space();
                        let key = self.string()?;
                        self.space();
                        self.eat(b':')?;
                        object.set(key, self.value(depth + 1)?);
                        if self.eat(b',').is_none() {
                            self.eat(b'}')?;
                            break;
                        }
                    }
                }
                Value::Obj(object)
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.eat(b']').is_none() {
                    loop {
                        items.push(self.value(depth + 1)?);
                        if self.eat(b',').is_none() {
                            self.eat(b']')?;
                            break;
                        }
                    }
                }
                Value::Arr(items)
            }
            b'"' => Value::Str(self.string()?),
            b't' => self.word("true", Value::Bool(true))?,
            b'f' => self.word("false", Value::Bool(false))?,
            b'n' => self.word("null", Value::Null)?,
            _ => self.number()?,
        };
        self.space();
        Some(value)
    }
}
/// `JSON.parse(text)`, or `None` when the text is not JSON.
pub fn parse_json(text: &str) -> Option<Value> {
    let mut json = Json { text, at: 0 };
    let value = json.value(0)?;
    (json.at == text.len()).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_written_like_javascript() {
        for (value, text) in [
            (0.0, "0"), (-0.0, "0"), (1.0, "1"), (-12.5, "-12.5"), (0.1 + 0.2, "0.30000000000000004"), (1e21, "1e+21"), (123456789012345680000.0, "123456789012345680000"),
            (1e-6, "0.000001"), (1.5e-7, "1.5e-7"), (42.88, "42.88"), (1.0 / 3.0, "0.3333333333333333"), (1.7976931348623157e308, "1.7976931348623157e+308"), (5e-324, "5e-324"), (f64::NAN, "NaN"),
        ] {
            assert_eq!(number_text(value), text);
        }
    }
    #[test]
    fn whole_number_names_come_first() {
        let mut object = Object::new();
        for key in ["b", "10", "a", "2", "01", "4294967295"] {
            object.set(key, true);
        }
        object.set("b", false);
        assert_eq!(object.iter().map(|(key, _)| key.as_str()).collect::<Vec<_>>(), ["2", "10", "b", "a", "01", "4294967295"]);
    }
    #[test]
    fn json_round_trips_and_rejects_damaged_text() {
        let text = r#"{"1":[1,-2.5e-7,null,true],"a":"x\"\\\n\u0001é😀","b":{"c":[]}}"#;
        assert_eq!(to_json(&parse_json(text).unwrap(), false).unwrap(), text);
        assert_eq!(parse_json("\"\\ud83d\\ude00 \\ud83d\""), Some(Value::str("😀 \u{fffd}")));
        for damaged in ["", "{", "[1,]", "{\"a\"}", "01", "1.", "\"a\nb\"", "nul", "[1] x", "\"\\x\"", "+1"] {
            assert_eq!(parse_json(damaged), None, "{damaged}");
        }
        assert_eq!(parse_json(&"[".repeat(100_000)), None);
    }
}
