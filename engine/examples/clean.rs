//! Cleans an archive or folder and prints how long it took. For measurements.
//!
//!   cargo run --release --example clean -- <photos.zip | folder> <target> [ai | private | all] [threads]

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Instant;

use metaforge_engine::batch::{Job, Limits, Options, Outcome, clean_files, clean_zip_file, default_threads, is_zip_name};
use metaforge_engine::cleaner::Level;
use metaforge_engine::writer::NoConversion;

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let (source, target) = (PathBuf::from(&arguments[0]), Path::new(&arguments[1]));
    let options = Options { level: arguments.get(2).and_then(|name| Level::parse(name)).unwrap_or(Level::Ai), ..Options::default() };
    let threads = arguments.get(3).and_then(|threads| threads.parse().ok()).unwrap_or_else(default_threads);
    let job = Job { options, limits: Limits::NATIVE, convert: &NoConversion, cancel: &AtomicBool::new(false), progress: &|_| {}, threads };
    let started = Instant::now();
    let report = if is_zip_name(&arguments[0]) { clean_zip_file(&source, target, &job) } else { clean_files(&[source], target, &job) };
    let seconds = started.elapsed().as_secs_f64();
    match report {
        Ok(report) => {
            let counts: Vec<String> = Outcome::ALL.into_iter().filter(|outcome| report.count(*outcome) > 0).map(|outcome| format!("{} {}", report.count(outcome), outcome.name())).collect();
            println!("{seconds:.2} s with {threads} threads, {} MB: {}", report.bytes_before >> 20, counts.join(", "));
        }
        Err(problem) => println!("{problem}"),
    }
}
