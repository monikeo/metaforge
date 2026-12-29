//! Files and folders the user dropped on the window or chose in a dialog.
//!
//! The page never handles paths it could make up. It passes on the file objects of a drop or a file dialog, WebView2 tells
//! this side where they are, and the page gets a number for each of them. Commands only accept these numbers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use metaforge_engine::batch::{is_image_name, is_zip_name};
use serde::Serialize;
use tauri::webview::PlatformWebview;
use tauri::{AppHandle, Manager};
use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs, ICoreWebView2WebMessageReceivedEventArgs2};
use webview2_com::{WebMessageReceivedEventHandler, take_pwstr};
use windows::core::{Interface, PWSTR};

/// What the page learns about a file or folder.
#[derive(Clone, Serialize)]
pub struct Item {
    pub id: u32,
    pub name: String,
    /// The folder it is in, for display.
    pub folder: String,
    pub kind: &'static str,
}

#[derive(Default)]
struct Paths {
    known: Vec<PathBuf>,
    /// Paths that arrived for a request of the page and were not collected yet.
    arrived: HashMap<u32, Vec<PathBuf>>,
}
#[derive(Default)]
pub struct Picked {
    paths: Mutex<Paths>,
    changed: Condvar,
}
impl Picked {
    fn lock(&self) -> MutexGuard<'_, Paths> {
        self.paths.lock().unwrap_or_else(PoisonError::into_inner)
    }
    pub fn add(&self, path: PathBuf) -> Item {
        let mut paths = self.lock();
        let id = paths.known.iter().position(|known| *known == path).unwrap_or_else(|| {
            paths.known.push(path.clone());
            paths.known.len() - 1
        });
        let text = path.to_string_lossy();
        let kind = if path.is_dir() { "folder" } else if is_zip_name(&text) { "zip" } else if is_image_name(&text) { "image" } else { "other" };
        Item {
            id: id as u32,
            name: path.file_name().map_or_else(|| text.to_string(), |name| name.to_string_lossy().into_owned()),
            folder: path.parent().unwrap_or(Path::new("")).to_string_lossy().into_owned(),
            kind,
        }
    }
    pub fn get(&self, id: u32) -> Result<PathBuf, String> {
        self.lock().known.get(id as usize).cloned().ok_or_else(|| "This file is not known any more. Choose it again.".into())
    }
    /// Waits for the file objects that the page sent with this number.
    pub fn take(&self, request: u32) -> Vec<Item> {
        let (mut paths, _) = self.changed.wait_timeout_while(self.lock(), Duration::from_secs(5), |paths| !paths.arrived.contains_key(&request)).unwrap_or_else(PoisonError::into_inner);
        let arrived = paths.arrived.remove(&request).unwrap_or_default();
        drop(paths);
        arrived.into_iter().map(|path| self.add(path)).collect()
    }
    fn arrive(&self, request: u32, found: Vec<PathBuf>) {
        self.lock().arrived.insert(request, found);
        self.changed.notify_all();
    }
}

/// Listens for file objects from the page: `chrome.webview.postMessageWithAdditionalObjects('{"files": number, …}', files)`.
/// The message is a string, because Tauri's own listener fails for anything else, and WebView2 stops at the first listener that
/// fails. See `diskItems` in src/lib/desktop.ts.
pub fn listen(webview: &PlatformWebview, app: AppHandle) {
    let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, arguments| {
        if let Some(arguments) = arguments
            && let Some((request, paths)) = unsafe { read(&arguments) }
        {
            app.state::<Picked>().arrive(request, paths);
        }
        Ok(())
    }));
    let mut token = 0;
    // SAFETY: this runs on the thread of the window, as WebView2 requires. The handler lives as long as the page.
    let added = unsafe { webview.controller().CoreWebView2().and_then(|core| core.add_WebMessageReceived(&handler, &mut token)) };
    if let Err(error) = added {
        eprintln!("Dropped files cannot be read: {error}");
    }
}
/// The request number and the paths of a message. The messages of Tauri itself have no number.
///
/// # Safety
/// `arguments` must come from WebView2, on the thread of the window.
unsafe fn read(arguments: &ICoreWebView2WebMessageReceivedEventArgs) -> Option<(u32, Vec<PathBuf>)> {
    unsafe {
        let mut json = PWSTR::null();
        arguments.TryGetWebMessageAsString(&mut json).ok()?;
        let message: serde_json::Value = serde_json::from_str(&take_pwstr(json)).ok()?;
        let request = u32::try_from(message.get("files")?.as_u64()?).ok()?;
        let objects = arguments.cast::<ICoreWebView2WebMessageReceivedEventArgs2>().and_then(|arguments| arguments.AdditionalObjects()).ok()?;
        let mut count = 0;
        objects.Count(&mut count).ok()?;
        let path = |index| {
            let mut path = PWSTR::null();
            objects.GetValueAtIndex(index).ok()?.cast::<ICoreWebView2File>().ok()?.Path(&mut path).ok()?;
            Some(PathBuf::from(take_pwstr(path))).filter(|path| path.is_absolute())
        };
        Some((request, (0..count).filter_map(path).collect()))
    }
}
