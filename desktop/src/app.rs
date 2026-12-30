//! The window: the same interface as the web version, with the native engine behind it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use metaforge_engine::value::object_json;
use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use serde::Serialize;
use tauri::async_runtime::spawn_blocking;
use tauri::ipc::{Channel, Response};
use tauri::webview::{Color, NewWindowResponse};
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::jobs::{Settings, plan, run};
use crate::picked::{Item, Picked, listen};
use crate::update::{Status, Updates};
use crate::{gemini, shell};

const WINDOW: &str = "main";

#[derive(Default)]
struct Running {
    jobs: Mutex<HashMap<u32, Arc<AtomicBool>>>,
    /// True while closing the window would lose something.
    busy: AtomicBool,
    asking: AtomicBool,
    /// True once an installer is about to replace the app. No job may start any more.
    ending: AtomicBool,
}
impl Running {
    fn jobs(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Arc<AtomicBool>>> {
        self.jobs.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// Cancels every job and waits until they have deleted what is not finished. Returns false when one takes too long.
    fn stop_jobs(&self) -> bool {
        self.jobs().values().for_each(|cancel| cancel.store(true, Ordering::Relaxed));
        for _ in 0..100 {
            if self.jobs().is_empty() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}
#[derive(Clone, Serialize)]
struct Step {
    done: usize,
    total: usize,
    current: String,
}

/// Runs something slow away from the threads that answer the page.
async fn background<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    spawn_blocking(work).await.map_err(|_| "The app could not finish this. Try again.".into())
}

/// The files and folders that belong to file objects the page has just sent.
#[tauri::command]
async fn picked(app: AppHandle, request: u32) -> Result<Vec<Item>, String> {
    background(move || app.state::<Picked>().take(request)).await
}
#[tauri::command]
async fn choose_folder(window: WebviewWindow, title: String) -> Result<Option<Item>, String> {
    background(move || FileDialog::new().set_title(title).set_parent(&window).pick_folder().map(|folder| window.state::<Picked>().add(folder))).await
}

/// Cleans copies of files on disk. The answer is `{ report, saved }`, where `saved` is the new file or folder.
#[tauri::command]
async fn clean(app: AppHandle, job: u32, items: Vec<u32>, output: Option<u32>, options: Settings, on_step: Channel<Step>) -> Result<Response, String> {
    let known = app.state::<Picked>();
    let sources = items.into_iter().map(|id| known.get(id)).collect::<Result<Vec<PathBuf>, _>>()?;
    let output = output.map(|id| known.get(id)).transpose()?;
    let works = plan(sources);
    let cancel = Arc::new(AtomicBool::new(false));
    let running = app.state::<Running>();
    running.jobs().insert(job, cancel.clone());
    if running.ending.load(Ordering::SeqCst) {
        running.jobs().remove(&job);
        return Err("MetaForge is about to restart with the new version.".into());
    }
    let started = Instant::now();
    let shown = AtomicU64::new(0);
    let result = background(move || {
        let [work] = &works[..] else { return Err("Clean one archive, folder or group of files at a time.".into()) };
        run(work, output.as_deref(), &options, &cancel, &|progress| {
            // The page cannot show more than a few steps per second anyway.
            let now = started.elapsed().as_millis() as u64 + 100;
            if now >= shown.load(Ordering::Relaxed) + 100 {
                shown.store(now, Ordering::Relaxed);
                let _ = on_step.send(Step { done: progress.done, total: progress.total, current: progress.current.into() });
            }
        })
        .map_err(|stop| stop.to_string())
    })
    .await;
    running.jobs().remove(&job);
    let done = result??;
    let saved = done.path.map(|path| known.add(path));
    let saved = serde_json::to_string(&saved).map_err(|error| error.to_string())?;
    Ok(Response::new(format!("{{\"report\":{},\"saved\":{saved}}}", object_json(&done.report.to_value(), false))))
}
/// Returns false for a job that has not started yet, or has ended.
#[tauri::command]
fn cancel(running: State<Running>, job: u32) -> bool {
    let jobs = running.jobs();
    let cancel = jobs.get(&job);
    cancel.inspect(|cancel| cancel.store(true, Ordering::Relaxed)).is_some()
}
#[tauri::command]
async fn show_in_folder(app: AppHandle, item: u32) -> Result<(), String> {
    let path = app.state::<Picked>().get(item)?;
    if !path.exists() {
        return Err(format!("{} was moved or deleted.", path.display()));
    }
    background(move || shell::show_in_folder(&path)).await
}
#[tauri::command]
fn remember_options(options: Settings) -> Result<(), String> {
    options.save()
}
/// Tells whether closing the window would lose images or a running job.
#[tauri::command]
fn set_busy(running: State<Running>, busy: bool) {
    running.busy.store(busy, Ordering::Relaxed);
}

#[tauri::command]
fn has_key() -> bool {
    gemini::read_key().is_some()
}
#[tauri::command]
fn save_key(key: String) -> Result<(), String> {
    gemini::save_key(&key)
}
#[tauri::command]
async fn analyze(model: String, prompt: String, mime_type: String, image: String) -> Result<serde_json::Value, String> {
    background(move || gemini::analyze(&model, &prompt, &mime_type, &image)).await?
}

#[tauri::command]
fn update_status(app: AppHandle) -> Status {
    app.state::<Updates>().status(&app)
}
/// `asked` is false for the check at every start, which is skipped unless it is due.
#[tauri::command]
async fn check_for_updates(app: AppHandle, asked: bool) -> Result<Status, String> {
    let updates = app.state::<Updates>();
    updates.check(&app, asked).await?;
    Ok(updates.status(&app))
}
#[tauri::command]
fn set_automatic_updates(updates: State<Updates>, automatic: bool) -> Result<(), String> {
    updates.set_automatic(automatic)
}
#[derive(Clone, Serialize)]
struct Loaded {
    done: u64,
    total: Option<u64>,
}
/// Installs the version that was found, which ends the app. Returns only when the user would rather keep it open for now.
#[tauri::command]
async fn install_update(window: WebviewWindow, on_step: Channel<Loaded>) -> Result<(), String> {
    let mut shown = Instant::now();
    window.state::<Updates>().download(move |done, total| {
        if shown.elapsed() >= Duration::from_millis(100) || Some(done) == total {
            shown = Instant::now();
            let _ = on_step.send(Loaded { done, total });
        }
    }).await?;
    background(move || {
        let running = window.state::<Running>();
        // Asked only now, because the user could go on working during the download.
        let is_busy = running.busy.load(Ordering::Relaxed) || !running.jobs().is_empty();
        if is_busy && !may_lose_work(&window, "Close MetaForge and install the update?", "Install") {
            return Ok(());
        }
        running.ending.store(true, Ordering::SeqCst);
        let result = if shell::is_also_running() {
            Err("MetaForge is still cleaning files from the right-click menu or the command line. Try again when that is finished and its summary is closed.".into())
        } else if !running.stop_jobs() {
            Err("A job could not be stopped. Try again in a moment.".into())
        } else {
            window.state::<Updates>().install()
        };
        running.ending.store(false, Ordering::SeqCst);
        result
    })
    .await?
}

/// Only the pages of the app itself may be shown in the window.
fn is_own_page(url: &Url) -> bool {
    matches!(url.host_str(), Some("tauri.localhost")) || (cfg!(debug_assertions) && url.host_str() == Some("localhost")) || url.as_str() == "about:blank"
}
/// Asks before something is lost and waits for the answer. While the question is already on the screen, the answer is no.
fn may_lose_work(window: &WebviewWindow, question: &str, yes: &str) -> bool {
    let running = window.state::<Running>();
    if running.asking.swap(true, Ordering::Relaxed) {
        return false;
    }
    let answer = MessageDialog::new()
        .set_title(question)
        .set_description("The images in the list and any job that is running will be lost. Your original files are not affected.")
        .set_level(MessageLevel::Warning)
        .set_buttons(MessageButtons::OkCancelCustom(yes.into(), "Keep open".into()))
        .set_parent(window)
        .show();
    running.asking.store(false, Ordering::Relaxed);
    answer == MessageDialogResult::Custom(yes.into())
}
fn ask_before_closing(window: WebviewWindow) {
    std::thread::spawn(move || {
        if may_lose_work(&window, "Close MetaForge?", "Close") {
            window.state::<Running>().stop_jobs();
            let _ = window.destroy();
        }
    });
}

pub fn open() {
    let started = tauri::Builder::default()
        // A second start shows the window that is already open. Two of them would overwrite each other's settings.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window(WINDOW) {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Picked::default())
        .manage(Running::default())
        .invoke_handler(tauri::generate_handler![picked, choose_folder, clean, cancel, show_in_folder, remember_options, set_busy, has_key, save_key, analyze, update_status, check_for_updates, set_automatic_updates, install_update])
        .setup(|app| {
            app.manage(Updates::load(app.handle()));
            let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::default())
                .title("MetaForge")
                .inner_size(1320.0, 860.0)
                .min_inner_size(360.0, 480.0)
                .background_color(Color(9, 9, 11, 255))
                // The page handles drops itself, as in the web version.
                .disable_drag_drop_handler()
                .zoom_hotkeys_enabled(true)
                .on_navigation(is_own_page)
                .on_new_window(|url, _| {
                    shell::open_page(url.as_str());
                    NewWindowResponse::Deny
                })
                .build()?;
            let handle = app.handle().clone();
            window.with_webview(move |webview| listen(&webview, handle))?;
            let closing = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event
                    && closing.state::<Running>().busy.load(Ordering::Relaxed)
                {
                    api.prevent_close();
                    ask_before_closing(closing.clone());
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!());
    if let Err(error) = started {
        MessageDialog::new()
            .set_title("MetaForge could not start")
            .set_level(MessageLevel::Error)
            .set_description(format!("{error}\n\nMetaForge needs the Microsoft Edge WebView2 Runtime, which is part of Windows 11 and can be installed on Windows 10."))
            .show();
        std::process::exit(1);
    }
}
