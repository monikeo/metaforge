//! MetaForge for Windows. `MetaForge.exe` opens the window, or cleans files without it when Explorer starts it from the
//! right-click menu. `metaforge-cli.exe` does the same from a command line.

use std::io;
use std::path::PathBuf;

use serde::Serialize;
use serde::de::DeserializeOwned;

pub mod app;
pub mod convert;
pub mod gemini;
pub mod headless;
pub mod jobs;
mod picked;
pub mod shell;
pub mod update;

/// Where the app keeps its settings, next to the storage of the page.
pub fn data_folder() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|folder| PathBuf::from(folder).join("com.metaforge.desktop"))
}
/// The settings in a file of that folder. Defaults replace a file that is missing or damaged.
fn read_settings<T: Default + DeserializeOwned>(name: &str) -> T {
    data_folder().and_then(|folder| std::fs::read(folder.join(name)).ok()).and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default()
}
fn save_settings(name: &str, settings: &impl Serialize) -> io::Result<()> {
    let folder = data_folder().ok_or_else(|| io::Error::other("Windows has no folder for the settings."))?;
    std::fs::create_dir_all(&folder)?;
    // Under another name first: the app can end at any time, and must not leave half a file.
    let unfinished = folder.join(format!("{name}.{}", std::process::id()));
    std::fs::write(&unfinished, serde_json::to_vec(settings)?)?;
    std::fs::rename(&unfinished, folder.join(name)).inspect_err(|_| drop(std::fs::remove_file(&unfinished)))
}
