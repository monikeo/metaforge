//! Opening things outside the app.

use std::path::{Path, PathBuf};

use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Com::COINIT_APARTMENTTHREADED;
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW};
use windows::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems, ShellExecuteW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, PWSTR, w};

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

/// Whether another process runs a program from the folder of this one: a job from the right-click menu, or the command line.
/// An installer would stop it in the middle of its work.
pub fn is_also_running() -> bool {
    let folder = |program: PathBuf| program.parent().and_then(|folder| folder.canonicalize().ok());
    let Some(own) = std::env::current_exe().ok().and_then(folder) else { return false };
    processes().into_iter().any(|id| id != std::process::id() && program_of(id).and_then(folder).as_ref() == Some(&own))
}
fn processes() -> Vec<u32> {
    let mut found = Vec::new();
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    // SAFETY: the entry states its size, and the list is closed after its last use.
    unsafe {
        let Ok(list) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return found };
        let mut next = Process32FirstW(list, &mut entry);
        while next.is_ok() {
            found.push(entry.th32ProcessID);
            next = Process32NextW(list, &mut entry);
        }
        let _ = CloseHandle(list);
    }
    found
}
/// The program a process runs, or nothing for a process that belongs to someone else.
fn program_of(process: u32) -> Option<PathBuf> {
    let mut path = [0; 32768];
    let mut length = path.len() as u32;
    // SAFETY: Windows writes at most `length` characters into the buffer, and the handle is closed after its last use.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process).ok()?;
        let result = QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut length);
        let _ = CloseHandle(handle);
        result.ok()?;
    }
    Some(PathBuf::from(String::from_utf16_lossy(&path[..length as usize])))
}
