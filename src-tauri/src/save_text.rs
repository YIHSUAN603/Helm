// 「另存文字檔」：原生儲存對話框在這裡開啟並寫入，只寫使用者選的路徑，
// webview 不能自行指定寫到哪裡（因此不需要任何 dialog／fs capability）。
use std::path::Path;
use tauri_plugin_dialog::DialogExt;

/// 內容大小上限（32 MB）。
const MAX_TEXT_BYTES: usize = 32 * 1024 * 1024;

/// 純函式：把前端給的預設檔名收斂成單純的檔名（不含路徑與控制字元）。
pub fn default_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control() && !"/\\<>:\"|?*".contains(*c))
        .take(128)
        .collect();
    let cleaned = cleaned.trim_matches(|c| c == '.' || c == ' ');
    if cleaned.is_empty() {
        "export.txt".into()
    } else {
        cleaned.into()
    }
}

/// 回傳寫入的路徑；使用者取消時回 None。
#[tauri::command]
pub async fn save_text_file(
    window: tauri::Window,
    default_name: String,
    contents: String,
) -> Result<Option<String>, String> {
    if contents.len() > MAX_TEXT_BYTES {
        return Err("content is too large".into());
    }
    let name = default_file_name(&default_name);
    let mut dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(&name);
    if let Some(ext) = Path::new(&name).extension().and_then(|e| e.to_str()) {
        dialog = dialog.add_filter(ext.to_uppercase(), &[ext]);
    }
    let Some(path) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, contents).map_err(|e| format!("write failed: {e}"))?;
    Ok(Some(path.display().to_string()))
}

#[cfg(test)]
mod tests {
    use super::default_file_name;

    #[test]
    fn strips_paths_and_reserved_characters() {
        assert_eq!(default_file_name("acp-traffic.log"), "acp-traffic.log");
        assert_eq!(default_file_name("../..\\etc/passwd"), "etcpasswd");
        assert_eq!(default_file_name("C:\\a\nb?.txt"), "Cab.txt");
        assert_eq!(default_file_name(" .. "), "export.txt");
        assert_eq!(default_file_name(&"x".repeat(300)).len(), 128);
    }
}
