//! Text patterns, written as in the web engine and matched with the rules of JavaScript.

use regex::{Regex, RegexSet};

/// What `\s` matches in JavaScript.
const SPACE: &str = r"\t-\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";

/// Rewrites a JavaScript pattern. Letters, digits and word boundaries are ASCII there, while `\s` and lists of excluded
/// characters cover all of Unicode.
fn translate(pattern: &str, ignore_case: bool) -> String {
    let mut out = String::from(if ignore_case { "(?i-u)" } else { "(?-u)" });
    let mut rest = pattern;
    while let Some(first) = rest.chars().next() {
        let length = if rest.starts_with('\\') {
            1 + rest[1..].chars().next().map_or(0, char::len_utf8)
        } else if first == '[' {
            let mut end = 1;
            while !rest[end..].starts_with(']') {
                end += if rest[end..].starts_with('\\') { 2 } else { rest[end..].chars().next().map_or(1, char::len_utf8) };
            }
            end + 1
        } else {
            first.len_utf8()
        };
        let (part, next) = rest.split_at(length);
        rest = next;
        if part == r"\s" {
            out.push_str(&format!("(?u-i:[{SPACE}])"));
        } else if first == '[' && (part.starts_with("[^") || part.contains(r"\s") || !part.is_ascii()) {
            // In lists the space class may not stand next to a hyphen that is meant literally.
            let part = part.replace(r"\s", SPACE);
            let part = part.strip_suffix("-]").map_or(part.clone(), |start| format!(r"{start}\-]"));
            out.push_str(&format!("(?u-i:{part})"));
        } else if !part.is_ascii() {
            out.push_str(&format!("(?u-i:{part})"));
        } else {
            out.push_str(part);
        }
    }
    out
}
/// A pattern that ignores upper and lower case. All patterns are constants, and a test compiles every one of them.
pub fn any_case(pattern: &str) -> Regex {
    Regex::new(&translate(pattern, true)).expect("built-in pattern")
}
pub fn exact(pattern: &str) -> Regex {
    Regex::new(&translate(pattern, false)).expect("built-in pattern")
}
/// Several patterns that are tried at once. Each says whether it ignores upper and lower case.
pub fn any_of<'a>(patterns: impl IntoIterator<Item = (&'a str, bool)>) -> RegexSet {
    RegexSet::new(patterns.into_iter().map(|(pattern, ignore_case)| translate(pattern, ignore_case))).expect("built-in patterns")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patterns_follow_javascript() {
        assert!(any_case(r"\bdall[\s·._-]?e\b").is_match("a DALL·E b"));
        assert!(any_case(r"\bdall[\s·._-]?e\b").is_match("dall\u{feff}e"));
        assert!(!any_case(r"\bsora\b").is_match("sorark"));
        assert!(any_case(r"\bsora\b").is_match("ésoraé"));
        assert!(!any_case(r"sk").is_match("ſ\u{212a}"));
        assert!(!any_case(r"a\sb").is_match("a\u{85}b"));
        assert_eq!(exact(r"([^,\n]+)").find("é,x").unwrap().as_str(), "é");
        assert!(!exact("Steps").is_match("steps"));
    }
}
