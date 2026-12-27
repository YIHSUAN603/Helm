// Telegram Bot API 連線（docs/mobile-chat-design.md §2）。前端介面在 src/ipc/telegram.ts。
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

/// 失敗一律回固定代碼（見前端的 TelegramErrorCode），不回原始錯誤：Bot API 的
/// token 在網址裡，reqwest 的錯誤字串可能帶著它。
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Default)]
pub struct TelegramState {
    _todo: (),
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramUser {
    id: i64,
    name: String,
    username: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramBot {
    name: String,
    username: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramStatus {
    phase: &'static str,
    error: Option<&'static str>,
    bot: Option<TelegramBot>,
    paired: Option<TelegramUser>,
    candidate: Option<TelegramUser>,
    operator_confirmed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelegramPairing {
    link: String,
    expires_at: u64,
}

#[derive(Deserialize)]
#[allow(dead_code)]
pub struct TelegramButton {
    label: String,
    data: String,
}

pub fn start_saved(_app: &AppHandle) {}

#[tauri::command]
pub async fn telegram_connect(
    _app: AppHandle,
    _state: State<'_, TelegramState>,
    token: String,
) -> Result<TelegramStatus> {
    let _ = token;
    Err("internal")
}

#[tauri::command]
pub async fn telegram_begin_pairing(
    _app: AppHandle,
    _state: State<'_, TelegramState>,
) -> Result<TelegramPairing> {
    Err("internal")
}

#[tauri::command]
pub async fn telegram_confirm_pairing(
    _app: AppHandle,
    _state: State<'_, TelegramState>,
    user_id: i64,
) -> Result<TelegramStatus> {
    let _ = user_id;
    Err("internal")
}

#[tauri::command]
pub async fn telegram_reject_pairing(
    _app: AppHandle,
    _state: State<'_, TelegramState>,
) -> Result<TelegramStatus> {
    Err("internal")
}

#[tauri::command]
pub async fn telegram_confirm_operator(
    _app: AppHandle,
    _state: State<'_, TelegramState>,
    user_id: i64,
) -> Result<TelegramStatus> {
    let _ = user_id;
    Err("internal")
}

#[tauri::command]
pub async fn telegram_status(_state: State<'_, TelegramState>) -> Result<TelegramStatus> {
    Ok(TelegramStatus {
        phase: "off",
        error: None,
        bot: None,
        paired: None,
        candidate: None,
        operator_confirmed: false,
    })
}

#[tauri::command]
pub async fn telegram_disconnect(
    _app: AppHandle,
    _state: State<'_, TelegramState>,
) -> Result<TelegramStatus> {
    Err("internal")
}

#[tauri::command]
pub async fn telegram_send(
    _state: State<'_, TelegramState>,
    text: String,
    buttons: Vec<TelegramButton>,
) -> Result<i64> {
    let _ = (text, buttons);
    Err("internal")
}

#[tauri::command]
pub async fn telegram_edit(
    _state: State<'_, TelegramState>,
    message_id: i64,
    text: String,
    buttons: Vec<TelegramButton>,
) -> Result<()> {
    let _ = (message_id, text, buttons);
    Err("internal")
}

#[tauri::command]
pub async fn telegram_answer(
    _state: State<'_, TelegramState>,
    callback_id: String,
    text: String,
) -> Result<()> {
    let _ = (callback_id, text);
    Err("internal")
}
