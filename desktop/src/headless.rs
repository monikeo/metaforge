//! "Clean with MetaForge" in the right-click menu of Explorer: cleans files without opening the window, which would need
//! several hundred megabytes of memory. Shows the progress dialog of Windows for longer jobs, and a summary at the end.

use std::ffi::OsString;
use std::fs;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use metaforge_engine::batch::{Outcome, Stop};
use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance};
use windows::Win32::System::Threading::{CreateMutexW, INFINITE, ReleaseMutex, WaitForSingleObject};
use windows::Win32::UI::Shell::{CLSID_ProgressDialog, IProgressDialog, PROGDLG_AUTOTIME, PROGDLG_NORMAL};
use windows::core::{HSTRING, w};

use crate::convert::Com;
use crate::jobs::{Done, Settings, Work, plan, run, summary};

/// Held while the files of one selection are collected.
struct Turn(HANDLE);
impl Turn {
    fn wait() -> Option<Self> {
        // SAFETY: the name is a constant string that ends with a zero, and the handle is closed in `drop`.
        unsafe {
            let handle = CreateMutexW(None, false, w!("Local\\MetaForge.RightClick")).ok()?;
            WaitForSingleObject(handle, INFINITE);
            Some(Turn(handle))
        }
    }
}
impl Drop for Turn {
    fn drop(&mut self) {
        // SAFETY: the handle is valid, and this thread waited for it.
        unsafe {
            let _ = ReleaseMutex(self.0);
            let _ = CloseHandle(self.0);
        }
    }
}

/// Explorer starts one process for every selected file. The first one takes the files of all others, so there is one job
/// and one summary. Returns nothing when another process took this one's files.
fn collect(folder: &Path, own: &[PathBuf]) -> Vec<PathBuf> {
    let entry = folder.join(format!("{}.txt", std::process::id()));
    let line = |path: &PathBuf| path.as_os_str().encode_wide().chain([0]).flat_map(u16::to_le_bytes).collect::<Vec<u8>>();
    if fs::create_dir_all(folder).and_then(|()| fs::write(&entry, own.iter().flat_map(line).collect::<Vec<u8>>())).is_err() {
        return own.to_vec();
    }
    let Some(_turn) = Turn::wait() else { return own.to_vec() };
    if !entry.exists() {
        return Vec::new();
    }
    let waiting = || fs::read_dir(folder).into_iter().flatten().flatten().map(|entry| entry.path()).collect::<Vec<_>>();
    // Waits until no further process has added files for a moment.
    let mut seen = 0;
    while waiting().len() > seen {
        seen = waiting().len();
        std::thread::sleep(Duration::from_millis(350));
    }
    let mut paths = Vec::new();
    for entry in waiting() {
        // Left over from a process that was stopped: nobody expects these files to be cleaned any more.
        let is_old = fs::metadata(&entry).and_then(|about| about.modified()).is_ok_and(|time| time.elapsed().is_ok_and(|age| age > Duration::from_secs(60)));
        let text = fs::read(&entry).unwrap_or_default();
        if fs::remove_file(&entry).is_ok() && !is_old {
            let units: Vec<u16> = text.as_chunks::<2>().0.iter().map(|pair| u16::from_le_bytes(*pair)).collect();
            paths.extend(units.split(|unit| *unit == 0).filter(|path| !path.is_empty()).map(|path| PathBuf::from(OsString::from_wide(path))));
        }
    }
    paths.sort();
    paths.dedup();
    paths
}

/// The progress dialog that Windows also uses for copying files.
struct Dialog(IProgressDialog);
impl Dialog {
    fn open() -> Option<Self> {
        // SAFETY: COM is ready on this thread, and every string outlives its call.
        unsafe {
            let dialog: IProgressDialog = CoCreateInstance(&CLSID_ProgressDialog, None, CLSCTX_INPROC_SERVER).ok()?;
            dialog.SetTitle(w!("MetaForge")).ok()?;
            dialog.SetLine(1, w!("Cleaning a copy of your files"), false, None).ok()?;
            dialog.SetCancelMsg(w!("Cancelling…"), None).ok()?;
            dialog.StartProgressDialog(None, None, PROGDLG_NORMAL | PROGDLG_AUTOTIME, None).ok()?;
            Some(Dialog(dialog))
        }
    }
    /// Shows how far the job is. Returns true when the user cancelled.
    fn update(&self, done: usize, total: usize, current: &str) -> bool {
        // SAFETY: as in `open`.
        unsafe {
            let _ = self.0.SetLine(2, &HSTRING::from(current), true, None);
            let _ = self.0.SetProgress64(done as u64, total.max(1) as u64);
            self.0.HasUserCancelled().as_bool()
        }
    }
}
impl Drop for Dialog {
    fn drop(&mut self) {
        // SAFETY: the dialog was started in `open`.
        let _ = unsafe { self.0.StopProgressDialog() };
    }
}

type Results = Vec<(Work, Result<Done, Stop>)>;

fn clean(works: Vec<Work>, settings: &Settings) -> Results {
    let (cancel, state) = (AtomicBool::new(false), Mutex::new((0, 0, String::new())));
    let started = Instant::now();
    std::thread::scope(|scope| {
        let worker = scope.spawn(|| {
            let mut results = Results::new();
            for work in works {
                let result = run(&work, None, settings, &cancel, &|progress| {
                    if let Ok(mut state) = state.lock() {
                        *state = (progress.done, progress.total, progress.current.to_string());
                    }
                });
                let stopped = matches!(result, Err(Stop::Cancelled));
                results.push((work, result));
                if stopped {
                    break;
                }
            }
            results
        });
        let mut dialog = None;
        while !worker.is_finished() {
            std::thread::sleep(Duration::from_millis(50));
            // A few photos are done before a dialog could be read.
            if dialog.is_none() && started.elapsed() > Duration::from_millis(700) {
                dialog = Dialog::open();
            }
            if let (Some(dialog), Ok(state)) = (&dialog, state.lock())
                && dialog.update(state.0, state.1, &state.2)
            {
                cancel.store(true, Ordering::Relaxed);
            }
        }
        worker.join().unwrap_or_default()
    })
}

fn describe(results: &Results, level: &str) -> (MessageLevel, String, Option<PathBuf>) {
    let level = match level {
        "private" => "AI labels, location and device details were removed.",
        "all" => "All metadata was removed.",
        _ => "AI labels were removed. Location and camera details stay; choose another level in MetaForge.",
    };
    let (mut lines, mut problem, mut saved) = (Vec::new(), false, None);
    for (work, result) in results {
        match result {
            Ok(Done { path, report }) => {
                let name = path.as_ref().and_then(|path| path.file_name()).map_or_else(|| format!("{}: nothing could be cleaned", report.source), |name| name.to_string_lossy().into_owned());
                lines.push(format!("{name}\n{}", summary(report)));
                problem |= report.count(Outcome::Failed) > 0;
                lines.extend(report.files.iter().filter(|file| file.outcome == Outcome::Failed).take(3).map(|file| format!("{}: {}", file.path, file.note.as_deref().unwrap_or("Could not be cleaned."))));
                saved = saved.or_else(|| path.clone());
            }
            Err(Stop::Cancelled) => lines.push("Cleaning was cancelled. No copy was saved.".into()),
            Err(Stop::Failed(message)) => {
                problem = true;
                let source = match work {
                    Work::Archive(path) | Work::Folder(path) | Work::File(path) => path.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                    Work::Files(paths) => format!("{} files", paths.len()),
                };
                lines.push(format!("{source} could not be cleaned.\n{message}"));
            }
        }
    }
    let hidden = lines.len().saturating_sub(12);
    lines.truncate(12);
    if hidden > 0 {
        lines.push(format!("and {hidden} more"));
    }
    if saved.is_some() {
        lines.push(format!("{level} The originals are unchanged."));
    }
    (if problem { MessageLevel::Warning } else { MessageLevel::Info }, lines.join("\n\n"), saved)
}

/// Cleans the files that Explorer passed on.
pub fn right_click(paths: Vec<PathBuf>) {
    let Some(folder) = crate::data_folder() else { return };
    let paths = collect(&folder.join("right-click"), &paths);
    if paths.is_empty() {
        return;
    }
    let settings = Settings::load();
    let _com = Com::start(COINIT_APARTMENTTHREADED);
    let results = clean(plan(paths), &settings);
    let (level, text, saved) = describe(&results, &settings.level);
    let message = MessageDialog::new().set_title("MetaForge").set_level(level).set_description(text);
    if let Some(saved) = saved {
        const SHOW: &str = "Show in folder";
        if message.set_buttons(MessageButtons::OkCancelCustom(SHOW.into(), "Close".into())).show() == MessageDialogResult::Custom(SHOW.into()) {
            crate::shell::show_in_folder(&saved);
        }
    } else {
        message.show();
    }
}
