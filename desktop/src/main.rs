// Without a console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let mut arguments = std::env::args_os().skip(1);
    match arguments.next().as_deref().and_then(std::ffi::OsStr::to_str) {
        // Explorer: MetaForge.exe --clean "C:\Photos\Holiday"
        Some("--clean") => metaforge_desktop::headless::right_click(arguments.map(Into::into).collect()),
        // The uninstaller, when the user also wants the settings gone.
        Some("--forget-key") => drop(metaforge_desktop::gemini::save_key("")),
        _ => metaforge_desktop::app::open(),
    }
}
