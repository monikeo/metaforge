//! Decides where cleaned copies go, and runs the engine. Used by the window, the right-click menu and the command line.
//!
//! Originals are never changed. Copies go next to them, or into a folder that the user chose:
//! photos.zip → photos-clean.zip, the folder Holiday → Holiday-clean, photo.jpg → photo-clean.jpg, and several loose files
//! → a new folder named Cleaned.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use metaforge_engine::batch::{Job, Limits, Options, Outcome, Progress, Report, Stop, clean_files, clean_zip_file, default_threads, free_path, is_zip_name};
use metaforge_engine::cleaner::Level;
use serde::{Deserialize, Serialize};

use crate::convert::WindowsCodecs;

/// The options in the form the interface stores them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub level: String,
    pub keep_attribution: bool,
    pub escalate: bool,
    pub drop_system_files: bool,
    pub drop_ai_sidecars: bool,
}
impl Default for Settings {
    fn default() -> Self {
        let Options { level, keep_attribution, escalate, drop_system_files, drop_ai_sidecars } = Options::default();
        Settings { level: level.name().into(), keep_attribution, escalate, drop_system_files, drop_ai_sidecars }
    }
}
impl Settings {
    fn options(&self) -> Result<Options, Stop> {
        let level = Level::parse(&self.level).ok_or_else(|| Stop::Failed(format!("\"{}\" is not a cleaning level.", self.level)))?;
        Ok(Options { level, keep_attribution: self.keep_attribution, escalate: self.escalate, drop_system_files: self.drop_system_files, drop_ai_sidecars: self.drop_ai_sidecars })
    }
    fn file() -> Option<PathBuf> {
        crate::data_folder().map(|folder| folder.join("cleaning-options.json"))
    }
    /// What was last chosen in the window. The right-click menu uses the same options.
    pub fn load() -> Self {
        Self::file().and_then(|file| fs::read(file).ok()).and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default()
    }
    pub fn save(&self) -> Result<(), String> {
        self.options().map_err(|stop| stop.to_string())?;
        let file = Self::file().ok_or("Windows has no folder for the settings.")?;
        let write = || fs::create_dir_all(file.parent().unwrap_or(&file)).and_then(|()| fs::write(&file, serde_json::to_vec(self).unwrap_or_default()));
        write().map_err(|error| format!("The cleaning options could not be saved: {error}"))
    }
}

/// Things that get one result together.
#[derive(Debug, PartialEq, Eq)]
pub enum Work {
    Archive(PathBuf),
    Folder(PathBuf),
    File(PathBuf),
    Files(Vec<PathBuf>),
}
/// Every archive and folder by itself, and all loose files together.
pub fn plan(sources: Vec<PathBuf>) -> Vec<Work> {
    let (mut works, mut loose) = (Vec::new(), Vec::new());
    for source in sources {
        if source.is_dir() {
            works.push(Work::Folder(source));
        } else if is_zip_name(&source.to_string_lossy()) {
            works.push(Work::Archive(source));
        } else {
            loose.push(source);
        }
    }
    match loose.len() {
        0 => {}
        1 => works.extend(loose.pop().map(Work::File)),
        _ => works.push(Work::Files(loose)),
    }
    works
}

/// A finished job. The path is missing when nothing could be cleaned, so there is no result.
pub struct Done {
    pub path: Option<PathBuf>,
    pub report: Report,
}

fn free_folder(parent: &Path, name: &str) -> PathBuf {
    let mut candidate = parent.join(name);
    let mut suffix = 2;
    while candidate.exists() {
        candidate = parent.join(format!("{name}-{suffix}"));
        suffix += 1;
    }
    candidate
}

pub fn run(work: &Work, output: Option<&Path>, settings: &Settings, cancel: &AtomicBool, progress: &(dyn Fn(Progress) + Sync)) -> Result<Done, Stop> {
    let job = Job { options: settings.options()?, limits: Limits::NATIVE, convert: &WindowsCodecs, cancel, progress, threads: default_threads() };
    let first = match work {
        Work::Archive(path) | Work::Folder(path) | Work::File(path) => path,
        Work::Files(paths) => paths.first().ok_or_else(|| Stop::Failed("There are no files to clean.".into()))?,
    };
    let (Some(own), Some(name)) = (first.parent(), first.file_name()) else {
        return Err(Stop::Failed("Choose a folder rather than a whole drive.".into()));
    };
    let (parent, name) = (output.unwrap_or(own), name.to_string_lossy());
    let stem = || Path::new(&*name).file_stem().unwrap_or_default().to_string_lossy();
    let has_result = |report: &Report| report.files.iter().any(|file| file.output.is_some());
    let (path, mut report) = match work {
        Work::Archive(source) => {
            let target = free_path(&parent.join(format!("{}-clean.zip", stem())));
            let report = clean_zip_file(source, &target, &job)?;
            if !has_result(&report) {
                let _ = fs::remove_file(&target);
            }
            (target, report)
        }
        Work::File(source) => {
            // Cleaned in a folder of its own first, because a conversion can change the file type.
            let folder = free_folder(parent, &format!("{}-clean", stem()));
            let report = clean_files(std::slice::from_ref(source), &folder, &job)?;
            let folder = parent.join(&report.output);
            let mut target = folder.clone();
            if let Some(cleaned) = report.files.first().and_then(|file| file.output.as_deref()) {
                let extension = Path::new(cleaned).extension().map(|extension| format!(".{}", extension.to_string_lossy())).unwrap_or_default();
                target = free_path(&parent.join(format!("{}-clean{extension}", stem())));
                fs::rename(folder.join(cleaned), &target).map_err(|error| Stop::Failed(format!("{} could not be saved: {error}", target.display())))?;
            }
            let _ = fs::remove_dir_all(&folder);
            (target, report)
        }
        Work::Folder(_) | Work::Files(_) => {
            let (target, sources) = match work {
                Work::Files(sources) => (free_folder(parent, "Cleaned"), &sources[..]),
                _ => (free_folder(parent, &format!("{name}-clean")), std::slice::from_ref(first)),
            };
            let report = clean_files(sources, &target, &job)?;
            let target = parent.join(&report.output);
            if !has_result(&report) {
                let _ = fs::remove_dir_all(&target);
            }
            (target, report)
        }
    };
    report.output = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    if let (Work::File(_), Some(file)) = (work, report.files.first_mut()) {
        file.output = file.output.take().map(|_| report.output.clone());
    }
    Ok(Done { path: has_result(&report).then_some(path), report })
}

/// "12 cleaned, 40 already clean, 2 left out"
pub fn summary(report: &Report) -> String {
    let label = |outcome| match outcome {
        Outcome::Cleaned => "cleaned",
        Outcome::Stripped => "fully stripped",
        Outcome::Clean => "already clean",
        Outcome::Kept => "other files kept",
        Outcome::Archive => "ZIP archives inside",
        Outcome::Removed => "removed",
        Outcome::Failed => "left out",
    };
    let parts: Vec<String> = Outcome::ALL.into_iter().filter(|outcome| report.count(*outcome) > 0).map(|outcome| format!("{} {}", report.count(outcome), label(outcome))).collect();
    parts.join(", ")
}
