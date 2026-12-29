//! Cleaning files on disk: the structure of the result, untouched originals, and nothing left behind after a stop.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use metaforge_engine::batch::{Job, Limits, Options, Outcome, Progress, Report, Stop, clean_files, clean_zip, clean_zip_file, free_path, safe_path};
use metaforge_engine::cleaner::Level;
use metaforge_engine::reader::scan;
use metaforge_engine::text::crc32;
use metaforge_engine::writer::NoConversion;
use metaforge_engine::zip::ZipWriter;

/// A folder that is deleted at the end of the test.
struct Folder(PathBuf);
impl Folder {
    fn new() -> Self {
        static NUMBER: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!("metaforge-test-{}-{}", std::process::id(), NUMBER.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&path).unwrap();
        Folder(path)
    }
    fn write(&self, name: &str, data: &[u8]) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, data).unwrap();
        path
    }
    /// Every file below a folder, with its contents.
    fn files(path: &Path) -> Vec<(String, Vec<u8>)> {
        fn walk(folder: &Path, root: &Path, out: &mut Vec<(String, Vec<u8>)>) {
            for entry in fs::read_dir(folder).unwrap().map(Result::unwrap) {
                let path = entry.path();
                if path.is_dir() { walk(&path, root, out) } else { out.push((path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"), fs::read(&path).unwrap())) }
            }
        }
        let mut out = Vec::new();
        walk(path, path, &mut out);
        out.sort();
        out
    }
}
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture(name: &str) -> Vec<u8> {
    fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures").join(name)).unwrap()
}
/// A photo with a comment that says it is made with AI.
fn labelled() -> Vec<u8> {
    let (photo, text) = (fixture("image.jpg"), b"Generated with DALL-E 3");
    [&photo[..2], &[0xff, 0xfe, 0, text.len() as u8 + 2], text, &photo[2..]].concat()
}
fn archive(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = ZipWriter::new(Vec::new());
    files.iter().for_each(|(name, data)| out.add(name, data, crc32(data), 0x5a21_6000).unwrap());
    out.finish().unwrap().0
}
fn run<T>(limits: Limits, cancel: &AtomicBool, progress: &(dyn Fn(Progress) + Sync), work: impl FnOnce(&Job) -> T) -> T {
    work(&Job { options: Options::default(), limits, convert: &NoConversion, cancel, progress, threads: 4 })
}
fn simply<T>(work: impl FnOnce(&Job) -> T) -> T {
    run(Limits::NATIVE, &AtomicBool::new(false), &|_| {}, work)
}
fn outcomes(report: &Report) -> Vec<(&str, Outcome, Option<&str>)> {
    report.files.iter().map(|file| (file.path.as_str(), file.outcome, file.output.as_deref())).collect()
}

#[test]
fn a_folder_is_cleaned_into_a_new_one_with_the_same_structure() {
    let folder = Folder::new();
    let (clean, ai) = (fixture("image.jpg"), labelled());
    for (name, data) in [
        ("photos/a.jpg", &ai[..]),
        ("photos/2024/b.jpg", &clean),
        ("photos/2024/b.txt", b"Steps: 20, Sampler: Euler"),
        ("photos/no extension", &ai),
        ("photos/notes.docx", b"anything"),
        ("photos/Thumbs.db", b"system"),
        ("photos/broken.png", &fixture("image.png")[..40]),
        ("photos/more.zip", &archive(&[("inside.jpg", &ai)])),
        ("photos/damaged.zip", b"not an archive"),
    ] {
        folder.write(name, data);
    }
    let (source, target) = (folder.0.join("photos"), folder.0.join("photos-clean"));
    let before = Folder::files(&source);
    let report = simply(|job| clean_files(std::slice::from_ref(&source), &target, job)).unwrap();
    assert_eq!(Folder::files(&source), before, "the originals are untouched");
    let mut found = outcomes(&report);
    found.sort_by_key(|(path, ..)| path.to_string());
    assert_eq!(
        found,
        [
            ("2024/b.jpg", Outcome::Clean, Some("2024/b.jpg")),
            ("2024/b.txt", Outcome::Removed, None),
            ("Thumbs.db", Outcome::Removed, None),
            ("a.jpg", Outcome::Cleaned, Some("a.jpg")),
            ("broken.png", Outcome::Failed, None),
            ("damaged.zip", Outcome::Failed, None),
            ("more.zip", Outcome::Archive, Some("more.zip")),
            ("more.zip/inside.jpg", Outcome::Cleaned, Some("more.zip/inside.jpg")),
            ("no extension", Outcome::Cleaned, Some("no extension")),
            ("notes.docx", Outcome::Kept, Some("notes.docx")),
        ]
    );
    let after = Folder::files(&target);
    assert_eq!(after.iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), ["2024/b.jpg", "a.jpg", "more.zip", "no extension", "notes.docx"]);
    assert_eq!(after[0].1, clean, "a photo without AI metadata is copied byte for byte");
    assert_eq!(after[1].1, clean, "only the comment is gone");
    assert_eq!(report.bytes_after, after.iter().map(|(_, data)| data.len() as u64).sum::<u64>());
    assert!(matches!(simply(|job| clean_files(&[source], &target, job)), Err(Stop::Failed(message)) if message.contains("already exists")));
}

#[test]
fn several_sources_keep_their_folder_names_and_never_overwrite_each_other() {
    let folder = Folder::new();
    let ai = labelled();
    let sources = [folder.write("one/photo.jpg", &ai), folder.write("two/photo.jpg", &ai), folder.0.join("three")];
    folder.write("three/photo.jpg", &ai);
    let target = folder.0.join("out/clean");
    let report = simply(|job| clean_files(&sources, &target, job)).unwrap();
    assert_eq!(report.count(Outcome::Cleaned), 3);
    assert_eq!(Folder::files(&target).iter().map(|(name, _)| name.as_str()).collect::<Vec<_>>(), ["photo-2.jpg", "photo.jpg", "three/photo.jpg"]);
}

#[test]
fn an_archive_is_cleaned_on_disk_and_gets_a_free_name() {
    let folder = Folder::new();
    let source = folder.write("set.zip", &archive(&[("b/1.jpg", &labelled()), ("a/2.jpg", &fixture("image.jpg")), ("c.txt", b"hello")]));
    let target = folder.0.join("set-clean.zip");
    let report = simply(|job| clean_zip_file(&source, &target, job)).unwrap();
    assert_eq!(outcomes(&report), [("b/1.jpg", Outcome::Cleaned, Some("b/1.jpg")), ("a/2.jpg", Outcome::Clean, Some("a/2.jpg")), ("c.txt", Outcome::Kept, Some("c.txt"))]);
    assert_eq!(report.bytes_after, fs::metadata(&target).unwrap().len());
    // The cleaned archive holds nothing that a second run would change.
    let again = simply(|job| clean_zip(&fs::read(&target).unwrap(), "set-clean.zip", Vec::new(), job)).unwrap();
    assert_eq!((again.1.count(Outcome::Clean), again.0), (2, fs::read(&target).unwrap()));
    assert_eq!(free_path(&target), folder.0.join("set-clean-2.zip"));
    assert!(simply(|job| clean_zip_file(&source, &target, job)).is_err(), "an existing file is not replaced");
    assert_eq!(Folder::files(&folder.0).len(), 2, "no temporary files are left");
}

#[test]
fn nothing_is_left_behind_when_a_job_stops() {
    let folder = Folder::new();
    let photo = labelled();
    let names: Vec<String> = (0..300).map(|index| format!("{index}.jpg")).collect();
    let source = folder.write("set.zip", &archive(&names.iter().map(|name| (name.as_str(), &photo[..])).collect::<Vec<_>>()));
    names.iter().for_each(|name| drop(folder.write(&format!("photos/{name}"), &photo)));
    let before = Folder::files(&folder.0).len();
    let (cancel, seen) = (AtomicBool::new(false), AtomicUsize::new(0));
    let stop_early = |_: Progress| {
        if seen.fetch_add(1, Ordering::Relaxed) == 50 {
            cancel.store(true, Ordering::Relaxed);
        }
    };
    let stopped = run(Limits::NATIVE, &cancel, &stop_early, |job| clean_zip_file(&source, &folder.0.join("out.zip"), job));
    assert_eq!(stopped.err(), Some(Stop::Cancelled));
    assert!(seen.load(Ordering::Relaxed) < 100, "the other threads stop soon");
    cancel.store(false, Ordering::Relaxed);
    seen.store(0, Ordering::Relaxed);
    let stopped = run(Limits::NATIVE, &cancel, &stop_early, |job| clean_files(&[folder.0.join("photos")], &folder.0.join("out"), job));
    assert_eq!(stopped.err(), Some(Stop::Cancelled));
    assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 2, "the unfinished folder is gone");
    // Limits stop the whole archive as well.
    let small = Limits { total_bytes: 10_000, ..Limits::NATIVE };
    let stopped = run(small, &AtomicBool::new(false), &|_| {}, |job| clean_zip_file(&source, &folder.0.join("out.zip"), job));
    assert!(matches!(stopped, Err(Stop::Failed(message)) if message.contains("expands to more than")));
    assert_eq!(Folder::files(&folder.0).len(), before);
}

#[test]
fn paths_in_an_archive_cannot_leave_the_target_folder() {
    for (name, safe) in [("../../etc/passwd", "etc/passwd"), ("C:\\Windows\\x.jpg", "Windows/x.jpg"), ("/a/./b//c.jpg", "a/b/c.jpg"), ("a\u{1}/ b .jpg ", "a/b .jpg"), ("..", "")] {
        assert_eq!(safe_path(name), safe);
    }
}

#[test]
fn every_level_leaves_a_photo_that_passes_its_own_check() {
    let photo = labelled();
    for level in [Level::Ai, Level::Private, Level::All] {
        let source = archive(&[("photo.jpg", &photo)]);
        let job = Job { options: Options { level, ..Options::default() }, limits: Limits::WEB, convert: &NoConversion, cancel: &AtomicBool::new(false), progress: &|_| {}, threads: 2 };
        let (_, report) = clean_zip(&source, "x.zip", Vec::new(), &job).unwrap();
        assert_eq!((report.count(Outcome::Cleaned), report.files[0].markers.len()), (1, 1), "{level:?}");
    }
    assert_eq!(scan(&photo).unwrap().provenance.signals.len(), 1);
}
