//! Opening things outside the app.

use std::path::Path;

use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;
use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems, ShellExecuteW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, w};

use crate::convert::Com;

/// Opens the folder of a file or folder in Explorer and selects it there.
pub fn show_in_folder(path: &Path) {
    let _com = Com::start(COINIT_APARTMENTTHREADED);
    // SAFETY: the list that ILCreateFromPathW returns is checked, used and freed here.
    unsafe {
        let item = ILCreateFromPathW(&HSTRING::from(path));
        if !item.is_null() {
            let _ = SHOpenFolderAndSelectItems(item, None, 0);
            ILFree(Some(item));
        }
    }
}
/// Opens a web page in the user's browser. Nothing but https addresses is passed on.
pub fn open_page(address: &str) {
    if address.starts_with("https://") {
        // SAFETY: the strings outlive the call.
        unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(address), None, None, SW_SHOWNORMAL) };
    }
}
