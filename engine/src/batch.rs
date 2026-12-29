//! Cleans whole archives and folders. The result has the same folders and file names.
//!
//! Every image is scanned, cleaned at the chosen level, and scanned again; only verified results are written. Images without
//! AI metadata and other files are copied as they are. Operating-system files and AI sidecar files (prompts, captions,
//! workflows, XMP) are left out when those options are on. Several files are processed at once, and written in their
//! original order. Originals are never changed.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Condvar, LazyLock, Mutex, MutexGuard, PoisonError, mpsc};

use regex::Regex;

use crate::cleaner::{Level, cleaning_problem, remove_ai};
use crate::container::{Format, Image};
use crate::pattern::any_case;
use crate::provenance::{RegionKind, Status, generator_in, packet_has_label, text_mentions_ai};
use crate::reader::{Scan, scan, scan_image};
use crate::text::{crc32, trim, utf8, without_extension};
use crate::value::{Object, Value};
use crate::writer::Convert;
use crate::zip::{Archive, Entry, FileSource, OpenError, STORE, Source, Stored, ZipWriter};

#[derive(Clone, Copy, Debug)]
pub struct Options {
    pub level: Level,
    pub keep_attribution: bool,
    /// When a marker survives the chosen level, remove all metadata from that image rather than leave it out.
    pub escalate: bool,
    /// Leave out `__MACOSX` folders, AppleDouble "._" files, .DS_Store, Thumbs.db and desktop.ini.
    pub drop_system_files: bool,
    /// Leave out prompt, caption, workflow and XMP files that belong to an image and carry AI metadata.
    pub drop_ai_sidecars: bool,
}
impl Default for Options {
    fn default() -> Self {
        Options { level: Level::Ai, keep_attribution: true, escalate: true, drop_system_files: true, drop_ai_sidecars: true }
    }
}
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Size of the archive itself.
    pub archive_bytes: u64,
    /// Files across the archive and any nested archives.
    pub entries: usize,
    /// Unpacked bytes across all files, which also stops decompression bombs.
    pub total_bytes: u64,
    pub image_bytes: u64,
    pub other_bytes: u64,
    /// Archives inside archives.
    pub depth: usize,
}
const MB: u64 = 1024 * 1024;
impl Limits {
    /// The limits of the web engine, where everything has to fit in the memory of a browser.
    pub const WEB: Limits = Limits { archive_bytes: 1024 * MB, entries: 10_000, total_bytes: 2048 * MB, image_bytes: 100 * MB, other_bytes: 512 * MB, depth: 3 };
    /// Archives without ZIP64 records hold at most 4 GB and 65,535 files.
    pub const NATIVE: Limits = Limits { archive_bytes: 4095 * MB, entries: 60_000, total_bytes: 16 * 1024 * MB, image_bytes: 256 * MB, other_bytes: 1024 * MB, depth: 3 };
}

/// What happened to a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// AI metadata removed and verified.
    Cleaned,
    /// All metadata removed, after the chosen level left a marker behind.
    Stripped,
    /// No AI metadata. Copied byte for byte.
    Clean,
    /// Another file, copied unchanged.
    Kept,
    /// Left out on purpose (system or AI sidecar file).
    Removed,
    /// Could not be cleaned, and was left out.
    Failed,
    /// A nested archive, cleaned file by file.
    Archive,
}
impl Outcome {
    pub const ALL: [Outcome; 7] = [Outcome::Cleaned, Outcome::Stripped, Outcome::Clean, Outcome::Kept, Outcome::Removed, Outcome::Failed, Outcome::Archive];
    pub fn name(self) -> &'static str {
        ["cleaned", "stripped", "clean", "kept", "removed", "failed", "archive"][self as usize]
    }
}
#[derive(Clone, Debug)]
pub struct FileResult {
    /// Path in the source. Files in nested archives are prefixed with the archive's path.
    pub path: String,
    /// Path in the result. Absent when the file was left out.
    pub output: Option<String>,
    pub outcome: Outcome,
    /// AI markers found before cleaning.
    pub markers: Vec<String>,
    pub generator: Option<String>,
    pub before: u64,
    pub after: Option<u64>,
    pub note: Option<String>,
}
#[derive(Clone, Debug)]
pub struct Report {
    pub source: String,
    pub output: String,
    pub level: Level,
    pub files: Vec<FileResult>,
    /// The archive comment, which other tools can use to record how the files were made. Never copied.
    pub comment: Option<String>,
    pub bytes_before: u64,
    pub bytes_after: u64,
}
impl Report {
    pub fn count(&self, outcome: Outcome) -> usize {
        self.files.iter().filter(|file| file.outcome == outcome).count()
    }
    fn images(&self) -> impl Iterator<Item = &FileResult> {
        self.files.iter().filter(|file| matches!(file.outcome, Outcome::Cleaned | Outcome::Stripped | Outcome::Clean) || (file.outcome == Outcome::Failed && IMAGE_NAME.is_match(&file.path)))
    }
    /// The report in the form the interface shows it.
    pub fn to_value(&self) -> Object {
        let files = self.files.iter().map(|file| {
            let mut out = Object::new();
            out.set("path", file.path.as_str());
            out.set("outcome", file.outcome.name());
            out.set("markers", Value::Arr(file.markers.iter().map(Value::str).collect()));
            out.set("before", file.before);
            for (key, value) in [("generator", &file.generator), ("output", &file.output), ("note", &file.note)] {
                if let Some(value) = value {
                    out.set(key, value.as_str());
                }
            }
            if let Some(after) = file.after {
                out.set("after", after);
            }
            Value::Obj(out)
        });
        let mut counts = Object::new();
        Outcome::ALL.into_iter().for_each(|outcome| counts.set(outcome.name(), self.count(outcome) as u64));
        let mut out = Object::new();
        out.set("source", self.source.as_str());
        out.set("output", self.output.as_str());
        out.set("level", self.level.name());
        out.set("entries", Value::Arr(files.collect()));
        out.set("counts", counts);
        out.set("images", self.images().count() as u64);
        out.set("aiImages", self.images().filter(|file| !file.markers.is_empty()).count() as u64);
        if let Some(comment) = &self.comment {
            out.set("archiveComment", comment.as_str());
        }
        out.set("bytesBefore", self.bytes_before);
        out.set("bytesAfter", self.bytes_after);
        out
    }
}

/// Why no result can be produced at all.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    /// The source cannot be read or exceeds a limit, or the result cannot be written.
    Failed(String),
}
impl std::fmt::Display for Stop {
    fn fmt(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result {
        out.write_str(match self {
            Stop::Cancelled => "Cleaning was cancelled.",
            Stop::Failed(message) => message,
        })
    }
}
/// A problem with one file, or with everything.
enum Problem {
    File(String),
    Everything(Stop),
}
impl From<&'static str> for Problem {
    fn from(message: &'static str) -> Self {
        Problem::File(message.into())
    }
}
impl From<String> for Problem {
    fn from(message: String) -> Self {
        Problem::File(message)
    }
}

pub struct Progress<'a> {
    pub done: usize,
    pub total: usize,
    pub current: &'a str,
}
/// What a job needs besides its files.
pub struct Job<'a> {
    pub options: Options,
    pub limits: Limits,
    pub convert: &'a dyn Convert,
    /// Set by another thread to stop the job. Nothing is left behind.
    pub cancel: &'a AtomicBool,
    pub progress: &'a (dyn Fn(Progress) + Sync),
    /// Files that are processed at once.
    pub threads: usize,
}
/// A useful number of threads. More would mostly wait for the disk and use more memory.
pub fn default_threads() -> usize {
    std::thread::available_parallelism().map_or(4, |threads| threads.get().clamp(1, 8))
}

struct Context<'a> {
    job: &'a Job<'a>,
    files: AtomicUsize,
    bytes: AtomicU64,
    done: AtomicUsize,
}
impl<'a> Context<'a> {
    fn new(job: &'a Job<'a>) -> Self {
        Context { job, files: AtomicUsize::new(0), bytes: AtomicU64::new(0), done: AtomicUsize::new(0) }
    }
    fn check_cancelled(&self) -> Result<(), Stop> {
        if self.job.cancel.load(Relaxed) { Err(Stop::Cancelled) } else { Ok(()) }
    }
    fn started(&self, label: &str) {
        (self.job.progress)(Progress { done: self.done.load(Relaxed), total: self.files.load(Relaxed), current: label });
    }
    /// Counts unpacked bytes of one file against its own limit and the limit for everything.
    fn counter(&self, limit: u64) -> impl FnMut(u64) -> Result<(), Problem> + '_ {
        let mut size = 0;
        move |bytes| {
            size += bytes;
            let total = self.job.limits.total_bytes;
            if self.bytes.fetch_add(bytes, Relaxed) + bytes > total {
                return Err(Problem::Everything(Stop::Failed(format!("The archive expands to more than {}. Split it into smaller archives.", megabytes(total)))));
            }
            if size > limit { Err(too_large(limit)) } else { Ok(()) }
        }
    }
}

// ---------------------------------------------------------------- Names

static IMAGE_NAME: LazyLock<Regex> = LazyLock::new(|| any_case(r"\.(?:jpe?g|jfif|png|apng|webp|avif|tiff?|heic|heif|gif)$"));
static SIDECAR_NAME: LazyLock<Regex> = LazyLock::new(|| any_case(r"\.(?:txt|json|xmp|caption|yaml|yml|toml)$"));
static TEXT_NAME: LazyLock<Regex> = LazyLock::new(|| any_case(r"\.(?:txt|json|xmp|caption|yaml|yml|toml|md|csv|xml|html?)$"));
static SYSTEM_FILE: LazyLock<Regex> = LazyLock::new(|| {
    any_case(r"(?:^|/)(?:__MACOSX(?:/|$)|\.DS_Store$|\._[^/]*$|Thumbs\.db$|ehthumbs\.db$|desktop\.ini$|\.Spotlight-V100(?:/|$)|\.Trashes(?:/|$)|\.fseventsd(?:/|$))")
});
const MAX_TEXT: u64 = 8 * MB;

pub fn is_image_name(path: &str) -> bool {
    IMAGE_NAME.is_match(path)
}
pub fn is_zip_name(path: &str) -> bool {
    path.len() >= 4 && path.is_char_boundary(path.len() - 4) && path[path.len() - 4..].eq_ignore_ascii_case(".zip")
}
fn is_zip_data(bytes: &[u8]) -> bool {
    matches!(bytes, [0x50, 0x4b, 3 | 5, 4 | 6, ..])
}
fn megabytes(bytes: u64) -> String {
    format!("{} MB", (bytes + MB / 2) / MB)
}
fn too_large(limit: u64) -> Problem {
    Problem::File(format!("Larger than {}.", megabytes(limit)))
}
fn thousands(number: usize) -> String {
    let digits = number.to_string();
    digits.char_indices().map(|(index, digit)| if index > 0 && (digits.len() - index).is_multiple_of(3) { format!(",{digit}") } else { digit.to_string() }).collect()
}
fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}
/// "photos.zip" → "photos-clean.zip".
pub fn cleaned_archive_name(name: &str) -> String {
    let stem = without_extension(name.rsplit(['/', '\\']).next().filter(|name| !name.is_empty()).unwrap_or("archive"));
    format!("{}-clean.zip", if stem.is_empty() { "archive" } else { stem })
}
/// A relative path: forward slashes, no drive letters, leading slashes, "." or ".." segments.
pub fn safe_path(name: &str) -> String {
    let name = name.replace('\\', "/");
    let name = if matches!(name.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..]) { &name[2..] } else { &name };
    let segments = name.split('/').map(|segment| trim(&segment.replace(|character| character < ' ', "")).to_string());
    segments.filter(|segment| !matches!(segment.as_str(), "" | "." | "..")).collect::<Vec<_>>().join("/")
}
/// Gives every file a name of its own. Original names keep priority: a converted file, or a second file with the same path,
/// only takes a name nothing else uses.
struct Names {
    reserved: HashSet<String>,
    written: HashSet<String>,
}
impl Names {
    fn new<'a>(paths: impl Iterator<Item = &'a String>) -> Self {
        Names { reserved: paths.map(|path| path.to_lowercase()).collect(), written: HashSet::new() }
    }
    fn unique(&mut self, path: &str, original: &str) -> String {
        let (stem, extension) = path.split_at(without_extension(path).len());
        let mut candidate = path.to_string();
        let mut suffix = 2;
        while self.written.contains(&candidate.to_lowercase()) || (candidate != original && self.reserved.contains(&candidate.to_lowercase())) {
            candidate = format!("{stem}-{suffix}{extension}");
            suffix += 1;
        }
        self.written.insert(candidate.to_lowercase());
        candidate
    }
}
/// Names that text files next to an image can have: "photo" and "photo.png" for photo.png.
fn image_keys<'a>(paths: impl Iterator<Item = &'a String>) -> HashSet<String> {
    paths.filter(|path| is_image_name(path)).flat_map(|path| [path.to_lowercase(), without_extension(path).to_lowercase()]).collect()
}

// ---------------------------------------------------------------- One file

enum Content {
    /// New content, and its checksum.
    New(Vec<u8>, u32),
    /// The file exactly as it is stored.
    Same,
}
/// What to write for a file, and under which name.
struct Output {
    write: Option<(Content, String)>,
    result: FileResult,
    /// Results of the files in a nested archive.
    nested: Vec<FileResult>,
}
fn result(label: &str, outcome: Outcome, before: u64) -> FileResult {
    FileResult { path: label.into(), output: None, outcome, markers: Vec::new(), generator: None, before, after: None, note: None }
}
fn left_out(result: FileResult) -> Output {
    Output { write: None, result, nested: Vec::new() }
}
fn unchanged(path: &str, mut result: FileResult) -> Output {
    result.after = Some(result.before);
    Output { write: Some((Content::Same, path.into())), result, nested: Vec::new() }
}

/// Cleans an image once. The written bytes are parsed again, so this checks exactly what is saved. Problems have no full stop,
/// because the notes continue the sentence.
fn clean_once(image: &Image, scanned: &Scan, level: Level, keep_attribution: bool, convert: &dyn Convert) -> Result<(Vec<u8>, Format), String> {
    let unfinished = |problem: String| problem.strip_suffix('.').map(str::to_string).unwrap_or(problem);
    let bytes = remove_ai(image, &scanned.raw, level, keep_attribution, convert).map_err(unfinished)?;
    let after = scan(&bytes).map_err(unfinished)?;
    match cleaning_problem(&after, level) {
        None => Ok((bytes, after.format)),
        Some(problem) => Err(problem),
    }
}
fn clean_image(bytes: &[u8], path: &str, label: &str, job: &Job) -> Output {
    let size = bytes.len() as u64;
    let image = match Image::parse(bytes) {
        Ok(image) => image,
        Err(problem) => return left_out(FileResult { note: Some(format!("Could not be read: {problem}")), ..result(label, Outcome::Failed, size) }),
    };
    let scanned = scan_image(&image);
    let unreadable = scanned.raw.has("pngUnreadable");
    let base = FileResult { markers: scanned.provenance.signals.iter().map(|signal| signal.finding.label.clone()).collect(), generator: scanned.provenance.generator.clone(), ..result(label, Outcome::Clean, size) };
    let Options { level, keep_attribution, escalate, .. } = job.options;
    // Nothing to remove at this level: the file is copied as it is stored.
    if level == Level::Ai && scanned.provenance.status == Status::Clean && !unreadable {
        return unchanged(path, base);
    }
    let mut attempt = clean_once(&image, &scanned, level, keep_attribution, job.convert);
    let mut outcome = Outcome::Cleaned;
    let mut notes: Vec<String> = if unreadable { vec!["Text that could not be read was removed.".into()] } else { Vec::new() };
    if let Err(problem) = &attempt
        && escalate
        && level != Level::All
    {
        notes = vec![format!("{problem}, so all metadata was removed.")];
        // The lighter levels keep creator and copyright, so the fallback does too (unless they name an AI tool).
        attempt = clean_once(&image, &scanned, Level::All, true, job.convert);
        outcome = Outcome::Stripped;
    }
    let (cleaned, format) = match attempt {
        Ok(cleaned) => cleaned,
        Err(problem) => return left_out(FileResult { outcome: Outcome::Failed, note: Some(format!("{problem}. Left out of the cleaned copy.")), ..base }),
    };
    let mut output = path.to_string();
    if format != scanned.format {
        // HEIC, AVIF and TIFF are converted to PNG; the file name follows the new format.
        let extension = format.extension();
        output = format!("{}.{extension}", without_extension(path));
        notes.push(format!("Converted to {}.", extension.to_uppercase()));
    }
    let after = Some(cleaned.len() as u64);
    let crc = crc32(&cleaned);
    Output { write: Some((Content::New(cleaned, crc), output)), result: FileResult { outcome, after, note: (!notes.is_empty()).then(|| notes.join(" ")), ..base }, nested: Vec::new() }
}
/// Text files that sit next to an image ("photo.txt", "photo.json", "photo.png.xmp") describe that image.
/// `size` is the size that the archive states for the file.
fn clean_text(bytes: &[u8], size: u64, path: &str, label: &str, images: &HashSet<String>, options: &Options) -> Output {
    let is_xmp = path.to_ascii_lowercase().ends_with(".xmp");
    let is_sidecar = SIDECAR_NAME.is_match(path) && images.contains(&without_extension(path).to_lowercase());
    let text = utf8(bytes);
    let mentions_ai = packet_has_label(bytes, if is_xmp { RegionKind::Xmp } else { RegionKind::Text }) || text_mentions_ai(&text) || generator_in(&text, false).is_some();
    if options.drop_ai_sidecars && is_sidecar && (mentions_ai || (is_xmp && options.level == Level::All)) {
        let note = if mentions_ai { "Sidecar file with AI metadata (prompt, caption, workflow or XMP)." } else { "XMP sidecar file (Everything level)." };
        let markers = if mentions_ai { vec!["AI text in a sidecar file".into()] } else { Vec::new() };
        return left_out(FileResult { markers, note: Some(note.into()), ..result(label, Outcome::Removed, bytes.len() as u64) });
    }
    let note = if is_sidecar { "Sidecar file mentions AI. Kept because sidecar removal is off." } else { "Mentions AI. Kept because it is not an image sidecar file." };
    unchanged(path, FileResult { note: mentions_ai.then(|| note.into()), ..result(label, Outcome::Kept, size) })
}
/// A mistake in this program must cost one file, not the whole batch.
fn guarded(run: impl FnOnce() -> Output) -> Result<Output, Problem> {
    catch_unwind(AssertUnwindSafe(run)).map_err(|_| "The file could not be processed.".into())
}
fn system_file(label: &str, size: u64) -> Output {
    left_out(FileResult { note: Some("Operating-system file.".into()), ..result(label, Outcome::Removed, size) })
}

// ---------------------------------------------------------------- Several files at once

/// Bytes of files that may be in memory at the same time. One larger file is always allowed.
const IN_FLIGHT: u64 = 512 * MB;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
/// Runs `work` for every index on several threads, and `write` for the results on this thread in the original order.
/// `weight` is the memory a file needs. Files are started in order, so the next one to write is always being worked on.
fn in_order<T: Send>(count: usize, threads: usize, weight: impl Fn(usize) -> u64 + Sync, work: impl Fn(usize) -> Result<T, Stop> + Sync, mut write: impl FnMut(usize, T) -> Result<(), Stop>) -> Result<(), Stop> {
    if threads <= 1 || count <= 1 {
        return (0..count).try_for_each(|index| write(index, work(index)?));
    }
    // Next file to start, and the memory in use.
    let state = Mutex::new((0usize, 0u64));
    let (freed, stopped) = (Condvar::new(), AtomicBool::new(false));
    std::thread::scope(|scope| {
        let (send, receive) = mpsc::channel();
        for _ in 0..threads.min(count) {
            let send = send.clone();
            scope.spawn(|| {
                let send = send;
                loop {
                    let mut held = lock(&state);
                    while !stopped.load(Relaxed) && held.0 < count && held.1 > 0 && held.1 + weight(held.0) > IN_FLIGHT {
                        held = freed.wait(held).unwrap_or_else(PoisonError::into_inner);
                    }
                    let index = held.0;
                    if stopped.load(Relaxed) || index >= count {
                        return;
                    }
                    *held = (index + 1, held.1 + weight(index));
                    drop(held);
                    if send.send((index, work(index))).is_err() {
                        return;
                    }
                }
            });
        }
        drop(send);
        let mut waiting = BTreeMap::new();
        let mut next = 0;
        let mut outcome = Ok(());
        'all: for (index, result) in &receive {
            waiting.insert(index, result);
            while let Some(result) = waiting.remove(&next) {
                outcome = result.and_then(|result| write(next, result));
                if outcome.is_err() {
                    break 'all;
                }
                lock(&state).1 -= weight(next);
                freed.notify_all();
                next += 1;
            }
        }
        if outcome.is_err() {
            // Taken with the lock held, so no thread can start waiting in between.
            let held = lock(&state);
            stopped.store(true, Relaxed);
            drop(held);
            freed.notify_all();
        } else if next < count {
            outcome = Err(Stop::Failed("A file could not be processed.".into()));
        }
        drop(receive);
        outcome
    })
}

// ---------------------------------------------------------------- Archives

fn too_many_files(limits: &Limits) -> Stop {
    Stop::Failed(format!("The archive holds more than {} files. Split it into smaller archives.", thousands(limits.entries)))
}
fn open_archive<'a>(source: &'a dyn Source, name: &str, context: &Context) -> Result<Archive<'a>, Problem> {
    let limits = &context.job.limits;
    let archive = Archive::open(source, limits.entries * 3).map_err(|error| match error {
        OpenError::TooManyEntries => Problem::Everything(too_many_files(limits)),
        OpenError::Damaged => Problem::File(format!("{name} is not a ZIP archive or is damaged.")),
    })?;
    if archive.entries.iter().any(|entry| entry.encrypted && !entry.is_folder) {
        return Err(Problem::File(format!("{name} is password-protected. Remove the password and try again.")));
    }
    let files = archive.entries.iter().filter(|entry| !entry.is_folder).count();
    if context.files.fetch_add(files, Relaxed) + files > limits.entries {
        return Err(Problem::Everything(too_many_files(limits)));
    }
    Ok(archive)
}

/// An entry with its stored bytes.
struct Loaded<'a> {
    archive: &'a Archive<'a>,
    entry: &'a Entry,
    stored: Stored,
}
impl Loaded<'_> {
    fn unpack(&mut self, limit: u64, context: &Context) -> Result<Vec<u8>, Problem> {
        if self.entry.size > limit {
            return Err(too_large(limit));
        }
        if !self.stored.complete {
            self.stored = self.archive.load(self.entry, u64::MAX)?;
        }
        self.stored.unpack(self.entry, context.counter(limit))
    }
}
fn clean_entry(archive: &Archive, entry: &Entry, path: &str, label: &str, depth: usize, images: &HashSet<String>, context: &Context) -> Result<(Output, Option<Stored>), Stop> {
    let Job { options, limits, .. } = context.job;
    if options.drop_system_files && SYSTEM_FILE.is_match(path) {
        return Ok((system_file(label, entry.size), None));
    }
    let attempt = || -> Result<(Output, Option<Stored>), Problem> {
        // Only files that are unpacked have to be in memory. Everything else is copied piece by piece.
        let mut loaded = Loaded { archive, entry, stored: archive.load(entry, if is_image_name(path) { limits.image_bytes } else { MAX_TEXT })? };
        // The first bytes decide what the file is, so its name does not have to be right.
        let head = loaded.stored.peek(entry.method);
        if Format::detect(&head).is_some() && (entry.size <= limits.image_bytes || is_image_name(path)) {
            let bytes = loaded.unpack(limits.image_bytes, context)?;
            return Ok((guarded(|| clean_image(&bytes, path, label, context.job))?, Some(loaded.stored)));
        }
        if is_zip_data(&head) || is_zip_name(path) {
            if depth + 1 > limits.depth {
                let note = Some("Nested too deeply to inspect. Kept unchanged.".into());
                return Ok((unchanged(path, FileResult { note, ..result(label, Outcome::Kept, entry.size) }), Some(loaded.stored)));
            }
            // Stored archives are used in place; compressed ones are unpacked first.
            let (part, unpacked);
            let source: &dyn Source = if entry.method == STORE {
                part = archive.part(entry, &loaded.stored);
                &part
            } else {
                unpacked = loaded.unpack(limits.other_bytes, context)?;
                &unpacked
            };
            let nested = open_archive(source, file_name(path), context)?;
            let (written, nested) = clean_archive(&nested, &format!("{label}/"), depth + 1, 1, context, ZipWriter::new(Vec::new())).map_err(Problem::Everything)?;
            let (bytes, size) = written.finish()?;
            let crc = crc32(&bytes);
            let output = Output { write: Some((Content::New(bytes, crc), path.into())), result: FileResult { after: Some(size), ..result(label, Outcome::Archive, entry.size) }, nested };
            return Ok((output, None));
        }
        if !TEXT_NAME.is_match(path) || entry.size > MAX_TEXT {
            return Ok((unchanged(path, result(label, Outcome::Kept, entry.size)), Some(loaded.stored)));
        }
        let bytes = loaded.unpack(MAX_TEXT, context)?;
        Ok((guarded(|| clean_text(&bytes, entry.size, path, label, images, options))?, Some(loaded.stored)))
    };
    match attempt() {
        Ok(output) => Ok(output),
        Err(Problem::Everything(stop)) => Err(stop),
        Err(Problem::File(note)) => Ok((left_out(FileResult { note: Some(note), ..result(label, Outcome::Failed, entry.size) }), None)),
    }
}
fn clean_archive<W: Write>(archive: &Archive, prefix: &str, depth: usize, threads: usize, context: &Context, mut out: ZipWriter<W>) -> Result<(ZipWriter<W>, Vec<FileResult>), Stop> {
    // Folders and files with a usable path, in the order of the archive.
    let entries: Vec<(&Entry, String)> = archive.entries.iter().map(|entry| (entry, safe_path(&entry.name))).filter(|(_, path)| !path.is_empty()).collect();
    let files = || entries.iter().filter(|(entry, _)| !entry.is_folder).map(|(_, path)| path);
    let (images, mut names, mut results) = (image_keys(files()), Names::new(files()), Vec::with_capacity(entries.len()));
    let drops = |path: &str| context.job.options.drop_system_files && SYSTEM_FILE.is_match(path);
    let weight = |index: usize| {
        let entry = entries[index].0;
        entry.compressed_size.saturating_add(entry.size).min(2 * context.job.limits.image_bytes)
    };
    let work = |index: usize| {
        context.check_cancelled()?;
        let (entry, path) = &entries[index];
        if entry.is_folder {
            return Ok(None);
        }
        let label = format!("{prefix}{path}");
        context.started(&label);
        clean_entry(archive, entry, path, &label, depth, &images, context).map(Some)
    };
    in_order(entries.len(), threads, weight, work, |index, done| {
        let (entry, path) = &entries[index];
        let Some((mut output, stored)) = done else {
            let folder = format!("{}/", path.to_lowercase());
            if !drops(&format!("{path}/")) && names.written.insert(folder) {
                out.folder(path, entry.time).map_err(Stop::Failed)?;
            }
            return Ok(());
        };
        if let Some((content, wanted)) = output.write {
            let name = names.unique(&wanted, path);
            match (content, stored) {
                (Content::New(bytes, crc), _) => out.add(&name, &bytes, crc, entry.time),
                (Content::Same, Some(stored)) => out.copy(&name, archive, entry, &stored),
                (Content::Same, None) => Ok(()),
            }
            .map_err(Stop::Failed)?;
            output.result.output = Some(format!("{prefix}{name}"));
        }
        results.append(&mut output.nested);
        results.push(output.result);
        context.done.fetch_add(1, Relaxed);
        Ok(())
    })?;
    Ok((out, results))
}

/// Cleans an archive and writes the result to `out`, for example a file or memory.
pub fn clean_zip<W: Write>(source: &dyn Source, name: &str, out: W, job: &Job) -> Result<(W, Report), Stop> {
    let context = Context::new(job);
    if source.size() == 0 {
        return Err(Stop::Failed(format!("{name} is empty.")));
    }
    if source.size() > job.limits.archive_bytes {
        return Err(Stop::Failed(format!("{name} is larger than {}. Split it into smaller archives.", megabytes(job.limits.archive_bytes))));
    }
    context.check_cancelled()?;
    let archive = open_archive(source, name, &context).map_err(|problem| match problem {
        Problem::File(message) => Stop::Failed(message),
        Problem::Everything(stop) => stop,
    })?;
    let (written, files) = clean_archive(&archive, "", 0, job.threads, &context, ZipWriter::new(out))?;
    context.check_cancelled()?;
    let (out, bytes_after) = written.finish().map_err(Stop::Failed)?;
    let comment = trim(&archive.comment);
    let report = Report {
        source: name.into(),
        output: cleaned_archive_name(name),
        level: job.options.level,
        files,
        comment: (!comment.is_empty()).then(|| comment.to_string()),
        bytes_before: source.size(),
        bytes_after,
    };
    Ok((out, report))
}

// ---------------------------------------------------------------- Files on disk

fn file_error(action: &str, path: &Path, error: &std::io::Error) -> String {
    let reason = match error.kind() {
        std::io::ErrorKind::StorageFull => "the disk is full".to_string(),
        std::io::ErrorKind::PermissionDenied => "access was denied".into(),
        std::io::ErrorKind::NotFound => "it does not exist".into(),
        _ => error.to_string(),
    };
    format!("{} could not be {action} ({reason}).", path.display())
}
/// A file that only gets its final name once it is complete. Until then it has a temporary name, and it is deleted when
/// something goes wrong.
struct Pending {
    temporary: PathBuf,
    target: PathBuf,
    finished: bool,
}
impl Pending {
    fn new(target: &Path) -> Self {
        static NUMBER: AtomicUsize = AtomicUsize::new(0);
        let name = target.file_name().unwrap_or_default().to_string_lossy();
        // The name is cut so that a long file name stays within what the file system allows.
        let short: String = name.chars().take(40).collect();
        let temporary = target.with_file_name(format!(".{short}.{}-{}.part", std::process::id(), NUMBER.fetch_add(1, Relaxed)));
        Pending { temporary, target: target.into(), finished: false }
    }
    fn finish(mut self) -> std::io::Result<()> {
        fs::rename(&self.temporary, &self.target)?;
        self.finished = true;
        Ok(())
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        if !self.finished {
            let _ = fs::remove_file(&self.temporary);
        }
    }
}
/// The first name that is still free: "photos-clean.zip", then "photos-clean-2.zip".
pub fn free_path(path: &Path) -> PathBuf {
    let (stem, extension) = (path.file_stem().unwrap_or_default().to_string_lossy(), path.extension().map(|extension| format!(".{}", extension.to_string_lossy())).unwrap_or_default());
    let mut candidate = path.to_path_buf();
    let mut suffix = 2;
    while candidate.exists() {
        candidate = path.with_file_name(format!("{stem}-{suffix}{extension}"));
        suffix += 1;
    }
    candidate
}

/// Cleans a ZIP file on disk. The target must not exist yet.
pub fn clean_zip_file(source: &Path, target: &Path, job: &Job) -> Result<Report, Stop> {
    let failed = |action: &str, path: &Path| { let (action, path) = (action.to_string(), path.to_path_buf()); move |error: std::io::Error| Stop::Failed(file_error(&action, &path, &error)) };
    let name = source.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let input = FileSource::open(source).map_err(failed("opened", source))?;
    let pending = Pending::new(target);
    let file = File::create_new(&pending.temporary).map_err(failed("created", target))?;
    let (out, mut report) = clean_zip(&input, &name, BufWriter::with_capacity(1 << 20, file), job)?;
    // On the disk before the new name appears, so a power cut cannot leave an incomplete archive under it.
    out.into_inner().map_err(|error| error.into_error()).and_then(|file| file.sync_all()).map_err(failed("written", target))?;
    if target.exists() {
        return Err(Stop::Failed(format!("{} already exists.", target.display())));
    }
    pending.finish().map_err(failed("written", target))?;
    report.output = target.file_name().unwrap_or_default().to_string_lossy().into_owned();
    Ok(report)
}

/// A file to clean, and its path inside the result.
struct Item {
    source: PathBuf,
    path: String,
    size: u64,
}
/// Lists files and everything in folders. A folder keeps its own name in the result only when several things are cleaned.
fn list_files(sources: &[PathBuf], skip: &Path, context: &Context) -> Result<Vec<Item>, Stop> {
    fn walk(folder: &Path, prefix: &str, skip: &Path, context: &Context, items: &mut Vec<Item>) -> Result<(), Stop> {
        context.check_cancelled()?;
        let unreadable = |error: std::io::Error| Stop::Failed(file_error("read", folder, &error));
        let mut entries = fs::read_dir(folder).map_err(unreadable)?.collect::<Result<Vec<_>, _>>().map_err(unreadable)?;
        entries.sort_by_key(fs::DirEntry::file_name);
        for entry in entries {
            let (path, name) = (entry.path(), entry.file_name().to_string_lossy().into_owned());
            // The type of the entry itself: links are not followed, so a folder cannot contain itself.
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if path != skip {
                    walk(&path, &format!("{prefix}{name}/"), skip, context, items)?;
                }
            } else if kind.is_file() {
                items.push(Item { size: entry.metadata().map_or(0, |metadata| metadata.len()), source: path, path: format!("{prefix}{name}") });
            }
        }
        Ok(())
    }
    let mut items = Vec::new();
    for source in sources {
        let metadata = fs::metadata(source).map_err(|error| Stop::Failed(file_error("opened", source, &error)))?;
        let name = source.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if metadata.is_dir() {
            walk(source, &if sources.len() > 1 && !name.is_empty() { format!("{name}/") } else { String::new() }, skip, context, &mut items)?;
        } else {
            items.push(Item { source: source.clone(), path: name, size: metadata.len() });
        }
    }
    Ok(items)
}

/// Gives the finished folder its name. Virus scanners can still have some of the new files open, so this is tried for a
/// while. Returns the path that the folder has in the end.
fn name_folder(unfinished: PathBuf, target: &Path) -> PathBuf {
    for _ in 0..100 {
        if fs::rename(&unfinished, target).is_ok() {
            return target.into();
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    unfinished
}
/// Cleans files and folders on disk into a new folder with the same structure. The target must not exist yet. Until the last
/// file is written, the new folder is named "… (unfinished)", and it is deleted when the job stops early.
pub fn clean_files(sources: &[PathBuf], target: &Path, job: &Job) -> Result<Report, Stop> {
    let context = Context::new(job);
    if target.exists() {
        return Err(Stop::Failed(format!("{} already exists.", target.display())));
    }
    let items = list_files(sources, target, &context)?;
    if items.is_empty() {
        return Err(Stop::Failed("There are no files to clean.".into()));
    }
    let name = |path: &Path| path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let unfinished = free_path(&target.with_file_name(format!("{} (unfinished)", name(target))));
    fs::create_dir_all(&unfinished).map_err(|error| Stop::Failed(file_error("created", target, &error)))?;
    match clean_items(sources, &items, &unfinished, &context) {
        Ok(report) => Ok(Report { output: name(&name_folder(unfinished, target)), ..report }),
        Err(stop) => {
            let _ = fs::remove_dir_all(&unfinished);
            Err(stop)
        }
    }
}
fn clean_items(sources: &[PathBuf], items: &[Item], target: &Path, context: &Context) -> Result<Report, Stop> {
    let job = context.job;
    context.files.store(items.len(), Relaxed);
    let paths = || items.iter().map(|item| &item.path);
    let (images, names) = (image_keys(paths()), Mutex::new(Names::new(paths())));
    // ZIP files are cleaned one after the other, because each of them already uses all threads.
    let is_archive = |index: usize| is_zip_name(&items[index].path);
    let reserve = |wanted: &str, item: &Item| -> Result<(String, PathBuf), String> {
        let name = lock(&names).unique(wanted, &item.path);
        let path = target.join(name.split('/').collect::<PathBuf>());
        if let Some(folder) = path.parent() {
            fs::create_dir_all(folder).map_err(|error| file_error("created", folder, &error))?;
        }
        Ok((name, path))
    };
    let clean = |item: &Item| -> Result<Output, Problem> {
        let limits = &job.limits;
        if job.options.drop_system_files && SYSTEM_FILE.is_match(&item.path) {
            return Ok(system_file(&item.path, item.size));
        }
        let read = |limit: u64| -> Result<Vec<u8>, Problem> {
            if item.size > limit {
                return Err(too_large(limit));
            }
            fs::read(&item.source).map_err(|error| file_error("read", &item.source, &error).into())
        };
        // The first bytes decide what the file is, so its name does not have to be right.
        let is_image = || -> Result<bool, Problem> {
            let mut head = Vec::new();
            File::open(&item.source).and_then(|file| file.take(64).read_to_end(&mut head)).map_err(|error| file_error("read", &item.source, &error))?;
            Ok(Format::detect(&head).is_some() && (item.size <= limits.image_bytes || is_image_name(&item.path)))
        };
        let mut output = if is_image()? {
            let bytes = read(limits.image_bytes)?;
            guarded(|| clean_image(&bytes, &item.path, &item.path, job))?
        } else if TEXT_NAME.is_match(&item.path) && item.size <= MAX_TEXT {
            let bytes = read(MAX_TEXT)?;
            guarded(|| clean_text(&bytes, item.size, &item.path, &item.path, &images, &job.options))?
        } else {
            unchanged(&item.path, result(&item.path, Outcome::Kept, item.size))
        };
        if let Some((content, wanted)) = output.write.take() {
            let (name, path) = reserve(&wanted, item)?;
            let written = match content {
                Content::New(bytes, _) => fs::write(&path, bytes),
                Content::Same => fs::copy(&item.source, &path).map(|_| ()),
            };
            written.map_err(|error| {
                let _ = fs::remove_file(&path);
                if error.kind() == std::io::ErrorKind::StorageFull { Problem::Everything(Stop::Failed("The disk is full.".into())) } else { file_error("written", &path, &error).into() }
            })?;
            output.result.output = Some(name);
        }
        Ok(output)
    };
    let mut files: Vec<(usize, Vec<FileResult>)> = Vec::with_capacity(items.len());
    let work = |index: usize| {
        context.check_cancelled()?;
        if is_archive(index) {
            return Ok(None);
        }
        let item = &items[index];
        context.started(&item.path);
        match clean(item) {
            Ok(output) => Ok(Some(output.result)),
            Err(Problem::Everything(stop)) => Err(stop),
            Err(Problem::File(note)) => Ok(Some(FileResult { note: Some(note), ..result(&item.path, Outcome::Failed, item.size) })),
        }
    };
    in_order(items.len(), job.threads, |index| items[index].size.min(job.limits.image_bytes) * 2, work, |index, done| {
        if let Some(result) = done {
            files.push((index, vec![result]));
            context.done.fetch_add(1, Relaxed);
        }
        Ok(())
    })?;
    for index in (0..items.len()).filter(|index| is_archive(*index)) {
        let item = &items[index];
        context.started(&item.path);
        let cleaned = reserve(&item.path, item).map_err(Stop::Failed).and_then(|(name, path)| {
            // The files of an archive are counted by themselves, so the progress of the folder stays readable.
            let quiet = Job { progress: &|_| {}, ..*job };
            clean_zip_file(&item.source, &path, &quiet).map(|report| (name, report))
        });
        let mut results = Vec::new();
        match cleaned {
            Ok((name, report)) => {
                let inside = |path: String| format!("{}/{path}", item.path);
                results.extend(report.files.into_iter().map(|file| FileResult { path: inside(file.path), output: file.output.map(inside), ..file }));
                results.push(FileResult { output: Some(name), after: Some(report.bytes_after), ..result(&item.path, Outcome::Archive, item.size) });
            }
            Err(Stop::Cancelled) => return Err(Stop::Cancelled),
            Err(Stop::Failed(note)) => results.push(FileResult { note: Some(note), ..result(&item.path, Outcome::Failed, item.size) }),
        }
        files.push((index, results));
        context.done.fetch_add(1, Relaxed);
    }
    files.sort_by_key(|(index, _)| *index);
    let source = match sources {
        [source] => source.file_name().unwrap_or_default().to_string_lossy().into_owned(),
        _ => format!("{} files and folders", sources.len()),
    };
    let files: Vec<FileResult> = files.into_iter().flat_map(|(_, results)| results).collect();
    let bytes_after = files.iter().filter(|file| file.output.as_ref().is_some_and(|output| !output.contains(".zip/"))).filter_map(|file| file.after).sum();
    Ok(Report { source, output: String::new(), level: job.options.level, files, comment: None, bytes_before: items.iter().map(|item| item.size).sum(), bytes_after })
}
