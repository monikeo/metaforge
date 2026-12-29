//! MetaForge for Windows. `MetaForge.exe` opens the window, or cleans files without it when Explorer starts it from the
//! right-click menu. `metaforge-cli.exe` does the same from a command line.

use std::path::PathBuf;

pub mod app;
pub mod convert;
pub mod gemini;
pub mod headless;
pub mod jobs;
mod picked;
pub mod shell;

/// Where the app keeps its settings, next to the storage of the page.
pub fn data_folder() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|folder| PathBuf::from(folder).join("com.metaforge.desktop"))
}
