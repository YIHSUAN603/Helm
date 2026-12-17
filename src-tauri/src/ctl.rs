// helm-ctl 腳本控制的 Rust 端（規格見 docs/scripting-design.md §2、§11）。
//
// helm-ctl 是在 Helm 終端機裡執行的命令列程式，以 POST /ctl 對 hook server 的
// 同一個 listener 發請求（路徑分流見 hookserver.rs）。session 狀態全在前端的
// Zustand，Rust 端不知道，所以這裡只做三件事：
//   1. 身分：每個 PTY 一組 HELM_CTL_TOKEN，從 token 反查呼叫者 session id——
//      呼叫者是誰由 token 決定，絕不接受請求自行宣稱。
//   2. 驗證：header token、body 大小、`{v:1, cmd, args}` 的外殼；指令本身的
//      參數驗證在前端（src/ctl/protocol.ts），兩邊各管一層。
//   3. 橋接：emit `ctl://request` 給前端，等它以 `ctl_reply` 回覆，再把回覆原樣
//      當 HTTP body 回傳。前端沒回覆（熱重載、尚未 bootstrap）就回 unavailable。
//
// 刻意不共用 HELM_EVENT_TOKEN：hook token 全域只有一組，分辨不出是哪個 session
// 在呼叫；分開之後其中一組外洩也不會牽連另一組。
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::hookserver::{generate_token, may_block_on_drop, token_matches, DrainPool};

/// helm-ctl 帶回 token 用的 header。用 header 而非 query 的理由同 hookserver.rs：
/// 網頁要帶自訂 header 必須先過 CORS 預檢，而 listener 只收 POST，預檢必然失敗。
pub const TOKEN_HEADER: &str = "X-Helm-Ctl-Token";

/// 交給本模組處理的路徑（與 /hook 共用 listener）。
pub const CTL_PATH: &str = "/ctl";

/// 前端在 Rust 端 emit 的事件名稱（契約 §11.3）。
pub const REQUEST_EVENT: &str = "ctl://request";

/// body 上限：`send` 的文字長度也由此決定（契約 §11.2）。
const MAX_BODY_BYTES: usize = 64 * 1024;

/// 同時等待前端回覆的請求上限。每個請求佔一條執行緒，失控的腳本（例如忘了
/// sleep 的迴圈）不該能把執行緒耗光。
const MAX_PENDING: usize = 16;

/// 前端一般指令的回覆期限；`wait` 在 pollMs 之上再加這段（契約 §11.2）。
const REPLY_GRACE: Duration = Duration::from_millis(5000);

/// `wait` 單次長輪詢的上限；CLI 會帶著同一個 `after` 自動續等。
const MAX_POLL_MS: f64 = 60_000.0;

/// helm-ctl 執行檔名稱：pty.rs 只在 Helm 執行檔旁邊真的有這支程式時才前置 PATH。
pub const CTL_EXE_NAME: &str = if cfg!(windows) {
    "helm-ctl.exe"
} else {
    "helm-ctl"
};

/// 把 `ctl://request` 交給前端的方式。正式版包裝 `AppHandle::emit`；抽成 closure
/// 是為了讓測試能在不起 Tauri 的情況下模擬前端回覆（或不回覆）。
pub type EmitFn = Arc<dyn Fn(&CtlRequestEvent) -> Result<(), String> + Send + Sync>;

/// `ctl://request` 的 payload（契約 §11.3）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CtlRequestEvent {
    pub req_id: String,
    pub caller: String,
    pub cmd: String,
    pub args: Value,
}

/// 容忍 poisoning 的上鎖：持鎖執行緒 panic 不該讓之後所有 helm-ctl 請求都失敗，
/// 兩張表都沒有需要跨語句維護的不變量（理由同 pty.rs 的 lock_sessions）。
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

struct Inner {
    /// session id → 目前有效的 token。一個 session 只會有一組：同一個 id 重新
    /// spawn 時新 token 取代舊的，舊 PTY 的 token 隨之失效。
    tokens: Mutex<HashMap<String, String>>,
    /// reqId → 等待前端回覆的 channel。表的大小就是同時處理中的請求數。
    pending: Mutex<HashMap<String, Sender<Value>>>,
    /// 回覆期限的基本寬限；正式版固定 REPLY_GRACE，測試縮短以免每個逾時案例都等 5 秒。
    grace: Duration,
}

/// Managed state。內部是 Arc，clone 很便宜：hook server 的 listener 執行緒和
/// 每個請求的處理執行緒都各拿一份，和 Tauri 管理的那份指向同一張表。
#[derive(Clone)]
pub struct CtlState {
    inner: Arc<Inner>,
}

impl Default for CtlState {
    fn default() -> Self {
        Self::with_grace(REPLY_GRACE)
    }
}

impl CtlState {
    fn with_grace(grace: Duration) -> Self {
        Self {
            inner: Arc::new(Inner {
                tokens: Mutex::new(HashMap::new()),
                pending: Mutex::new(HashMap::new()),
                grace,
            }),
        }
    }

    /// 為 session 產生並登記一組新 token（取代該 id 原有的那組）。
    pub fn register(&self, session_id: &str) -> Result<String, String> {
        let token = generate_token()?;
        lock(&self.inner.tokens).insert(session_id.to_string(), token.clone());
        Ok(token)
    }

    /// 只有目前登記的 token 和傳入的相同時才移除。同一個 session id 重新 spawn
    /// 之後，舊 PTY 的讀取執行緒才結束；若無條件移除，就會把新 PTY 的 token 刪掉，
    /// 新終端機裡的 helm-ctl 從此全部回 unauthorized。
    pub fn unregister_if(&self, session_id: &str, token: &str) {
        let mut tokens = lock(&self.inner.tokens);
        if tokens.get(session_id).map(String::as_str) == Some(token) {
            tokens.remove(session_id);
        }
    }

    /// 由 token 反查呼叫者 session id。session 數量很少，逐一做固定時間比較即可。
    fn caller_for(&self, token: &str) -> Option<String> {
        lock(&self.inner.tokens)
            .iter()
            .find(|(_, expected)| token_matches(token, expected))
            .map(|(session_id, _)| session_id.clone())
    }

    /// 佔用一個等待名額並產生 reqId。名額在 listener 執行緒上先佔好再開執行緒，
    /// 所以 busy 同時也限制了處理執行緒的數量。
    fn reserve(&self) -> Result<PendingSlot, CtlError> {
        let (tx, rx) = mpsc::channel();
        let mut pending = lock(&self.inner.pending);
        if pending.len() >= MAX_PENDING {
            return Err(CtlError::Busy);
        }
        let req_id = loop {
            let id = generate_req_id().map_err(|_| CtlError::Unavailable)?;
            if !pending.contains_key(&id) {
                break id;
            }
        };
        pending.insert(req_id.clone(), tx);
        Ok(PendingSlot {
            state: self.clone(),
            req_id,
            rx,
        })
    }

    /// 前端的回覆送到等待中的請求；reqId 不存在（已逾時、已回覆過）時靜默忽略——
    /// 遲到的回覆不是錯誤，HTTP 那頭早已回了 unavailable。
    pub(crate) fn reply(&self, req_id: &str, response: Value) {
        let sender = lock(&self.inner.pending).remove(req_id);
        if let Some(sender) = sender {
            let _ = sender.send(response);
        }
    }

    #[cfg(test)]
    fn pending_count(&self) -> usize {
        lock(&self.inner.pending).len()
    }
}

/// 一個請求佔用的等待名額。drop 時一定歸還——不論是成功、逾時、body 驗證失敗
/// 還是處理執行緒 panic，名額都不會漏掉，否則 16 個名額漏光後 helm-ctl 永遠 busy。
struct PendingSlot {
    state: CtlState,
    req_id: String,
    rx: Receiver<Value>,
}

impl Drop for PendingSlot {
    fn drop(&mut self) {
        lock(&self.state.inner.pending).remove(&self.req_id);
    }
}

/// reqId 只用來把回覆對回請求，不是密鑰；16 bytes 亂數足以避免碰撞。
fn generate_req_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("random req id failed: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Rust 端自己產生的錯誤（契約 §11.2）；其他錯誤碼都由前端產生。
#[derive(Debug, PartialEq)]
enum CtlError {
    Unauthorized,
    BadRequest(String),
    Busy,
    Unavailable,
}

impl CtlError {
    fn code(&self) -> &'static str {
        match self {
            CtlError::Unauthorized => "unauthorized",
            CtlError::BadRequest(_) => "bad_request",
            CtlError::Busy => "busy",
            CtlError::Unavailable => "unavailable",
        }
    }

    fn status(&self) -> u16 {
        match self {
            CtlError::Unauthorized => 401,
            CtlError::BadRequest(_) => 400,
            CtlError::Busy | CtlError::Unavailable => 503,
        }
    }

    fn message(&self) -> String {
        match self {
            CtlError::Unauthorized => "missing or invalid helm-ctl token".to_string(),
            CtlError::BadRequest(detail) => detail.clone(),
            CtlError::Busy => {
                format!("too many pending helm-ctl requests (limit {MAX_PENDING}), try again later")
            }
            CtlError::Unavailable => "Helm did not reply in time".to_string(),
        }
    }

    /// 回應 body：`{ ok: false, error: { code, message } }`。
    fn body(&self) -> String {
        error_body(self.code(), &self.message())
    }
}

/// 失敗回應的 JSON（契約 §11.2）。CLI 只看 `error.code`。
fn error_body(code: &str, message: &str) -> String {
    json!({ "ok": false, "error": { "code": code, "message": message } }).to_string()
}

/// 通過外殼驗證的請求。
#[derive(Debug, PartialEq)]
struct CtlCommand {
    cmd: String,
    args: Value,
}

/// 驗證 body 的外殼：`{ v: 1, cmd: 非空字串, args?: object }`。`args` 缺省或 null
/// 視為 `{}`（`workspaces` 之類沒有參數的指令不必硬塞空物件）。指令名稱與參數
/// 內容不在這裡檢查：那是前端 protocol.ts 的事，Rust 只保證轉過去的形狀固定。
fn parse_ctl_body(body: &[u8]) -> Result<CtlCommand, String> {
    let text = std::str::from_utf8(body).map_err(|_| "body is not valid UTF-8".to_string())?;
    // 與 hookserver 相同，容忍 Windows PowerShell 5.1 在 pipe 時補上的 BOM。
    let value: Value = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("body is not valid JSON: {e}"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| "body must be a JSON object".to_string())?;
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("unsupported protocol version (v must be 1)".to_string());
    }
    let cmd = match obj.get("cmd").and_then(Value::as_str) {
        Some(cmd) if !cmd.is_empty() => cmd.to_string(),
        _ => return Err("missing cmd".to_string()),
    };
    let args = match obj.get("args") {
        None | Some(Value::Null) => json!({}),
        Some(args @ Value::Object(_)) => args.clone(),
        Some(_) => return Err("args must be a JSON object".to_string()),
    };
    Ok(CtlCommand { cmd, args })
}

/// 等前端回覆的期限：`wait` 是長輪詢，前端最多抓著 `pollMs`（夾在 0..=60000）
/// 才回 `matched: false`，所以期限要在那之上再加寬限；其他指令只給寬限。
/// pollMs 缺省、非數字或為負都當 0——參數錯誤由前端回 bad_request，這裡只
/// 保證期限有上下界，不讓一個請求無限期佔住名額。
fn reply_deadline(cmd: &str, args: &Value, grace: Duration) -> Duration {
    if cmd != "wait" {
        return grace;
    }
    let poll_ms = args
        .get("pollMs")
        .and_then(Value::as_f64)
        .filter(|ms| ms.is_finite())
        .unwrap_or(0.0)
        .clamp(0.0, MAX_POLL_MS);
    Duration::from_millis(poll_ms as u64) + grace
}

/// 取出請求 header 裡的 ctl token。
fn header_token(request: &tiny_http::Request) -> Option<&str> {
    request
        .headers()
        .iter()
        .find(|h| h.field.equiv(TOKEN_HEADER))
        .map(|h| h.value.as_str())
}

/// 由 listener 執行緒呼叫：驗 token、佔名額，然後把請求交給另一條執行緒。
///
/// 先驗 token 再讀 body——偽造的請求連 64KB 的讀取額度都不給。驗證只看 header
/// （tiny_http 在自己的執行緒解析好了），在 listener 上做很便宜；但 401／busy 的
/// 回應不在 listener 上寫：這些請求的 body 都沒讀，drop 時可能卡住（見 hookserver.rs
/// 檔頭），所以交給數量固定的 DrainPool，不是每個請求開一條執行緒。
pub fn accept(request: tiny_http::Request, state: &CtlState, emit: &EmitFn, drain: &DrainPool) {
    let Some(caller) = header_token(&request).and_then(|t| state.caller_for(t)) else {
        drain.run(move || respond_error(request, &CtlError::Unauthorized));
        return;
    };
    let slot = match state.reserve() {
        Ok(slot) => slot,
        Err(e) => {
            drain.run(move || respond_error(request, &e));
            return;
        }
    };
    // 處理執行緒的數量由等待名額（MAX_PENDING）限制。
    let emit = Arc::clone(emit);
    let drain = drain.clone();
    std::thread::spawn(move || {
        let (request, result, body_consumed) = process(request, &caller, slot, &emit);
        // 名額已在 process 結束時歸還；body 沒讀完（過大、非 POST）的回應若留在這條
        // 執行緒，drop 時卡住就成了名額管不到的執行緒，所以同樣交給 DrainPool。
        let offload = may_block_on_drop(&request, body_consumed);
        let respond = move || match result {
            Ok(response) => respond_json(request, 200, response.to_string()),
            Err(e) => respond_error(request, &e),
        };
        if offload {
            drain.run(respond);
        } else {
            respond();
        }
    });
}

/// 處理執行緒：讀 body → 驗證 → emit → 等回覆。名額（slot）在函式結束時歸還，
/// 早於回應寫出與 tiny_http drop 時的 body 清空，免得慢速連線多佔名額。
/// 第三個回傳值表示 body 是否已讀到底（決定回應能否留在這條執行緒上寫）。
fn process(
    mut request: tiny_http::Request,
    caller: &str,
    slot: PendingSlot,
    emit: &EmitFn,
) -> (tiny_http::Request, Result<Value, CtlError>, bool) {
    let mut body_consumed = false;
    let result = (|| {
        if *request.method() != tiny_http::Method::Post {
            return Err(CtlError::BadRequest("only POST is accepted".to_string()));
        }
        // Content-Length 已超過上限就不必讀了。
        if request.body_length().is_some_and(|n| n > MAX_BODY_BYTES) {
            return Err(body_too_large());
        }
        let mut body = Vec::new();
        request
            .as_reader()
            .take(MAX_BODY_BYTES as u64 + 1)
            .read_to_end(&mut body)
            .map_err(|e| CtlError::BadRequest(format!("failed to read body: {e}")))?;
        // chunked 傳輸沒有 Content-Length，只能讀到上限 + 1 再判斷。
        if body.len() > MAX_BODY_BYTES {
            return Err(body_too_large());
        }
        body_consumed = true;
        let command = parse_ctl_body(&body).map_err(CtlError::BadRequest)?;
        let deadline = reply_deadline(&command.cmd, &command.args, slot.state.inner.grace);
        let event = CtlRequestEvent {
            req_id: slot.req_id.clone(),
            caller: caller.to_string(),
            cmd: command.cmd,
            args: command.args,
        };
        // emit 失敗（webview 不在）與沒回覆是同一件事：前端無法處理。
        emit(&event).map_err(|_| CtlError::Unavailable)?;
        match slot.rx.recv_timeout(deadline) {
            Ok(response) => Ok(response),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {
                Err(CtlError::Unavailable)
            }
        }
    })();
    drop(slot);
    (request, result, body_consumed)
}

fn body_too_large() -> CtlError {
    CtlError::BadRequest(format!(
        "body exceeds the {} KB limit",
        MAX_BODY_BYTES / 1024
    ))
}

fn respond_error(request: tiny_http::Request, error: &CtlError) {
    respond_json(request, error.status(), error.body());
}

fn respond_json(request: tiny_http::Request, status: u16, body: String) {
    let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
        .expect("static header is valid");
    let response = tiny_http::Response::from_string(body)
        .with_status_code(status)
        .with_header(header);
    let _ = request.respond(response);
}

/// 前端處理完 `ctl://request` 後呼叫（JS 端參數為 `{ reqId, response }`：Tauri 2
/// 預設把 snake_case 參數名轉成 camelCase）。`response` 是契約 §11.2 的整個回應
/// 物件，原樣作為 HTTP body 回傳。reqId 不存在（已逾時）時靜默回 Ok。
#[tauri::command]
pub fn ctl_reply(
    state: State<'_, CtlState>,
    req_id: String,
    response: Value,
) -> Result<(), String> {
    state.reply(&req_id, response);
    Ok(())
}

/// helm-ctl 所在目錄：Helm 執行檔旁邊有 helm-ctl 時才回傳（打包時由
/// `bundle.externalBin` 放在同一個目錄；`tauri dev` 時兩者同在 target/debug）。
/// 找不到就不前置 PATH——塞一個空目錄進去沒有意義，只會讓 PATH 變長。
pub fn sidecar_dir() -> Option<PathBuf> {
    sidecar_dir_of(&std::env::current_exe().ok()?)
}

fn sidecar_dir_of(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    dir.join(CTL_EXE_NAME).is_file().then(|| dir.to_path_buf())
}

/// 把 `dir` 前置到既有的 PATH 值。既有值為空時只放 `dir`：空字串經 split_paths
/// 會變成一個空項目，Unix 上空的 PATH 項目代表「目前目錄」，不能平白造出來。
/// 其餘項目原樣保留。`dir` 無法放進 PATH 時（Unix 上含 `:`；Windows 上含 `"`——
/// 含 `;` 的目錄 join_paths 會自動加引號）回 None，讓呼叫端維持原本的 PATH。
pub fn prepend_path(existing: Option<&OsStr>, dir: &Path) -> Option<OsString> {
    let mut paths = vec![dir.to_path_buf()];
    if let Some(existing) = existing.filter(|v| !v.is_empty()) {
        paths.extend(std::env::split_paths(existing));
    }
    std::env::join_paths(paths).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpStream;

    // ---- token 對應表 ----

    #[test]
    fn register_maps_token_to_session() {
        let state = CtlState::default();
        let token = state.register("s1").unwrap();
        assert_eq!(token.len(), 64);
        assert_eq!(state.caller_for(&token).as_deref(), Some("s1"));
        assert_eq!(state.caller_for("nope"), None);
        assert_eq!(state.caller_for(""), None);
    }

    // 同一個 id 重新 spawn：新 token 取代舊的，舊 PTY 結束時不能刪掉新 token。
    #[test]
    fn unregister_if_only_removes_the_current_token() {
        let state = CtlState::default();
        let old = state.register("s1").unwrap();
        let new = state.register("s1").unwrap();
        assert_ne!(old, new);
        assert_eq!(
            state.caller_for(&old),
            None,
            "re-register revokes old token"
        );
        state.unregister_if("s1", &old);
        assert_eq!(state.caller_for(&new).as_deref(), Some("s1"));
        state.unregister_if("other", &new);
        assert_eq!(state.caller_for(&new).as_deref(), Some("s1"));
        state.unregister_if("s1", &new);
        assert_eq!(state.caller_for(&new), None);
    }

    // ---- 等待中請求表 ----

    #[test]
    fn pending_slots_are_capped_and_released_on_drop() {
        let state = CtlState::default();
        let slots: Vec<_> = (0..MAX_PENDING).map(|_| state.reserve().unwrap()).collect();
        assert_eq!(state.reserve().err(), Some(CtlError::Busy));
        drop(slots);
        assert_eq!(state.pending_count(), 0);
        assert!(state.reserve().is_ok());
    }

    #[test]
    fn reply_reaches_the_waiting_slot_and_ignores_unknown_ids() {
        let state = CtlState::default();
        let slot = state.reserve().unwrap();
        state.reply("unknown", json!({"ok": true}));
        state.reply(&slot.req_id, json!({"ok": true, "result": {}}));
        assert_eq!(slot.rx.try_recv().unwrap()["ok"], true);
        // 回覆過的 reqId 已移除，第二次回覆靜默忽略。
        state.reply(&slot.req_id, json!({"ok": false}));
        assert!(slot.rx.try_recv().is_err());
    }

    // ---- body 驗證 ----

    #[test]
    fn parses_valid_body_and_defaults_args() {
        let c = parse_ctl_body(br#"{"v":1,"cmd":"send","args":{"target":"3f2a"}}"#).unwrap();
        assert_eq!(c.cmd, "send");
        assert_eq!(c.args["target"], "3f2a");
        assert_eq!(
            parse_ctl_body(br#"{"v":1,"cmd":"list"}"#).unwrap().args,
            json!({})
        );
        assert_eq!(
            parse_ctl_body(br#"{"v":1,"cmd":"list","args":null}"#)
                .unwrap()
                .args,
            json!({})
        );
        assert_eq!(
            parse_ctl_body("\u{feff}{\"v\":1,\"cmd\":\"list\"}".as_bytes())
                .unwrap()
                .cmd,
            "list"
        );
    }

    #[test]
    fn rejects_malformed_bodies() {
        for body in [
            &b"not json"[..],
            b"[]",
            b"{}",
            br#"{"v":2,"cmd":"list"}"#,
            br#"{"v":"1","cmd":"list"}"#,
            br#"{"v":1.5,"cmd":"list"}"#,
            br#"{"v":1}"#,
            br#"{"v":1,"cmd":""}"#,
            br#"{"v":1,"cmd":3}"#,
            br#"{"v":1,"cmd":"list","args":[]}"#,
            br#"{"v":1,"cmd":"list","args":"x"}"#,
            b"\xff\xfe",
        ] {
            assert!(
                parse_ctl_body(body).is_err(),
                "{:?}",
                String::from_utf8_lossy(body)
            );
        }
    }

    // ---- 回覆期限 ----

    #[test]
    fn wait_deadline_is_poll_ms_clamped_plus_grace() {
        let g = REPLY_GRACE;
        let ms = Duration::from_millis;
        assert_eq!(reply_deadline("list", &json!({"pollMs": 30000}), g), g);
        assert_eq!(
            reply_deadline("wait", &json!({"pollMs": 30000}), g),
            ms(35000)
        );
        assert_eq!(
            reply_deadline("wait", &json!({"pollMs": 999999}), g),
            ms(65000)
        );
        assert_eq!(reply_deadline("wait", &json!({"pollMs": -5}), g), g);
        assert_eq!(reply_deadline("wait", &json!({"pollMs": "10"}), g), g);
        assert_eq!(reply_deadline("wait", &json!({}), g), g);
        assert_eq!(reply_deadline("wait", &json!({"pollMs": 1.5}), g), ms(5001));
    }

    // ---- 錯誤回應格式 ----

    #[test]
    fn error_bodies_follow_the_contract() {
        for (err, code, status) in [
            (CtlError::Unauthorized, "unauthorized", 401),
            (CtlError::BadRequest("x".into()), "bad_request", 400),
            (CtlError::Busy, "busy", 503),
            (CtlError::Unavailable, "unavailable", 503),
        ] {
            let v: Value = serde_json::from_str(&err.body()).unwrap();
            assert_eq!(v["ok"], false);
            assert_eq!(v["error"]["code"], code);
            // 給人看的訊息一律英文：Windows PowerShell 擷取 stderr 時以 cp950 解碼，中文會變亂碼。
            assert!(v["error"]["message"]
                .as_str()
                .is_some_and(|m| !m.is_empty() && m.is_ascii()));
            assert_eq!(err.status(), status);
        }
    }

    #[test]
    fn request_event_serializes_camel_case() {
        let ev = CtlRequestEvent {
            req_id: "r".into(),
            caller: "c".into(),
            cmd: "list".into(),
            args: json!({}),
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(
            v,
            json!({"reqId": "r", "caller": "c", "cmd": "list", "args": {}})
        );
    }

    // ---- PATH 前置 ----

    #[test]
    fn prepend_path_puts_dir_first_and_keeps_the_rest() {
        let dir = Path::new("/opt/helm");
        let existing = std::env::join_paths(["/usr/bin", "/bin"]).unwrap();
        let joined = prepend_path(Some(&existing), dir).unwrap();
        let parts: Vec<_> = std::env::split_paths(&joined).collect();
        assert_eq!(
            parts,
            [PathBuf::from("/opt/helm"), "/usr/bin".into(), "/bin".into()]
        );
        // 既有值缺少或為空：只有 dir，不製造空項目（Unix 上空項目 = 目前目錄）。
        assert_eq!(
            prepend_path(None, dir).unwrap(),
            OsString::from("/opt/helm")
        );
        assert_eq!(
            prepend_path(Some(OsStr::new("")), dir).unwrap(),
            OsString::from("/opt/helm")
        );
        // dir 無法放進 PATH 時放棄前置。
        let bad = if cfg!(windows) { "a\"b" } else { "a:b" };
        assert_eq!(prepend_path(Some(&existing), Path::new(bad)), None);
    }

    #[test]
    fn sidecar_dir_requires_the_binary_next_to_the_exe() {
        let dir =
            std::env::temp_dir().join(format!("helm-ctl-test-{}", generate_req_id().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("helm.exe");
        assert_eq!(sidecar_dir_of(&exe), None);
        std::fs::write(dir.join(CTL_EXE_NAME), b"").unwrap();
        assert_eq!(sidecar_dir_of(&exe), Some(dir.clone()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- 對真實 tiny_http server 的往返測試 ----

    /// 起一個只處理 /ctl 的 server；`frontend` 模擬前端收到 ctl://request 後的反應。
    fn start_server(
        state: &CtlState,
        frontend: impl Fn(&CtlState, &CtlRequestEvent) + Send + Sync + 'static,
    ) -> u16 {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let for_emit = state.clone();
        let emit: EmitFn = Arc::new(move |ev| {
            frontend(&for_emit, ev);
            Ok(())
        });
        let state = state.clone();
        let drain = DrainPool::new(2);
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                accept(request, &state, &emit, &drain);
            }
        });
        port
    }

    /// 發一個原始 HTTP 請求，回傳（狀態碼, body JSON）。
    fn send_raw(port: u16, raw: &[u8]) -> (u16, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .unwrap();
        stream.write_all(raw).unwrap();
        read_response(&mut stream)
    }

    fn read_response(stream: &mut TcpStream) -> (u16, Value) {
        // 讀到 header 結束，再依 Content-Length 讀 body（連線是 keep-alive，不能讀到 EOF）。
        let mut buf = Vec::new();
        let mut byte = [0u8; 1];
        while !buf.ends_with(b"\r\n\r\n") {
            let n = stream.read(&mut byte).unwrap();
            assert!(n > 0, "connection closed before headers");
            buf.push(byte[0]);
        }
        let head = String::from_utf8(buf).unwrap();
        let status: u16 = head.split(' ').nth(1).unwrap().parse().unwrap();
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("content-type: application/json"), "{head}");
        let len: usize = lower
            .lines()
            .find_map(|l| l.strip_prefix("content-length: "))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut body = vec![0u8; len];
        stream.read_exact(&mut body).unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    fn post(token: Option<&str>, body: &str) -> Vec<u8> {
        let header = token
            .map(|t| format!("{TOKEN_HEADER}: {t}\r\n"))
            .unwrap_or_default();
        format!(
            "POST /ctl HTTP/1.1\r\nHost: helm\r\n{header}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    /// 模擬正常的前端：回 `{ok:true, result:{caller, cmd, args}}`。
    fn echo_frontend(state: &CtlState, ev: &CtlRequestEvent) {
        let state = state.clone();
        let ev = ev.clone();
        std::thread::spawn(move || {
            state.reply(
                &ev.req_id,
                json!({"ok": true, "result": {"caller": ev.caller, "cmd": ev.cmd, "args": ev.args}}),
            );
        });
    }

    #[test]
    fn roundtrip_forwards_to_frontend_with_caller_from_token() {
        let state = CtlState::with_grace(Duration::from_secs(5));
        let token = state.register("session-a").unwrap();
        let port = start_server(&state, echo_frontend);
        let (status, v) = send_raw(
            port,
            &post(
                Some(&token),
                r#"{"v":1,"cmd":"get","args":{"target":"@self"}}"#,
            ),
        );
        assert_eq!(status, 200);
        assert_eq!(v["ok"], true);
        assert_eq!(v["result"]["caller"], "session-a");
        assert_eq!(v["result"]["cmd"], "get");
        assert_eq!(v["result"]["args"]["target"], "@self");
        // 前端回的 ok:false 也原樣以 200 回傳。
        let port = start_server(&state, |state, ev| {
            state.reply(
                &ev.req_id,
                json!({"ok": false, "error": {"code": "not_found", "message": "x"}}),
            );
        });
        let (status, v) = send_raw(port, &post(Some(&token), r#"{"v":1,"cmd":"get"}"#));
        assert_eq!(status, 200);
        assert_eq!(v["error"]["code"], "not_found");
        assert_eq!(state.pending_count(), 0);
    }

    // 缺 token、token 錯都回 401，而且不讀 body：宣稱 1MB 卻一個 byte 都不送，
    // 仍然立刻拿到 401（若伺服器先讀 body 就會卡到讀取逾時）。
    #[test]
    fn unauthorized_requests_get_401_without_reading_the_body() {
        let state = CtlState::with_grace(Duration::from_secs(5));
        let token = state.register("s").unwrap();
        let port = start_server(&state, |_, _| panic!("must not reach the frontend"));
        for header in ["".to_string(), format!("{TOKEN_HEADER}: nope\r\n")] {
            let raw = format!(
                "POST /ctl HTTP/1.1\r\nHost: helm\r\n{header}Content-Length: 1048576\r\n\r\n"
            );
            let (status, v) = send_raw(port, raw.as_bytes());
            assert_eq!(status, 401);
            assert_eq!(v["error"]["code"], "unauthorized");
        }
        // hook 的 token 或其他 session 已撤銷的 token 也一樣。
        state.unregister_if("s", &token);
        let (status, _) = send_raw(port, &post(Some(&token), r#"{"v":1,"cmd":"list"}"#));
        assert_eq!(status, 401);
    }

    #[test]
    fn malformed_bodies_get_400() {
        let state = CtlState::with_grace(Duration::from_secs(5));
        let token = state.register("s").unwrap();
        let port = start_server(&state, |_, _| panic!("must not reach the frontend"));
        for body in ["not json", r#"{"v":2,"cmd":"list"}"#, r#"{"v":1}"#] {
            let (status, v) = send_raw(port, &post(Some(&token), body));
            assert_eq!(status, 400, "{body}");
            assert_eq!(v["error"]["code"], "bad_request");
        }
        let big = format!(
            r#"{{"v":1,"cmd":"send","args":{{"text":"{}"}}}}"#,
            "x".repeat(MAX_BODY_BYTES)
        );
        let (status, v) = send_raw(port, &post(Some(&token), &big));
        assert_eq!(status, 400);
        assert_eq!(v["error"]["code"], "bad_request");
        assert_eq!(state.pending_count(), 0);
    }

    #[test]
    fn silent_frontend_yields_unavailable() {
        let state = CtlState::with_grace(Duration::from_millis(200));
        let token = state.register("s").unwrap();
        let port = start_server(&state, |_, _| {});
        let (status, v) = send_raw(port, &post(Some(&token), r#"{"v":1,"cmd":"list"}"#));
        assert_eq!(status, 503);
        assert_eq!(v["error"]["code"], "unavailable");
        assert_eq!(state.pending_count(), 0, "timed-out slot is released");
    }

    #[test]
    fn emit_failure_yields_unavailable() {
        let state = CtlState::with_grace(Duration::from_secs(5));
        let token = state.register("s").unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let emit: EmitFn = Arc::new(|_| Err("no webview".into()));
        let st = state.clone();
        let drain = DrainPool::new(2);
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                accept(request, &st, &emit, &drain);
            }
        });
        let (status, v) = send_raw(port, &post(Some(&token), r#"{"v":1,"cmd":"list"}"#));
        assert_eq!(status, 503);
        assert_eq!(v["error"]["code"], "unavailable");
    }

    #[test]
    fn seventeenth_concurrent_request_is_busy() {
        let state = CtlState::with_grace(Duration::from_millis(1500));
        let token = state.register("s").unwrap();
        let port = start_server(&state, |_, _| {});
        let mut streams = Vec::new();
        for _ in 0..MAX_PENDING {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.write_all(&post(Some(&token), r#"{"v":1,"cmd":"list"}"#))
                .unwrap();
            streams.push(s);
        }
        let start = std::time::Instant::now();
        while state.pending_count() < MAX_PENDING {
            assert!(
                start.elapsed() < Duration::from_secs(5),
                "slots never filled"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        let (status, v) = send_raw(port, &post(Some(&token), r#"{"v":1,"cmd":"list"}"#));
        assert_eq!(status, 503);
        assert_eq!(v["error"]["code"], "busy");
        for mut s in streams {
            s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            assert_eq!(read_response(&mut s).1["error"]["code"], "unavailable");
        }
        assert_eq!(state.pending_count(), 0);
    }
}
