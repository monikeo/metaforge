use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=app.manifest");
    leave_out_default_manifest();
    set_version();
    // Every command needs a permission in capabilities/main.json before a page can call it.
    const COMMANDS: &[&str] = &[
        "picked", "choose_folder", "clean", "cancel", "show_in_folder", "remember_options", "set_busy", "has_key", "save_key", "analyze",
        "update_status", "check_for_updates", "set_automatic_updates", "install_update",
    ];
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS))
        .windows_attributes(tauri_build::WindowsAttributes::new().app_manifest(include_str!("app.manifest")));
    if let Err(error) = tauri_build::try_build(attributes) {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
}

/// The app gets its version from package.json, through tauri.conf.json. This gives metaforge-cli the same one.
fn set_version() {
    println!("cargo:rerun-if-changed=../package.json");
    let package: serde_json::Value = std::fs::read("../package.json").ok().and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
    println!("cargo:rustc-env=METAFORGE_VERSION={}", package["version"].as_str().expect("package.json has a version"));
}

/// GCC links a manifest of its own into every program. Windows would then find two and use either of them. GCC looks for the
/// file in the folder given with -B first, so it gets an object file without any contents there.
fn leave_out_default_manifest() {
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("gnu") {
        return;
    }
    let folder = PathBuf::from(std::env::var_os("OUT_DIR").unwrap_or_default()).join("no-manifest");
    // The header of a 64-bit object file with no sections and no symbols.
    let mut empty = [0; 20];
    empty[..2].copy_from_slice(&0x8664_u16.to_le_bytes());
    if let Err(error) = std::fs::create_dir_all(&folder).and_then(|()| std::fs::write(folder.join("default-manifest.o"), empty)) {
        panic!("{}: {error}", folder.display());
    }
    println!("cargo:rustc-link-arg=-B{}", folder.display());
}
