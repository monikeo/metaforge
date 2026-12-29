//! Where cleaned copies end up, and what happens to them when nothing can be cleaned.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use metaforge_desktop::jobs::{Done, Settings, Work, plan, run};
use metaforge_engine::batch::{Outcome, Stop};
use metaforge_engine::text::crc32;
use metaforge_engine::zip::ZipWriter;

struct Folder(PathBuf);
impl Folder {
    fn new() -> Self {
        static NUMBER: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!("metaforge-jobs-{}-{}", std::process::id(), NUMBER.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir_all(&path).unwrap();
        Folder(path)
    }
    fn write(&self, name: &str, data: &[u8]) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, data).unwrap();
        path
    }
    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.0).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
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
fn labelled() -> Vec<u8> {
    let (photo, text) = (fixture("image.jpg"), b"Generated with DALL-E 3");
    [&photo[..2], &[0xff, 0xfe, 0, text.len() as u8 + 2], text, &photo[2..]].concat()
}
fn clean(sources: &[&PathBuf], output: Option<&Path>, level: &str) -> Vec<Result<Done, Stop>> {
    let settings = Settings { level: level.into(), ..Settings::default() };
    plan(sources.iter().map(|path| path.to_path_buf()).collect()).iter().map(|work| run(work, output, &settings, &AtomicBool::new(false), &|_| {})).collect()
}

#[test]
fn things_are_grouped_the_way_people_expect() {
    let folder = Folder::new();
    let [a, b, zip] = ["a.jpg", "b.jpg", "set.ZIP"].map(|name| folder.write(name, b"x"));
    let photos = folder.write("Holiday/1.jpg", b"x").parent().unwrap().to_path_buf();
    assert_eq!(plan(vec![a.clone(), zip.clone(), photos.clone(), b.clone()]), [Work::Archive(zip), Work::Folder(photos), Work::Files(vec![a.clone(), b])]);
    assert_eq!(plan(vec![a.clone()]), [Work::File(a)]);
}

#[test]
fn copies_are_saved_next_to_the_originals_under_free_names() {
    let folder = Folder::new();
    let photo = folder.write("photo.v1.jpg", &labelled());
    for name in ["photo.v1-clean.jpg", "photo.v1-clean-2.jpg"] {
        let done = clean(&[&photo], None, "ai").pop().unwrap().unwrap();
        assert_eq!(done.path.as_deref(), Some(&*folder.0.join(name)));
        assert_eq!(fs::read(done.path.unwrap()).unwrap(), fixture("image.jpg"));
        assert_eq!((done.report.output.as_str(), done.report.files[0].output.as_deref()), (name, Some(name)));
    }
    folder.write("Trip 1.2/a.jpg", &labelled());
    for name in ["Trip 1.2-clean", "Trip 1.2-clean-2"] {
        let done = clean(&[&folder.0.join("Trip 1.2")], None, "ai").pop().unwrap().unwrap();
        assert_eq!(done.path.as_deref(), Some(&*folder.0.join(name)));
        assert_eq!(fs::read(folder.0.join(name).join("a.jpg")).unwrap(), fixture("image.jpg"));
    }
    assert_eq!(fs::read(&photo).unwrap(), labelled(), "the original is unchanged");
    assert_eq!(folder.names(), ["Trip 1.2", "Trip 1.2-clean", "Trip 1.2-clean-2", "photo.v1-clean-2.jpg", "photo.v1-clean.jpg", "photo.v1.jpg"]);
}

#[test]
fn several_loose_files_share_a_folder_and_another_place_can_be_chosen() {
    let (folder, other) = (Folder::new(), Folder::new());
    let files = ["a.jpg", "b.jpg"].map(|name| folder.write(name, &labelled()));
    let done = clean(&[&files[0], &files[1]], Some(&other.0), "ai").pop().unwrap().unwrap();
    assert_eq!(done.path.as_deref(), Some(&*other.0.join("Cleaned")));
    assert_eq!((done.report.count(Outcome::Cleaned), other.names(), folder.names()), (2, vec!["Cleaned".to_string()], vec!["a.jpg".to_string(), "b.jpg".to_string()]));
}

#[test]
fn a_converted_picture_gets_the_name_of_its_new_type() {
    let folder = Folder::new();
    let source = folder.write("scan.tiff", &fixture("image.tiff"));
    let done = clean(&[&source], None, "all").pop().unwrap().unwrap();
    assert_eq!(done.path.as_deref(), Some(&*folder.0.join("scan-clean.png")), "{:?}", done.report.files);
    let png = fs::read(done.path.unwrap()).unwrap();
    assert!(png.starts_with(b"\x89PNG"));
    assert!(!png.windows(14).any(|text| text == b"Fixture Artist"));
}

#[test]
fn nothing_is_left_behind_when_nothing_could_be_cleaned() {
    let folder = Folder::new();
    let broken = &labelled()[..60];
    let mut archive = ZipWriter::new(Vec::new());
    archive.add("broken.jpg", broken, crc32(broken), 0).unwrap();
    let sources = [folder.write("broken.jpg", broken), folder.write("set.zip", &archive.finish().unwrap().0), folder.write("Broken/1.jpg", broken).parent().unwrap().to_path_buf()];
    let before = folder.names();
    for source in &sources {
        let done = clean(&[source], None, "ai").pop().unwrap().unwrap();
        assert_eq!((done.path, done.report.count(Outcome::Failed)), (None, 1));
    }
    assert!(clean(&[&folder.write("not.zip", b"text")], None, "ai").pop().unwrap().is_err());
    fs::remove_file(folder.0.join("not.zip")).unwrap();
    assert_eq!(folder.names(), before);
    assert!(clean(&[&sources[0]], None, "some").pop().unwrap().is_err(), "an unknown level is refused");
}
