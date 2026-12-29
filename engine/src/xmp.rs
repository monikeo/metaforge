//! A small XMP reader. It walks the XML once from start to end, so the time it needs grows with the size of the packet and
//! not with how the tags are nested or left open.
//!
//! Properties are grouped by namespace prefix, as `{ dc: { title: … }, photoshop: { City: … } }`. Lists become arrays (a
//! list with one item becomes that item), and language alternatives become `{ lang, value }`.

use std::borrow::Cow;

use crate::text::{is_space, trim};
use crate::value::{Object, Value};

const MAX_DEPTH: usize = 64;
const MAX_NODES: usize = 200_000;

/// Replaces character references. Two references that together encode one character are joined.
pub fn decode_xml(text: &str) -> Cow<'_, str> {
    if !text.contains('&') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut high: Option<u16> = None;
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        let (before, tail) = rest.split_at(at);
        if !before.is_empty() && high.take().is_some() {
            out.push('\u{fffd}');
        }
        out.push_str(before);
        match reference(tail) {
            Some((code, length)) => {
                let joined = high.take().map(|first| char::decode_utf16([first, code as u16]).next());
                match (joined, char::from_u32(code)) {
                    (Some(Some(Ok(character))), None) => out.push(character),
                    (joined, character) => {
                        if joined.is_some() {
                            out.push('\u{fffd}');
                        }
                        match character {
                            Some(character) => out.push(character),
                            None if (0xd800..0xdc00).contains(&code) => high = Some(code as u16),
                            None => out.push('\u{fffd}'),
                        }
                    }
                }
                rest = &tail[length..];
            }
            None => {
                if high.take().is_some() {
                    out.push('\u{fffd}');
                }
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    if high.is_some() {
        out.push('\u{fffd}');
    }
    out.push_str(rest);
    Cow::Owned(out)
}
/// Reads the character reference at the start of a text: its code and its length.
fn reference(text: &str) -> Option<(u32, usize)> {
    let end = text.bytes().take(10).position(|byte| byte == b';')?;
    let name = text.get(1..end)?;
    let code = if let Some(number) = name.strip_prefix('#') {
        let (digits, radix, most) = match number.strip_prefix(['x', 'X']) {
            Some(digits) => (digits, 16, 6),
            None => (number, 10, 7),
        };
        if digits.is_empty() || digits.len() > most || !digits.chars().all(|digit| digit.is_digit(radix)) {
            return None;
        }
        u32::from_str_radix(digits, radix).ok().filter(|code| *code <= 0x10ffff)?
    } else {
        let character = match name.to_ascii_lowercase().as_str() {
            "lt" => '<',
            "gt" => '>',
            "amp" => '&',
            "quot" => '"',
            "apos" => '\'',
            _ => return None,
        };
        u32::from(character)
    };
    Some((code, end + 1))
}

#[derive(Default)]
struct Node<'a> {
    name: &'a str,
    attributes: Vec<(&'a str, String)>,
    children: Vec<Node<'a>>,
    text: String,
}

/// Attributes of one tag. `source` is the text between the tag name and the closing bracket.
fn read_attributes(source: &str) -> Vec<(&str, String)> {
    let mut attributes = Vec::new();
    let mut rest = source;
    while let Some((name, after)) = rest.split_once('=') {
        let after = after.trim_start_matches(is_space);
        let Some(quote) = after.chars().next().filter(|quote| matches!(quote, '"' | '\'')) else { break };
        let Some((value, next)) = after[1..].split_once(quote) else { break };
        let name = trim(name);
        if !name.is_empty() {
            attributes.push((name, decode_xml(value).into_owned()));
        }
        rest = next;
    }
    attributes
}
/// Position of the bracket that closes a tag, ignoring brackets inside quoted values.
fn tag_end(xml: &str, from: usize) -> Option<usize> {
    let mut quote = 0;
    xml.as_bytes()[from..].iter().position(|byte| {
        if quote != 0 {
            if *byte == quote {
                quote = 0;
            }
        } else if matches!(byte, b'"' | b'\'') {
            quote = *byte;
        } else {
            return *byte == b'>';
        }
        false
    }).map(|at| from + at)
}
fn find(xml: &str, text: &str, from: usize) -> Option<usize> {
    memchr::memmem::find(&xml.as_bytes()[from.min(xml.len())..], text.as_bytes()).map(|at| from + at)
}

fn parse_tree(xml: &str) -> Result<Node<'_>, String> {
    // Open elements. A finished one moves into the element in front of it.
    let mut stack = vec![Node::default()];
    fn close(stack: &mut Vec<Node>, keep: usize) {
        while stack.len() > keep {
            let Some(done) = stack.pop() else { return };
            if let Some(parent) = stack.last_mut() {
                parent.children.push(done);
            }
        }
    }
    let mut nodes = 0;
    let mut at = find(xml, "<", 0);
    while let Some(start) = at {
        let tail = &xml[start..];
        let Some(top) = stack.last_mut() else { break };
        if tail.starts_with("<!--") {
            let Some(end) = find(xml, "-->", start + 4) else { break };
            at = find(xml, "<", end + 3);
            continue;
        }
        if tail.starts_with("<![CDATA[") {
            let Some(end) = find(xml, "]]>", start + 9) else { break };
            top.text.push_str(&xml[start + 9..end]);
            at = find(xml, "<", end + 3);
            continue;
        }
        let Some(end) = tag_end(xml, start + 1) else { break };
        let next = find(xml, "<", end + 1);
        let following = &xml[end + 1..next.unwrap_or(xml.len())];
        let body = &xml[start + 1..end];
        if let Some(name) = body.strip_prefix('/') {
            // A stray closing tag is ignored; a missing one closes with its parent.
            let name = trim(name);
            if let Some(open) = stack.iter().rposition(|node| node.name == name).filter(|open| *open > 0) {
                close(&mut stack, open);
            }
        } else if !body.starts_with(['?', '!']) {
            nodes += 1;
            if nodes > MAX_NODES {
                return Err("The XMP packet has too many elements.".into());
            }
            let (body, closed) = body.strip_suffix('/').map_or((body, false), |body| (body, true));
            let (name, attributes) = body.find(is_space).map_or((body, ""), |split| body.split_at(split));
            let element = Node { name, attributes: read_attributes(attributes), ..Default::default() };
            if closed {
                top.children.push(element);
            } else {
                if stack.len() >= MAX_DEPTH {
                    return Err("The XMP packet is nested too deeply.".into());
                }
                stack.push(element);
            }
        }
        if !following.is_empty()
            && let Some(top) = stack.last_mut()
        {
            top.text.push_str(&decode_xml(following));
        }
        at = next;
    }
    close(&mut stack, 1);
    Ok(stack.pop().unwrap_or_default())
}

fn local_name(name: &str) -> &str {
    name.split_once(':').map_or(name, |(_, local)| local)
}
fn is_property(name: &str) -> bool {
    name.contains(':') && !["xmlns:", "rdf:", "xml:"].iter().any(|prefix| name.starts_with(prefix))
}
/// Names the web engine cannot store.
fn is_unsafe(name: &str) -> bool {
    matches!(name, "__proto__" | "prototype" | "constructor")
}
fn is_empty(value: &Value) -> bool {
    matches!(value, Value::Undefined) || value.as_str() == Some("")
}

/// Attributes that hold properties.
fn own_properties<'a>(node: &'a Node) -> impl Iterator<Item = (&'a str, Value)> {
    node.attributes.iter().filter(|(name, _)| is_property(name)).map(|(name, value)| (*name, Value::str(value)))
}
fn to_value(element: &Node) -> Value {
    if let Some(list) = element.children.iter().find(|child| matches!(child.name, "rdf:Seq" | "rdf:Bag" | "rdf:Alt")) {
        let mut items: Vec<Value> = list.children.iter().map(to_value).filter(|item| !matches!(item, Value::Undefined)).collect();
        return match items.len() {
            0 => Value::Undefined,
            1 => items.remove(0),
            _ => Value::Arr(items),
        };
    }
    let mut properties: Vec<(&str, Value)> = own_properties(element).collect();
    for child in &element.children {
        if child.name == "rdf:Description" {
            properties.extend(own_properties(child));
            properties.extend(child.children.iter().map(|child| (child.name, to_value(child))));
        } else {
            properties.push((child.name, to_value(child)));
        }
    }
    if !properties.is_empty() {
        let mut output = Object::new();
        for (name, value) in properties {
            if !is_empty(&value) && !is_unsafe(local_name(name)) {
                output.set(local_name(name), value);
            }
        }
        return if output.is_empty() { Value::Undefined } else { Value::Obj(output) };
    }
    let attribute = |wanted: &str| element.attributes.iter().find(|(name, _)| *name == wanted).map(|(_, value)| value.as_str());
    let text = Some(trim(&element.text)).filter(|text| !text.is_empty()).or_else(|| attribute("rdf:resource")).unwrap_or_default();
    if text.is_empty() {
        return Value::Undefined;
    }
    match attribute("xml:lang").filter(|lang| !lang.is_empty()) {
        Some(lang) => {
            let mut alternative = Object::new();
            alternative.set("lang", lang);
            alternative.set("value", text);
            Value::Obj(alternative)
        }
        None => Value::str(text),
    }
}

/// Parses an XMP packet into one object per namespace prefix. Fails when the packet is nested too deeply or has too many
/// elements to be ordinary metadata.
pub fn parse_xmp(xml: &str) -> Result<Object, String> {
    fn assign(output: &mut Object, name: &str, value: Value) {
        let Some((prefix, key)) = name.split_once(':') else { return };
        if is_empty(&value) || !is_property(name) || is_unsafe(prefix) || is_unsafe(key) {
            return;
        }
        if !output.has(prefix) {
            output.set(prefix, Object::new());
        }
        if let Some(group) = output.object_mut(prefix)
            && !group.has(key)
        {
            group.set(key, value);
        }
    }
    fn visit(element: &Node, output: &mut Object) {
        if element.name != "rdf:Description" {
            element.children.iter().for_each(|child| visit(child, output));
            return;
        }
        for (name, value) in &element.attributes {
            assign(output, name, Value::str(value));
        }
        for child in &element.children {
            assign(output, child.name, to_value(child));
        }
    }
    let mut output = Object::new();
    visit(&parse_tree(xml)?, &mut output);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::value::object_json;

    fn parsed(body: &str) -> String {
        object_json(&parse_xmp(&format!("<x:xmpmeta><rdf:RDF><rdf:Description {body}</rdf:Description></rdf:RDF></x:xmpmeta>")).unwrap(), false)
    }
    #[test]
    fn lists_languages_and_nested_fields_are_read() {
        assert_eq!(parsed("dc:format='a&amp;b'><dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">T</rdf:li></rdf:Alt></dc:title>"), r#"{"dc":{"format":"a&b","title":{"lang":"x-default","value":"T"}}}"#);
        assert_eq!(parsed("><dc:subject><rdf:Bag><rdf:li>a</rdf:li><rdf:li>b</rdf:li></rdf:Bag></dc:subject>"), r#"{"dc":{"subject":["a","b"]}}"#);
        assert_eq!(parsed("><x:a rdf:parseType='Resource'><x:b>1</x:b><rdf:Description x:c='2'><x:d>3</x:d></rdf:Description></x:a>"), r#"{"x":{"a":{"b":"1","c":"2","d":"3"}}}"#);
    }
    #[test]
    fn character_references_are_decoded_once() {
        assert_eq!(decode_xml("&#x1F600;&#55357;&#56832;&#xD83D;x &amp;lt; &nope; &#1114112;"), "😀😀\u{fffd}x &lt; &nope; &#1114112;");
    }
    #[test]
    fn damaged_packets_end_quickly() {
        assert!(parse_xmp(&"<a:b>".repeat(100)).is_err());
        assert!(parse_xmp(&"<a:b/>".repeat(MAX_NODES + 1)).is_err());
        assert!(parse_xmp("<rdf:Description a:b='1' <").unwrap().is_empty());
        let started = std::time::Instant::now();
        let _ = parse_xmp(&"<a =\"".repeat(400_000));
        assert!(started.elapsed().as_secs() < 5);
    }
}
