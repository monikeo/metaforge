//! Runs every step of the engine on a folder of files, for `tests/engine-parity.cjs`. Not part of the app.
//!
//!   parity <folder> <converted.png>             writes <name>.rust.json for every image <name>.bin and archive <name>.zip
//!   parity <file> <converted.png> <edit>        writes the edited image, or the archive cleaned with option set 0, 1 or 2

use std::io::Write;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use metaforge_engine::batch::{Job, Limits, Options, clean_zip};
use metaforge_engine::cleaner::{Edit, Edited, Level, apply};
use metaforge_engine::container::Image;
use metaforge_engine::reader::scan_image;
use metaforge_engine::text::crc32;
use metaforge_engine::value::{Object, object_json};
use metaforge_engine::writer::Convert;

const EDITS: [(&str, Edit); 9] = [
    ("strip-all", Edit::RemoveAll),
    ("social", Edit::ForSocial),
    ("remove-gps", Edit::RemoveLocation),
    ("remove-serials", Edit::RemoveSerials),
    ("ai", Edit::RemoveAi { level: Level::Ai, keep_attribution: true }),
    ("private", Edit::RemoveAi { level: Level::Private, keep_attribution: true }),
    ("private-anonymous", Edit::RemoveAi { level: Level::Private, keep_attribution: false }),
    ("all", Edit::RemoveAi { level: Level::All, keep_attribution: true }),
    ("all-anonymous", Edit::RemoveAi { level: Level::All, keep_attribution: false }),
];

/// Stands in for the decoder: every converted picture becomes the same PNG.
struct Fixed(Vec<u8>);
impl Convert for Fixed {
    fn to_png(&self, _: &[u8]) -> Result<Vec<u8>, String> {
        Ok(self.0.clone())
    }
}

fn guarded<T>(run: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    catch_unwind(AssertUnwindSafe(run)).unwrap_or_else(|_| Err("PANIC".into()))
}
fn failed(message: String) -> Object {
    let mut out = Object::new();
    out.set("error", message);
    out
}
fn describe(result: Result<Edited, String>) -> Object {
    let Edited { bytes, scan } = match result {
        Ok(edited) => edited,
        Err(message) => return failed(message),
    };
    let mut out = Object::new();
    out.set("size", bytes.len() as u64);
    out.set("crc", crc32(&bytes));
    out.set("scan", scan.into_value());
    out
}
fn inspect(bytes: &[u8], convert: &Fixed) -> Object {
    let started = Instant::now();
    let mut out = Object::new();
    let image = match guarded(|| Image::parse(bytes)) {
        Ok(image) => image,
        Err(message) => return failed(message),
    };
    let scan = match guarded(|| Ok(scan_image(&image))) {
        Ok(scan) => scan,
        Err(message) => return failed(message),
    };
    let raw = scan.raw.clone();
    out.set("scan", scan.into_value());
    let mut edits = Object::new();
    for (name, edit) in EDITS {
        edits.set(name, describe(guarded(|| apply(&image, &raw, edit, convert))));
    }
    out.set("edits", edits);
    out.set("milliseconds", started.elapsed().as_millis() as u64);
    out
}

const ZIP_OPTIONS: [Options; 3] = [
    Options { level: Level::Ai, keep_attribution: true, escalate: true, drop_system_files: true, drop_ai_sidecars: true },
    Options { level: Level::Private, keep_attribution: false, escalate: false, drop_system_files: false, drop_ai_sidecars: false },
    Options { level: Level::All, keep_attribution: false, escalate: true, drop_system_files: true, drop_ai_sidecars: true },
];
fn inspect_archive(path: &Path, convert: &Fixed) {
    let (source, name) = (std::fs::read(path).expect("file"), path.file_name().expect("name").to_string_lossy());
    for (index, options) in ZIP_OPTIONS.into_iter().enumerate() {
        // Several threads must give the same archive as one.
        let job = Job { options, limits: Limits::WEB, convert, cancel: &AtomicBool::new(false), progress: &|_| {}, threads: 1 + index * 2 };
        let out = match guarded(|| clean_zip(&source, &name, Vec::new(), &job).map_err(|stop| stop.to_string())) {
            Ok((bytes, report)) => {
                let mut out = Object::new();
                out.set("crc", crc32(&bytes));
                out.set("report", report.to_value());
                out
            }
            Err(message) => failed(message),
        };
        std::fs::write(path.with_file_name(format!("{name}-{index}.rust.json")), object_json(&out, false)).expect("result");
    }
}

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let (target, convert) = (Path::new(&arguments[0]), Fixed(std::fs::read(&arguments[1]).expect("converted image")));
    if let Some(name) = arguments.get(2) {
        let bytes = std::fs::read(target).expect("file");
        if let Some(options) = name.parse::<usize>().ok().and_then(|index| ZIP_OPTIONS.get(index)) {
            let job = Job { options: *options, limits: Limits::WEB, convert: &convert, cancel: &AtomicBool::new(false), progress: &|_| {}, threads: 1 };
            let (cleaned, _) = clean_zip(&bytes, "archive.zip", Vec::new(), &job).expect("cleaned archive");
            return std::io::stdout().write_all(&cleaned).expect("output");
        }
        let image = Image::parse(&bytes).expect("image");
        let edit = EDITS.iter().find(|(other, _)| other == name).expect("edit").1;
        let edited = apply(&image, &scan_image(&image).raw, edit, &convert).expect("edited file");
        return std::io::stdout().write_all(&edited.bytes).expect("output");
    }
    let files: Vec<PathBuf> = std::fs::read_dir(target).expect("folder").filter_map(|entry| Some(entry.ok()?.path())).filter(|path| path.extension().is_some_and(|extension| extension == "bin" || extension == "zip")).collect();
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..std::thread::available_parallelism().map_or(4, |threads| threads.get().min(8)) {
            scope.spawn(|| {
                while let Some(path) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                    if path.extension().is_some_and(|extension| extension == "zip") {
                        inspect_archive(path, &convert);
                        continue;
                    }
                    let result = inspect(&std::fs::read(path).expect("file"), &convert);
                    std::fs::write(path.with_extension("rust.json"), object_json(&result, false)).expect("result");
                }
            });
        }
    });
}
