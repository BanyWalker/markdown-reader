fn main() {
    // Rebuild the embedded Windows resources when the app icon changes.
    println!("cargo:rerun-if-changed=icons/icon.ico");
    tauri_build::build()
}
