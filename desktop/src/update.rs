//! Looks for new versions on GitHub and installs them.
//!
//! Only this side contacts GitHub, and the request says nothing about the user, their files or the installed version. The page
//! learns the new version, its notes and how far the download is. An installer only runs when it was signed for exactly that
//! version, with the private key that belongs to the public key in tauri.conf.json.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_updater::{Error, Update, Updater, UpdaterExt};

/// In the folder of the app's settings.
const FILE: &str = "updates.json";
const DAY: u64 = 24 * 60 * 60;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    /// Whether the app looks for a new version by itself.
    automatic: bool,
    /// When GitHub was last asked, in seconds since 1970.
    checked: u64,
    /// What GitHub said about a newer version, so every start shows it until it is installed.
    found: Option<Value>,
}
impl Default for Saved {
    fn default() -> Self {
        Saved { automatic: true, checked: 0, found: None }
    }
}
#[derive(Clone)]
struct Found {
    update: Update,
    /// The downloaded installer. Its signature was checked, and is checked again right before it runs.
    installer: Option<Arc<Vec<u8>>>,
}
struct Known {
    saved: Saved,
    found: Option<Found>,
}
pub struct Updates(Mutex<Known>);

/// What the page may know.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    version: String,
    /// False for a copy that did not come from the installer, or was built without the public key.
    can_update: bool,
    automatic: bool,
    found: Option<Release>,
}
#[derive(Serialize)]
struct Release {
    version: String,
    notes: String,
}

impl Updates {
    pub fn load(app: &AppHandle) -> Self {
        std::thread::spawn(delete_old_installers);
        let saved: Saved = crate::read_settings(FILE);
        // Nothing is left of it once that version is installed. Copies without an installer share these settings, but not the offer.
        let found = saved.found.clone().filter(|_| can_update(app)).and_then(|answer| updater(app).ok()?.restore_update(answer).ok()?);
        Updates(Mutex::new(Known { saved, found: found.map(|update| Found { update, installer: None }) }))
    }
    fn lock(&self) -> MutexGuard<'_, Known> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
    pub fn status(&self, app: &AppHandle) -> Status {
        let known = self.lock();
        Status {
            version: app.package_info().version.to_string(),
            can_update: can_update(app),
            automatic: known.saved.automatic,
            found: known.found.as_ref().map(|Found { update, .. }| Release {
                version: update.version.clone(),
                notes: update.body.as_deref().unwrap_or_default().trim().chars().take(4000).collect(),
            }),
        }
    }
    pub fn set_automatic(&self, automatic: bool) -> Result<(), String> {
        let mut known = self.lock();
        known.saved.automatic = automatic;
        crate::save_settings(FILE, &known.saved).map_err(|error| format!("This setting could not be saved: {error}"))
    }

    /// Asks GitHub for the newest version. Without `asked` it does so once a day at most, and only when the user allows it.
    /// Problems are then ignored: the next start tries again.
    pub async fn check(&self, app: &AppHandle, asked: bool) -> Result<(), String> {
        let wanted = asked || { let known = self.lock(); known.saved.automatic && is_due(known.saved.checked, now()) };
        if !wanted || !can_update(app) {
            return Ok(());
        }
        let answer = match updater(app) {
            Ok(updater) => updater.check().await,
            Err(error) => Err(error),
        };
        let mut known = self.lock();
        // Without a connection nobody was asked.
        if !matches!(&answer, Err(Error::Reqwest(error)) if error.is_connect()) {
            known.saved.checked = now();
        }
        let result = match answer {
            Ok(update) => {
                known.saved.found = update.as_ref().map(|update| update.raw_json.clone());
                known.found = update.map(|update| Found { update, installer: None });
                Ok(())
            }
            Err(error) if asked => Err(match error {
                Error::Reqwest(error) if !error.is_decode() => "GitHub could not be reached. Check your internet connection and try again.".into(),
                _ => "GitHub has no information about new versions at the moment. Try again later.".to_string(),
            }),
            Err(_) => Ok(()),
        };
        // It only decides when to ask again.
        let _ = crate::save_settings(FILE, &known.saved);
        result
    }

    /// Downloads the installer of the version that was found and checks its signature. `on_step` gets the bytes so far and,
    /// when GitHub says so, the size of the file.
    pub async fn download(&self, mut on_step: impl FnMut(u64, Option<u64>)) -> Result<(), String> {
        let found = self.lock().found.clone().ok_or("There is no new version to install. Check again.")?;
        if let Some(installer) = &found.installer {
            let size = installer.len() as u64;
            on_step(size, Some(size));
            return Ok(());
        }
        let mut done = 0;
        let installer = found.update.download(|bytes, total| { done += bytes as u64; on_step(done, total) }, || {}).await.map_err(|error| match error {
            Error::Reqwest(_) | Error::Network(_) => "The download was interrupted. Check your internet connection and try again.",
            _ => "The downloaded file does not have a valid signature from MetaForge, so it was not installed. Try again later.",
        })?;
        // A check in the meantime may have found another version.
        if let Some(known) = self.lock().found.as_mut().filter(|known| known.update.signature == found.update.signature) {
            known.installer = Some(Arc::new(installer));
        }
        Ok(())
    }

    /// Starts the downloaded installer. The app ends here: the installer replaces it and opens the new version.
    pub fn install(&self) -> Result<(), String> {
        let found = self.lock().found.clone();
        let Some(Found { update, installer: Some(installer) }) = found else { return Err("A newer version was found in the meantime. Start the update again.".into()) };
        update.install(installer.as_slice()).map_err(|error| format!("Windows could not start the installer: {error}"))
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs())
}
/// Whether a day has passed since the last check. A time in the future comes from a clock that was wrong.
pub fn is_due(checked: u64, now: u64) -> bool {
    checked > now || now - checked >= DAY
}

fn setting<'a>(app: &'a AppHandle, name: &str) -> Option<&'a Value> {
    app.config().plugins.0.get("updater")?.get(name)
}
fn can_update(app: &AppHandle) -> bool {
    let has_key = setting(app, "pubkey").and_then(Value::as_str).is_some_and(|key| !key.is_empty());
    has_key && std::env::current_exe().is_ok_and(|exe| exe.with_file_name("uninstall.exe").exists())
}
fn updater(app: &AppHandle) -> Result<Updater, Error> {
    // Only the test builds of tests/desktop-update.cjs allow http, for a server on the same PC.
    let is_test = setting(app, "dangerousInsecureTransportProtocol").and_then(Value::as_bool) == Some(true);
    app.updater_builder()
        .timeout(Duration::from_secs(20))
        // The download has no time limit, but it must not wait forever for a server that stopped sending.
        .configure_client(move |client| client.user_agent("MetaForge").https_only(!is_test).connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(30)))
        .build()
}

/// The updater leaves every installer in a folder of its own among the temporary files.
fn delete_old_installers() {
    for entry in std::fs::read_dir(std::env::temp_dir()).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("MetaForge-") && name.contains("-updater-") {
            // One that is still running stays until the next start.
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}
