//! Finds personal data in parsed metadata: locations, serial numbers, names, and traces of the computer that was used.

use crate::provenance::normalize_key;
use crate::text::{is_space, length};
use crate::value::{Object, Value, parse_json};

#[derive(Clone, Debug)]
pub struct Issue {
    pub id: String,
    pub severity: &'static str,
    pub title: &'static str,
    pub description: String,
    pub tag_key: String,
    pub value: String,
    pub category: &'static str,
}
#[derive(Clone, Debug, Default)]
pub struct Privacy {
    /// Set when a part of the file could not be checked.
    pub warning: Option<&'static str>,
    pub score: u32,
    pub issues: Vec<Issue>,
    pub has_gps: bool,
    pub has_device_serial: bool,
    pub has_personal_info: bool,
    pub has_software_info: bool,
}
impl Privacy {
    pub fn risk_level(&self) -> &'static str {
        if self.has_gps || self.score >= 60 {
            "HIGH"
        } else if self.score >= 20 {
            "MEDIUM"
        } else {
            "LOW"
        }
    }
    pub fn to_value(&self) -> Value {
        let mut out = Object::new();
        out.set("score", self.score);
        out.set("riskLevel", self.risk_level());
        let issues = self.issues.iter().map(|issue| {
            let mut out = Object::new();
            for (key, value) in [
                ("id", issue.id.as_str()),
                ("severity", issue.severity),
                ("title", issue.title),
                ("description", &issue.description),
                ("tagKey", &issue.tag_key),
                ("value", &issue.value),
                ("category", issue.category),
            ] {
                out.set(key, value);
            }
            Value::Obj(out)
        });
        out.set("issues", Value::Arr(issues.collect()));
        out.set("hasGps", self.has_gps);
        out.set("hasDeviceSerial", self.has_device_serial);
        out.set("hasPersonalInfo", self.has_personal_info);
        out.set("hasSoftwareInfo", self.has_software_info);
        if let Some(warning) = self.warning {
            out.set("inspectionWarning", warning);
        }
        out.into()
    }
}

const GPS: [&str; 8] = ["latitude", "longitude", "gpslatitude", "gpslongitude", "gpsposition", "gpsaltitude", "gpsdestlatitude", "gpsdestlongitude"];
struct Rule {
    key: &'static str,
    title: &'static str,
    severity: &'static str,
    category: &'static str,
}
const fn rule(category: &'static str, key: &'static str, title: &'static str, severity: &'static str) -> Rule {
    Rule { key, title, severity, category }
}
const RULES: [Rule; 16] = [
    rule("DEVICE", "cameraserialnumber", "Camera Body Serial Number", "HIGH"),
    rule("DEVICE", "bodyserialnumber", "Body Serial Number", "HIGH"),
    rule("DEVICE", "lensserialnumber", "Lens Serial Number", "MEDIUM"),
    rule("DEVICE", "serialnumber", "Hardware Serial Number", "HIGH"),
    rule("DEVICE", "internalserialnumber", "Internal Serial Number", "HIGH"),
    rule("DEVICE", "cameraownername", "Camera Registered Owner", "MEDIUM"),
    rule("DEVICE", "ownername", "Device Owner Name", "MEDIUM"),
    rule("SOFTWARE", "hostcomputer", "Host Machine Name / OS", "MEDIUM"),
    rule("SOFTWARE", "software", "Software / Editing Suite", "LOW"),
    rule("SOFTWARE", "processingsoftware", "Processing Pipeline Software", "LOW"),
    rule("SOFTWARE", "originalrawfilename", "Original Raw File Path", "MEDIUM"),
    rule("SOFTWARE", "documentname", "Document / File Hierarchy", "LOW"),
    rule("PERSONAL", "artist", "Author / Artist Name", "LOW"),
    rule("PERSONAL", "creator", "Content Creator", "LOW"),
    rule("PERSONAL", "byline", "By-line Attribution", "LOW"),
    rule("PERSONAL", "xpauthor", "Windows Author Tag", "LOW"),
];

/// The last value found for each name that a rule looks for, wherever it is nested.
#[derive(Default)]
struct Search {
    found: Vec<(&'static str, String, Value)>,
}
impl Search {
    fn keep(&mut self, name: &str, path: &str, value: &Value) {
        let Some(key) = GPS.iter().copied().chain(RULES.iter().map(|rule| rule.key)).find(|key| *key == name) else { return };
        self.found.retain(|(other, ..)| *other != key);
        self.found.push((key, path.to_string(), value.clone()));
    }
    fn get(&self, key: &str) -> Option<(&str, &Value)> {
        self.found.iter().find(|(other, ..)| *other == key).map(|(_, path, value)| (path.as_str(), value))
    }
    fn object(&mut self, object: &Object, path: &str, depth: usize) {
        if depth <= 12 {
            object.iter().for_each(|(key, value)| self.field(key, value, path, depth));
        }
    }
    /// Lists and objects. Dates and binary data have no names to look at.
    fn nested(&mut self, value: &Value, path: &str, depth: usize) {
        match value {
            Value::Obj(object) => self.object(object, path, depth),
            Value::Arr(items) if depth <= 12 => items.iter().enumerate().for_each(|(index, item)| self.field(&index.to_string(), item, path, depth)),
            _ => {}
        }
    }
    fn field(&mut self, key: &str, value: &Value, parent: &str, depth: usize) {
        if value.is_missing() || value.is_binary() {
            return;
        }
        let path = if parent.is_empty() { key.to_string() } else { format!("{parent}.{key}") };
        if let Value::Obj(object) = value {
            return self.object(object, &path, depth + 1);
        }
        let empty = match value {
            Value::Str(text) => text.is_empty(),
            Value::Arr(items) => items.is_empty(),
            _ => false,
        };
        if !empty {
            self.keep(&normalize_key(key), &path, value);
        }
        self.keep(&path.to_lowercase(), &path, value);
        match value {
            Value::Str(text) if text.trim_start_matches(is_space).starts_with(['[', '{']) && length(text) < 2_000_000 => {
                if let Some(parsed) = parse_json(text) {
                    self.nested(&parsed, &path, depth + 1);
                }
            }
            Value::Arr(items) => items.iter().enumerate().for_each(|(index, item)| self.nested(item, &format!("{path}.{index}"), depth + 1)),
            _ => {}
        }
    }
}

/// Searches the metadata that is shown, then the fields that were read from the file itself, which count more. When these
/// are not given, they are the shown ones apart from PNG text.
pub fn analyze_privacy(metadata: &Object, native: Option<&Object>) -> Privacy {
    let mut search = Search::default();
    search.object(metadata, "", 0);
    match native {
        Some(native) => search.object(native, "", 0),
        None => metadata.iter().filter(|(key, _)| !matches!(key.as_str(), "pngChunks" | "pngUnreadable")).for_each(|(key, value)| search.field(key, value, "", 0)),
    }
    let mut privacy = Privacy::default();
    if let Some((key, (path, value))) = GPS.iter().find_map(|key| search.get(key).map(|found| (key, found))) {
        privacy.has_gps = true;
        privacy.issues.push(Issue {
            id: format!("gps-{key}"),
            severity: "HIGH",
            title: "Geographic Location Exposed",
            description: format!("Precise GPS coordinates ({path}) leak the exact physical capture location."),
            tag_key: path.into(),
            value: value.to_text(),
            category: "GPS",
        });
    }
    for rule in &RULES {
        let Some((path, value)) = search.get(rule.key).filter(|(_, value)| value.is_truthy()) else { continue };
        let (id, description, flag) = match rule.category {
            "DEVICE" => ("device", "Hardware identifier exposes unique device signature for cross-image tracking.", &mut privacy.has_device_serial),
            "SOFTWARE" => ("sw", "Exposes operating system, machine hostname, or software build version.", &mut privacy.has_software_info),
            _ => ("pii", "Identifies creator personal name or handle. Keep if intending copyright attribution.", &mut privacy.has_personal_info),
        };
        *flag = true;
        privacy.issues.push(Issue {
            id: format!("{id}-{}", rule.key),
            severity: rule.severity,
            title: rule.title,
            description: description.into(),
            tag_key: path.into(),
            value: value.to_text(),
            category: rule.category,
        });
    }
    let points = |found: bool, points: u32| if found { points } else { 0 };
    privacy.score = points(privacy.has_gps, 55) + points(privacy.has_device_serial, 25) + points(privacy.has_software_info, 12) + points(privacy.has_personal_info, 8);
    privacy
}
