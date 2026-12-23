// 另存文字檔：由這裡開原生儲存對話框，只寫使用者在對話框選的路徑。
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

const MAX_BYTES: usize = 32 * 1024 * 1024;

/// 預設檔名只取安全的字元，不讓呼叫端把它當路徑用。
fn safe_default_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || r#"\/:*?"<>|"#.contains(c) {
                '-'
            } else {
                c
            }
        })
        .take(128)
        .collect();
    let cleaned = cleaned.trim_matches(['.', ' ']);
    if cleaned.is_empty() {
        "export.txt".into()
    } else {
        cleaned.into()
    }
}

/// async：blocking_save_file 不可在 main thread 呼叫。
#[tauri::command]
pub async fn save_text_file(
    app: AppHandle,
    default_name: String,
    text: String,
) -> Result<Option<String>, String> {
    if text.len() > MAX_BYTES {
        return Err("file too large".into());
    }
    let Some(picked) = app
        .dialog()
        .file()
        .set_file_name(safe_default_name(&default_name))
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("write failed: {e}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::safe_default_name;

    #[test]
    fn default_name_cannot_be_a_path() {
        assert_eq!(safe_default_name("../a/b\\c:d.md"), "-a-b-c-d.md");
        assert_eq!(safe_default_name(" .. "), "export.txt");
    }
}
