//! MetaForge on the command line.

use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use metaforge_desktop::jobs::{Settings, plan, run, summary};
use metaforge_engine::batch::{Outcome, Stop};
use metaforge_engine::cleaner::Level;
use metaforge_engine::reader::scan;
use metaforge_engine::value::object_json;
use windows::Win32::System::Console::SetConsoleCtrlHandler;
use windows::core::BOOL;

const HELP: &str = "\
MetaForge finds and removes AI labels and private metadata in images. Originals are never changed.

  metaforge-cli clean <files, folders or ZIP archives> [options]
      Saves cleaned copies next to the originals: photos-clean.zip, Holiday-clean, photo-clean.jpg.
      --to <folder>     Save the copies there instead.
      --level <level>   ai       AI labels, prompts and AI tool names (default)
                        private  also location, serial numbers, owner and other device details
                        all      every metadata block
      --drop-credits    With \"all\": also remove creator and copyright.
      --keep-sidecars   Keep prompt and workflow files that belong to an image.
      --keep-system     Keep system files such as __MACOSX and Thumbs.db.
      --json            Print one report per line as JSON.

  metaforge-cli scan <images> [--json]
      Shows what an image carries, without changing anything.

Result codes: 0 everything worked, 1 some files could not be cleaned or read, 2 wrong usage, 3 cancelled.";

static CANCEL: AtomicBool = AtomicBool::new(false);
/// Ctrl+C stops the job properly, so no unfinished files stay behind. Pressing it again ends the program at once.
unsafe extern "system" fn on_break(_: u32) -> BOOL {
    BOOL::from(!CANCEL.swap(true, Ordering::Relaxed))
}

struct Arguments {
    paths: Vec<PathBuf>,
    to: Option<PathBuf>,
    settings: Settings,
    json: bool,
}
fn read_arguments(arguments: impl Iterator<Item = std::ffi::OsString>, cleaning: bool) -> Result<Arguments, String> {
    let mut out = Arguments { paths: Vec::new(), to: None, settings: Settings::default(), json: false };
    let mut arguments = arguments.peekable();
    let mut only_paths = false;
    while let Some(argument) = arguments.next() {
        let text = argument.to_string_lossy();
        if only_paths || !text.starts_with("--") {
            out.paths.push(argument.into());
            continue;
        }
        let mut value = || arguments.next().ok_or_else(|| format!("{text} needs a value."));
        match &*text {
            "--" => only_paths = true,
            "--json" => out.json = true,
            "--to" if cleaning => out.to = Some(value()?.into()),
            "--level" if cleaning => {
                out.settings.level = value()?.to_string_lossy().into_owned();
                Level::parse(&out.settings.level).ok_or("The level is ai, private or all.")?;
            }
            "--drop-credits" if cleaning => out.settings.keep_attribution = false,
            "--keep-sidecars" if cleaning => out.settings.drop_ai_sidecars = false,
            "--keep-system" if cleaning => out.settings.drop_system_files = false,
            _ => return Err(format!("{text} is not an option.")),
        }
    }
    if out.paths.is_empty() {
        return Err("Name at least one file or folder.".into());
    }
    // Results are shown as full paths, and "." has a name that way.
    for path in &mut out.paths {
        *path = std::path::absolute(&*path).map_err(|error| format!("{}: {error}", path.display()))?;
        if !path.exists() {
            return Err(format!("{} does not exist.", path.display()));
        }
    }
    if let Some(to) = &mut out.to {
        *to = std::path::absolute(&*to).map_err(|error| error.to_string())?;
        std::fs::create_dir_all(&*to).map_err(|error| format!("{} cannot be used: {error}", to.display()))?;
    }
    Ok(out)
}

fn clean(arguments: Arguments) -> ExitCode {
    let Arguments { paths, to, settings, json } = arguments;
    // SAFETY: the handler is a plain function that only touches an atomic value.
    let _ = unsafe { SetConsoleCtrlHandler(Some(on_break), true) };
    let live = !json && std::io::stderr().is_terminal();
    let mut problem = false;
    for work in plan(paths) {
        let started = Instant::now();
        let shown = std::sync::Mutex::new(Instant::now());
        let result = run(&work, to.as_deref(), &settings, &CANCEL, &|progress| {
            if live
                && let Ok(mut shown) = shown.try_lock()
                && shown.elapsed().as_millis() > 100
            {
                *shown = Instant::now();
                let _ = write!(std::io::stderr(), "\r{} of {} files ", progress.done, progress.total);
            }
        });
        if live {
            let _ = write!(std::io::stderr(), "\r{:40}\r", "");
        }
        match result {
            Ok(done) => {
                let saved = done.path.as_ref().map(|path| path.display().to_string());
                if json {
                    println!("{{\"saved\":{},\"report\":{}}}", serde_json::to_string(&saved).unwrap_or_else(|_| "null".into()), object_json(&done.report.to_value(), false));
                } else {
                    println!("{}", saved.unwrap_or_else(|| format!("{}: nothing could be cleaned", done.report.source)));
                    println!("  {} ({:.1} s)", summary(&done.report), started.elapsed().as_secs_f64());
                    done.report.files.iter().filter(|file| file.outcome == Outcome::Failed).for_each(|file| println!("  left out: {} - {}", file.path, file.note.as_deref().unwrap_or("could not be cleaned")));
                }
                problem |= done.report.count(Outcome::Failed) > 0;
            }
            Err(Stop::Cancelled) => {
                eprintln!("Cancelled. Nothing was saved for this job.");
                return ExitCode::from(3);
            }
            Err(Stop::Failed(message)) => {
                eprintln!("{message}");
                problem = true;
            }
        }
    }
    ExitCode::from(u8::from(problem))
}

fn scan_images(arguments: Arguments) -> ExitCode {
    let mut problem = false;
    for path in &arguments.paths {
        let read = |path: &Path| std::fs::read(path).map_err(|error| error.to_string()).and_then(|bytes| scan(&bytes));
        match read(path) {
            Ok(found) if arguments.json => println!("{{\"file\":{},\"scan\":{}}}", serde_json::to_string(&path.to_string_lossy()).unwrap_or_default(), object_json(&found.into_value(), true)),
            Ok(found) => {
                println!("{}", path.display());
                let signals: Vec<String> = found.provenance.signals.iter().map(|signal| signal.finding.label.clone()).collect();
                println!("  AI: {}", if signals.is_empty() { "nothing found".into() } else { signals.join(", ") });
                println!("  Privacy: {}", found.privacy.risk_level().to_lowercase());
            }
            Err(message) => {
                eprintln!("{}: {message}", path.display());
                problem = true;
            }
        }
    }
    ExitCode::from(u8::from(problem))
}

fn main() -> ExitCode {
    let mut arguments = std::env::args_os().skip(1);
    let command = arguments.next().map(|command| command.to_string_lossy().into_owned()).unwrap_or_default();
    let cleaning = command == "clean";
    match &*command {
        "clean" | "scan" => match read_arguments(arguments, cleaning) {
            Ok(arguments) if cleaning => clean(arguments),
            Ok(arguments) => scan_images(arguments),
            Err(message) => {
                eprintln!("{message}\n\nRun metaforge-cli --help for examples.");
                ExitCode::from(2)
            }
        },
        "" | "help" | "-h" | "--help" | "/?" => {
            println!("{HELP}");
            ExitCode::SUCCESS
        }
        "-V" | "--version" => {
            println!("metaforge-cli {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("\"{command}\" is not a command.\n\n{HELP}");
            ExitCode::from(2)
        }
    }
}
