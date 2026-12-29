//! The optional Gemini analysis. Only this and the search for updates use the network. The interface hands over a small copy of
//! the picture without metadata, and never sees the saved key.

use std::time::Duration;

use serde_json::{Value, json};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};
use windows::Win32::Foundation::ERROR_NOT_FOUND;
use windows::Win32::Security::Credentials::{CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree, CredReadW, CredWriteW};
use windows::core::{PCWSTR, PWSTR, w};

/// The entry in Windows Credential Manager, which encrypts it for the current Windows account.
const KEY_NAME: PCWSTR = w!("MetaForge/Gemini API key");

pub fn read_key() -> Option<String> {
    let mut found: *mut CREDENTIALW = std::ptr::null_mut();
    // SAFETY: on success `found` points to a credential that stays valid until CredFree, and the key is copied before that.
    unsafe {
        CredReadW(KEY_NAME, CRED_TYPE_GENERIC, None, &mut found).ok()?;
        let credential = &*found;
        let key = if credential.CredentialBlob.is_null() { Vec::new() } else { std::slice::from_raw_parts(credential.CredentialBlob, credential.CredentialBlobSize as usize).to_vec() };
        CredFree(found.cast());
        String::from_utf8(key).ok().filter(|key| !key.is_empty())
    }
}
/// Saves the key. An empty one deletes what was saved.
pub fn save_key(key: &str) -> Result<(), String> {
    let key = key.trim();
    if key.is_empty() {
        // SAFETY: the name is a constant string that ends with a zero.
        return match unsafe { CredDeleteW(KEY_NAME, CRED_TYPE_GENERIC, None) } {
            Err(error) if error.code() != ERROR_NOT_FOUND.to_hresult() => Err(format!("Windows could not delete the key: {}", error.message())),
            _ => Ok(()),
        };
    }
    if key.len() > 512 || !key.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("This does not look like an API key.".into());
    }
    let (mut blob, mut user) = (key.as_bytes().to_vec(), "MetaForge\0".encode_utf16().collect::<Vec<_>>());
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: PWSTR(KEY_NAME.0.cast_mut()),
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        UserName: PWSTR(user.as_mut_ptr()),
        ..Default::default()
    };
    // SAFETY: every pointer refers to data that outlives the call. Windows only reads the strings.
    unsafe { CredWriteW(&credential, 0) }.map_err(|error| format!("Windows could not save the key: {}", error.message()))
}

/// Sends one picture to Gemini. Returns the HTTP status and the answer, which the interface explains or reads.
pub fn analyze(model: &str, prompt: &str, mime_type: &str, image: &str) -> Result<Value, String> {
    const MAX_IMAGE: usize = 16 * 1024 * 1024;
    let is_name = !model.is_empty() && model.len() <= 80 && model.bytes().all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte));
    if !is_name || !matches!(mime_type, "image/jpeg" | "image/png") || image.len() > MAX_IMAGE {
        return Err("The picture cannot be analysed.".into());
    }
    let key = read_key().ok_or("Google Gemini API Key is required. Please add your key in AI Settings.")?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(45)))
        .http_status_as_error(false)
        .https_only(true)
        .max_redirects(0)
        .user_agent("MetaForge")
        .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
        .build()
        .into();
    let body = json!({
        "contents": [{ "parts": [{ "text": prompt }, { "inlineData": { "mimeType": mime_type, "data": image } }] }],
        "generationConfig": { "responseMimeType": "application/json" }
    });
    let mut answer = agent
        .post(format!("https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"))
        .header("x-goog-api-key", key)
        .send_json(&body)
        .map_err(|error| if matches!(error, ureq::Error::Timeout(_)) { "timed out".into() } else { format!("network connection: {error}") })?;
    let status = answer.status().as_u16();
    let text = answer.body_mut().with_config().limit(4 * 1024 * 1024).read_to_string().map_err(|error| format!("network connection: {error}"))?;
    Ok(json!({ "status": status, "answer": serde_json::from_str(&text).unwrap_or(Value::Null) }))
}
