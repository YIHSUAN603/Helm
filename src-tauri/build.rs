use std::path::Path;

/// 必須與 tauri.conf.json 的 `bundle.externalBin` 一致。
const SIDECAR_STEM: &str = "binaries/helm-ctl";

fn main() {
    skip_missing_sidecar();
    tauri_build::build()
}

/// helm-ctl sidecar 還沒建好時，讓這次編譯略過 externalBin。
///
/// 為什麼需要：tauri-build 會把 `binaries/helm-ctl-<triple>` 複製到 target 目錄，
/// 檔案不存在就直接讓 build script 失敗——連 `cargo test`、`cargo clippy` 也一樣。
/// 這支檔案由 `scripts/build-ctl.mjs` 產生（`tauri dev`／`tauri build` 會先跑它），
/// 全新 checkout 直接在 src-tauri 跑 cargo 時還不存在，Rust 測試不該因此跑不起來。
///
/// 為什麼不放一個空的 placeholder：tauri-build 會把它複製成 target/<profile>/helm-ctl(.exe)，
/// 蓋掉 workspace 裡 helm-ctl crate 自己建出來的真執行檔，而 pty.rs 只看那個檔案存不存在
/// 就決定要不要把目錄加進 PATH，結果是終端機裡找得到一支壞掉的 helm-ctl。
/// 改用 tauri-build 支援的 `TAURI_CONFIG`（JSON merge patch）把 externalBin 拿掉，
/// 只影響這一次 build script，不影響 `tauri build` 打包：打包時 bundler 自己會檢查
/// sidecar，缺檔照樣報錯，不會默默出一個沒有 helm-ctl 的安裝檔。
fn skip_missing_sidecar() {
    let target = std::env::var("TARGET").expect("cargo 一定會提供 TARGET");
    let ext = if target.contains("windows") {
        ".exe"
    } else {
        ""
    };
    let sidecar = format!("{SIDECAR_STEM}-{target}{ext}");

    // 監看整個目錄而不是單一檔案：cargo 對「不存在的檔案」會每次都重跑 build script，
    // 監看目錄則只在 build-ctl.mjs 放入檔案（目錄內容改變）時重跑，接著正常複製。
    let _ = std::fs::create_dir_all("binaries");
    println!("cargo:rerun-if-changed=binaries");

    if Path::new(&sidecar).exists() {
        return;
    }
    println!(
        "cargo:warning={sidecar} 不存在，這次編譯略過 helm-ctl sidecar（執行 `npm run build:ctl` 產生）"
    );
    match std::env::var("TAURI_CONFIG") {
        // 已經有 TAURI_CONFIG（例如 tauri CLI 的 --config）時無法安全地合併兩份 patch，
        // 維持原樣讓 tauri-build 報出缺檔；走 tauri CLI 時 beforeDev/BuildCommand
        // 已經先建好 sidecar，正常不會走到這裡。
        Ok(existing) if !existing.trim().is_empty() => {}
        // edition 2021 的 set_var 是 safe fn；build script 此時還是單執行緒。
        _ => std::env::set_var("TAURI_CONFIG", r#"{"bundle":{"externalBin":null}}"#),
    }
}
