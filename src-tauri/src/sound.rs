// 讀取使用者自選的通知音效檔並回傳原始位元組。
// 為什麼走 command 而不是 asset protocol：放寬 asset scope 等於讓 webview 能讀任意路徑，
// 這裡只開放「單一副檔名白名單、大小上限」的讀取，攻擊面小很多。
use tauri::ipc::Response;

/// 音效檔大小上限（2 MB）。
pub const MAX_SOUND_BYTES: u64 = 2 * 1024 * 1024;

/// 允許的副檔名（小寫）。
const ALLOWED_EXTS: [&str; 3] = ["wav", "mp3", "ogg"];

/// 純函式：副檔名是否在白名單內（不分大小寫）。
pub fn check_sound_ext(path: &std::path::Path) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();
    if ALLOWED_EXTS.contains(&ext.as_str()) {
        Ok(())
    } else {
        Err(format!("unsupported sound extension: {ext}"))
    }
}

/// 純函式：檔案大小是否在上限內。
pub fn check_sound_size(len: u64) -> Result<(), String> {
    if len > MAX_SOUND_BYTES {
        Err(format!(
            "sound file too large: {len} bytes (max {MAX_SOUND_BYTES})"
        ))
    } else {
        Ok(())
    }
}

/// 讀出音效檔位元組（以原始二進位回傳，不經 JSON 陣列）。
#[tauri::command]
pub fn read_sound_file(path: String) -> Result<Response, String> {
    let p = std::path::Path::new(&path);
    check_sound_ext(p)?;
    let meta = std::fs::metadata(p).map_err(|e| format!("read failed: {e}"))?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    check_sound_size(meta.len())?;
    let bytes = std::fs::read(p).map_err(|e| format!("read failed: {e}"))?;
    // 讀取期間檔案可能長大：讀完再驗一次。
    check_sound_size(bytes.len() as u64)?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn ext_whitelist() {
        assert!(check_sound_ext(Path::new("a.wav")).is_ok());
        assert!(check_sound_ext(Path::new("a.MP3")).is_ok());
        assert!(check_sound_ext(Path::new("dir/a.ogg")).is_ok());
        assert!(check_sound_ext(Path::new("a.exe")).is_err());
        assert!(check_sound_ext(Path::new("a")).is_err());
        assert!(check_sound_ext(Path::new("a.wav.txt")).is_err());
    }

    #[test]
    fn size_limit() {
        assert!(check_sound_size(0).is_ok());
        assert!(check_sound_size(MAX_SOUND_BYTES).is_ok());
        assert!(check_sound_size(MAX_SOUND_BYTES + 1).is_err());
    }

    #[test]
    fn rejects_missing_and_bad_files() {
        assert!(read_sound_file("no_such_dir_xyz/missing.wav".into()).is_err());
        assert!(read_sound_file("Cargo.toml".into()).is_err());
    }
}
