// Telegram Bot API 連線（docs/mobile-chat-design.md §2）。前端介面在 src/ipc/telegram.ts。
use crate::hookserver::{generate_token, token_matches};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
    sync::{Arc, Mutex, MutexGuard, OnceLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{async_runtime, AppHandle, Emitter, Manager, State};

/// Bot API 的 token 在網址裡，絕不格式化 reqwest 的錯誤或回傳原始回應。
type Result<T> = std::result::Result<T, &'static str>;
const POLL_SECONDS: u64 = 25;
const MAX_RESPONSE: usize = 4 * 1024 * 1024;
const PAIRING_TTL: Duration = Duration::from_secs(300);
const MAX_RETRY_SECONDS: u64 = 30;
const MAX_POLL_RETRY_SECONDS: u64 = 3600;
const CREDENTIALS: &str = "credentials.json";
const TEMP_CREDENTIALS: &str = "credentials.tmp";

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramUser {
    id: i64,
    name: String,
    username: Option<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TelegramBot {
    name: String,
    username: String,
}

#[derive(Clone, Serialize, PartialEq)]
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
pub struct TelegramButton {
    label: String,
    data: String,
}

// 只有這個結構會寫入磁碟。不存待確認的配對，也不存本次執行的操作授權。
#[derive(Clone, Serialize, Deserialize)]
struct Credentials {
    token: String,
    bot_id: i64,
    bot: TelegramBot,
    paired: Option<Peer>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Peer {
    user: TelegramUser,
    chat_id: i64,
}

fn valid_token(token: &str) -> bool {
    token.len() <= 256
        && token.split_once(':').is_some_and(|(id, secret)| {
            id.bytes().all(|b| b.is_ascii_digit())
                && id.parse::<i64>().is_ok_and(|n| n > 0)
                && !secret.is_empty()
                && secret
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
}

fn display_name(text: &str, token: &str) -> String {
    let clean: String = text
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(
                    c,
                    '\u{00ad}' | '\u{034f}' | '\u{061c}' | '\u{180e}'
                    | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}' | '\u{feff}'
                )
        })
        .take(128)
        .collect();
    clean.replace(token, "")
}

fn bot_username(name: &str) -> Result<String> {
    // 會放進 t.me 網址，限單一合法路徑片段。
    if name.is_empty()
        || name.len() > 64
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err("invalid_token");
    }
    Ok(name.to_owned())
}

// 桌面只顯示使用者 ID，私人聊天的收件人必須與顯示的身分一致。
fn private_recipient(user_id: i64, chat_id: i64) -> bool {
    user_id > 0 && chat_id == user_id
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

// 呼叫端先確認目錄不是符號連結。只清除中斷寫入可能留下的暫存檔，
// 包含舊版 generate_token 產生的 64 位小寫十六進位檔名。
fn cleanup_temps(dir: &Path) -> io::Result<()> {
    let mut result = remove_if_present(&dir.join(TEMP_CREDENTIALS));
    let entries = match fs::read_dir(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return result,
        entries => entries?,
    };
    for entry in entries {
        let entry = entry?;
        if entry.file_name().to_str().is_some_and(|name| {
            name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        }) {
            result = result.and(remove_if_present(&entry.path()));
        }
    }
    result
}

fn load(dir: &Path) -> Option<Credentials> {
    if !dir.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    // 即使尚未寫出第一份正式檔，也可能留下含 token 的暫存檔。
    let _ = cleanup_temps(dir);
    let path = dir.join(CREDENTIALS);
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(16385)
        .read_to_end(&mut data)
        .ok()?;
    if data.len() > 16384 {
        return None;
    }
    let mut saved: Credentials = serde_json::from_slice(&data).ok()?;
    if !valid_token(&saved.token) || saved.bot_id <= 0 {
        return None;
    }
    bot_username(&saved.bot.username).ok()?;
    saved.bot.name = display_name(&saved.bot.name, &saved.token);
    if let Some(peer) = &mut saved.paired {
        if !private_recipient(peer.user.id, peer.chat_id) {
            return None;
        }
        peer.user.name = display_name(&peer.user.name, &saved.token);
        peer.user.username = peer
            .user
            .username
            .as_deref()
            .map(|s| display_name(s, &saved.token));
    }
    Some(saved)
}

fn save(dir: &Path, saved: &Credentials) -> Result<()> {
    #[cfg(unix)]
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

    let mut builder = fs::DirBuilder::new();
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        builder.mode(0o700);
        options.mode(0o600);
    }
    builder.recursive(true).create(dir).map_err(|_| "storage")?;
    if !dir.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
        return Err("storage");
    }
    #[cfg(unix)]
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|_| "storage")?;

    // 與正式檔同一目錄，以 create_new 避免沿用舊暫存檔的權限或跟隨連結。
    let tmp = dir.join(TEMP_CREDENTIALS);
    remove_if_present(&tmp).map_err(|_| "storage")?;
    let data = serde_json::to_vec(saved).map_err(|_| "internal")?;
    let mut file = options
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| "storage")?;
    let written = file.write_all(&data).and_then(|_| file.sync_all());
    drop(file);
    written
        .and_then(|_| fs::rename(&tmp, dir.join(CREDENTIALS)))
        .map_err(|_| {
            let _ = fs::remove_file(tmp);
            "storage"
        })
}

struct Api {
    client: reqwest::Client,
    #[cfg(test)]
    base: String,
    second: Duration,
}

struct Failure {
    code: &'static str,
    retry_after: Option<u64>,
}

impl Failure {
    fn new(code: &'static str) -> Self {
        Self {
            code,
            retry_after: None,
        }
    }
}

impl Api {
    fn new() -> Result<Self> {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let builder = reqwest::Client::builder().https_only(true);
        #[cfg(test)]
        let builder = builder.https_only(false).no_proxy();
        let client = builder
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| "internal")?;
        Ok(Self {
            client,
            #[cfg(test)]
            base: String::new(),
            second: Duration::from_secs(1),
        })
    }

    async fn call(
        &self,
        token: &str,
        method: &str,
        params: &Value,
    ) -> std::result::Result<Value, Failure> {
        #[cfg(not(test))]
        let base = "https://api.telegram.org";
        #[cfg(test)]
        let base = &self.base;
        let mut request = self
            .client
            .post(format!("{base}/bot{token}/{method}"))
            .header("Content-Type", "application/json")
            .body(params.to_string());
        if method == "getUpdates" {
            request = request.timeout(Duration::from_secs(POLL_SECONDS + 10));
        }
        let network = || Failure::new("network");
        let mut response = request.send().await.map_err(|_| network())?;
        let status = response.status().as_u16();
        // 即使代理伺服器回空白或非 JSON 錯誤頁也要停止。
        match status {
            401 => return Err(Failure::new("unauthorized")),
            409 => return Err(Failure::new("conflict")),
            404 if method == "getMe" => return Err(Failure::new("invalid_token")),
            500.. => return Err(network()),
            _ => {}
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| network())? {
            if chunk.len() > MAX_RESPONSE - body.len() {
                return Err(network());
            }
            body.extend_from_slice(&chunk);
        }
        let mut reply: Value = serde_json::from_slice(&body).map_err(|_| network())?;
        if status == 200 && reply["ok"] == true {
            return reply.get_mut("result").map(Value::take).ok_or_else(network);
        }
        let code = if status == 200 {
            reply["error_code"].as_u64().unwrap_or(0)
        } else {
            status.into()
        };
        match code {
            401 => Err(Failure::new("unauthorized")),
            409 => Err(Failure::new("conflict")),
            429 => Err(Failure {
                code: "rejected",
                retry_after: Some(
                    reply["parameters"]["retry_after"]
                        .as_u64()
                        .unwrap_or(1)
                        .max(1),
                ),
            }),
            400 if method == "editMessageText"
                && reply["description"]
                    .as_str()
                    .is_some_and(|s| s.contains("message is not modified")) =>
            {
                Ok(Value::Null)
            }
            400..=499 => Err(Failure::new("rejected")),
            _ => Err(network()),
        }
    }

    async fn get_me(&self, token: &str) -> Result<(i64, TelegramBot)> {
        let me = self
            .call(token, "getMe", &json!({}))
            .await
            .map_err(|e| match e.code {
                "unauthorized" | "rejected" if e.retry_after.is_none() => "invalid_token",
                "rejected" => "network",
                other => other,
            })?;
        let id = me["id"]
            .as_i64()
            .filter(|id| *id > 0)
            .ok_or("invalid_token")?;
        if me["is_bot"] != true {
            return Err("invalid_token");
        }
        Ok((
            id,
            TelegramBot {
                name: display_name(me["first_name"].as_str().unwrap_or_default(), token),
                username: bot_username(me["username"].as_str().ok_or("invalid_token")?)?,
            },
        ))
    }
}

struct Pairing {
    code: String,
    expires_at: u64,
    attempts: u8,
    candidate: Option<Peer>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

type Emit = Box<dyn Fn(&str, Value) -> Result<()> + Send + Sync>;

struct Inner {
    emit: Emit,
    last_status: Option<TelegramStatus>,
    phase: &'static str,
    error: Option<&'static str>,
    saved: Option<Credentials>,
    pairing: Option<Pairing>,
    confirmed: bool,
    // getMe 尚未驗證時不替換原連線。只有最後一次連線要求能提交驗證結果。
    attempt: u64,
    generation: u64,
    poll: Option<async_runtime::JoinHandle<()>>,
    offset: i64,
    // 斷線或換人後，佇列中的舊通知即使等到恢復連線也不能送出。
    delivery: u64,
}

impl Inner {
    fn new(emit: Emit) -> Self {
        let mut inner = Self {
            emit,
            last_status: None,
            phase: "off",
            error: None,
            saved: None,
            pairing: None,
            confirmed: false,
            attempt: 0,
            generation: 0,
            poll: None,
            offset: 0,
            delivery: 0,
        };
        inner.last_status = Some(inner.status());
        inner
    }

    fn status(&self) -> TelegramStatus {
        TelegramStatus {
            phase: self.phase,
            error: self.error,
            bot: self.saved.as_ref().map(|s| s.bot.clone()),
            paired: self.peer().map(|p| p.user.clone()),
            candidate: self
                .pairing
                .as_ref()
                .and_then(|p| p.candidate.as_ref())
                .map(|p| p.user.clone()),
            operator_confirmed: self.confirmed,
        }
    }

    fn peer(&self) -> Option<&Peer> {
        self.saved.as_ref()?.paired.as_ref()
    }

    fn publish(&mut self) -> TelegramStatus {
        let status = self.status();
        if self.last_status.as_ref() != Some(&status) {
            let _ = (self.emit)("telegram://status", json!(status));
            self.last_status = Some(status.clone());
        }
        status
    }

    fn phase(&mut self, phase: &'static str, error: Option<&'static str>) -> TelegramStatus {
        if self.phase == "online" && phase != "online" {
            self.delivery += 1;
        }
        self.phase = phase;
        self.error = error;
        self.publish()
    }

    fn stop(&mut self) {
        self.generation += 1;
        self.delivery += 1;
        if let Some(task) = self.poll.take() {
            task.abort();
        }
    }

    fn fatal(&mut self, code: &'static str) {
        self.stop();
        self.pairing = None;
        self.phase("error", Some(code));
    }

    fn begin_pairing(&mut self, now: u64) -> Result<TelegramPairing> {
        if self.phase == "error" {
            return Err(self.error.unwrap_or("network"));
        }
        let username = &self.saved.as_ref().ok_or("network")?.bot.username;
        let code = generate_token().map_err(|_| "internal")?;
        let link = format!("https://t.me/{username}?start={code}");
        let expires_at = now + PAIRING_TTL.as_millis() as u64;
        self.pairing = Some(Pairing {
            code,
            expires_at,
            attempts: 0,
            candidate: None,
        });
        self.publish();
        Ok(TelegramPairing { link, expires_at })
    }

    fn expire(&mut self, now: u64) {
        if self.pairing.as_ref().is_some_and(|p| now >= p.expires_at) {
            self.pairing = None;
            self.publish();
        }
    }

    fn offer(&mut self, code: &str, user_id: i64, chat_id: i64, from: &Value) {
        let (Some(pairing), Some(saved)) = (&mut self.pairing, &self.saved) else {
            return;
        };
        if !private_recipient(user_id, chat_id) || pairing.candidate.is_some() {
            return;
        }
        if !token_matches(code, &pairing.code) {
            pairing.attempts += 1;
            if pairing.attempts >= 5 {
                self.pairing = None;
            }
            return;
        }
        pairing.code.clear();
        let first = from["first_name"].as_str().unwrap_or_default();
        let last = from["last_name"].as_str().unwrap_or_default();
        let user = TelegramUser {
            id: user_id,
            name: display_name(format!("{first} {last}").trim(), &saved.token),
            username: from["username"]
                .as_str()
                .map(|s| display_name(s, &saved.token)),
        };
        pairing.candidate = Some(Peer { user, chat_id });
        self.publish();
    }

    fn confirm(&mut self, dir: &Path, user_id: i64, now: u64) -> Result<TelegramStatus> {
        self.expire(now);
        let candidate = self
            .pairing
            .as_ref()
            .ok_or("pairing_expired")?
            .candidate
            .as_ref()
            .filter(|p| p.user.id == user_id)
            .ok_or("pairing_mismatch")?;
        let mut saved = self.saved.clone().ok_or("network")?;
        saved.paired = Some(candidate.clone());
        save(dir, &saved)?;
        self.saved = Some(saved);
        self.delivery += 1;
        self.confirmed = true;
        self.pairing = None;
        Ok(self.publish())
    }

    fn confirm_operator(&mut self, id: i64) -> Result<TelegramStatus> {
        if self.peer().map(|p| p.user.id) != Some(id) {
            return Err("pairing_mismatch");
        }
        self.confirmed = true;
        Ok(self.publish())
    }

    fn reject_pairing(&mut self) -> TelegramStatus {
        self.pairing = None;
        self.publish()
    }

    // 無法識別、群組及未配對的訊息一律靜默丟棄。callback 的 from 是按鈕操作者，
    // message.from 則是發出按鈕的 bot，不能用後者驗證。
    fn handle(&mut self, update: &Value, now: u64) -> Result<()> {
        self.expire(now);
        let callback = update.get("callback_query");
        let origin = callback.unwrap_or(&update["message"]);
        let message = callback.map_or(origin, |c| &c["message"]);
        let from = &origin["from"];
        let chat = &message["chat"];
        let (Some(user_id), Some(chat_id), Some(message_id)) = (
            from["id"].as_i64(),
            chat["id"].as_i64(),
            message["message_id"].as_i64(),
        ) else {
            return Ok(());
        };
        if chat["type"] != "private"
            || !private_recipient(user_id, chat_id)
            || from["is_bot"] == true
        {
            return Ok(());
        }
        if callback.is_none() {
            if let Some(code) = message["text"]
                .as_str()
                .and_then(|t| t.strip_prefix("/start "))
            {
                self.offer(code.trim(), user_id, chat_id, from);
                return Ok(());
            }
        }
        let Some(saved) = self.saved.as_ref() else {
            return Ok(());
        };
        if !saved
            .paired
            .as_ref()
            .is_some_and(|p| p.user.id == user_id && p.chat_id == chat_id)
        {
            return Ok(());
        }
        let event = if let Some(c) = callback {
            let (Some(id), Some(data)) = (c["id"].as_str(), c["data"].as_str()) else {
                return Ok(());
            };
            if id.contains(&saved.token) || data.contains(&saved.token) {
                return Ok(());
            }
            json!({"kind":"callback","callbackId":id,"messageId":message_id,"data":data})
        } else {
            let (Some(text), Some(sent_at)) = (
                message["text"].as_str(),
                message["date"].as_u64().and_then(|s| s.checked_mul(1000)),
            ) else {
                return Ok(());
            };
            if text.contains(&saved.token) {
                return Ok(());
            }
            let mut event =
                json!({"kind":"text","messageId":message_id,"text":text,"sentAt":sent_at});
            if let Some(id) = message["reply_to_message"]["message_id"].as_i64() {
                event["replyTo"] = json!(id);
            }
            event
        };
        (self.emit)("telegram://update", event)
    }

    fn batch(&mut self, updates: &Value) -> Result<()> {
        let updates = updates.as_array().ok_or("network")?;
        self.expire(now_ms());
        self.phase("online", None);
        // 空批次代表前一個 offset 已被確認。長時間閒置後，新的 ID 可能比較小。
        if updates.is_empty() {
            self.offset = 0;
        }
        for update in updates {
            let Some(id) = update["update_id"].as_i64() else {
                continue;
            };
            self.handle(update, now_ms())?;
            self.offset = id.checked_add(1).ok_or("network")?;
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct TelegramState(OnceLock<Arc<Connection>>);

impl TelegramState {
    fn connection(&self) -> Result<&Arc<Connection>> {
        self.0.get().ok_or("internal")
    }
}

struct Connection {
    api: Api,
    dir: std::path::PathBuf,
    inner: Mutex<Inner>,
    queue: async_runtime::Mutex<Option<Instant>>,
}

async fn delay(duration: Duration) {
    if !duration.is_zero() {
        let _ = async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
    }
}

impl Connection {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    // 檢查世代、寫檔和發事件都在同一把鎖內，網路請求與等待則一律放在鎖外。
    fn start(
        self: &Arc<Self>,
        inner: &mut Inner,
        saved: Credentials,
        phase: &'static str,
    ) -> TelegramStatus {
        inner.stop();
        if inner.saved.as_ref().map(|s| s.bot_id) != Some(saved.bot_id) {
            inner.confirmed = false;
            inner.offset = 0;
        }
        inner.pairing = None;
        let token = saved.token.clone();
        inner.saved = Some(saved);
        let generation = inner.generation;
        inner.poll = Some(async_runtime::spawn(self.clone().poll(generation, token)));
        inner.phase(phase, None)
    }

    async fn connect(self: &Arc<Self>, token: String) -> Result<TelegramStatus> {
        if !valid_token(&token) {
            return Err("invalid_token");
        }
        let attempt = {
            let mut inner = self.lock();
            inner.attempt += 1;
            if inner.saved.is_none() {
                inner.phase("connecting", None);
            }
            inner.attempt
        };
        let result = self.api.get_me(&token).await;
        let mut inner = self.lock();
        if inner.attempt != attempt {
            return Err("network");
        }
        let verified = result.and_then(|(bot_id, mut bot)| {
            // 換 bot 時，顯示名稱也不能把上一組 token 帶回前端。
            if let Some(previous) = &inner.saved {
                bot.name = display_name(&bot.name, &previous.token);
            }
            let paired = inner
                .saved
                .as_ref()
                .filter(|s| s.bot_id == bot_id)
                .and_then(|s| s.paired.clone());
            let saved = Credentials {
                token,
                bot_id,
                bot,
                paired,
            };
            save(&self.dir, &saved)?;
            Ok(saved)
        });
        match verified {
            Ok(saved) => Ok(self.start(&mut inner, saved, "online")),
            Err(e) => {
                if inner.saved.is_none() {
                    inner.phase("off", None);
                }
                Err(e)
            }
        }
    }

    fn disconnect(&self) -> Result<TelegramStatus> {
        let mut inner = self.lock();
        inner.attempt += 1;
        inner.stop();
        inner.pairing = None;
        inner.saved = None;
        inner.confirmed = false;
        inner.offset = 0;
        // 任一檔案刪除失敗仍要嘗試清除其餘憑證。
        if self.dir.is_symlink()
            || remove_if_present(&self.dir.join(CREDENTIALS))
                .and(cleanup_temps(&self.dir))
                .is_err()
        {
            inner.phase("error", Some("storage"));
            return Err("storage");
        }
        Ok(inner.phase("off", None))
    }

    async fn poll(self: Arc<Self>, generation: u64, token: String) {
        let mut backoff = 1;
        if self.lock().phase == "offline" {
            delay(self.api.second).await;
            backoff = 2;
        }
        loop {
            let params = {
                let inner = self.lock();
                if inner.generation != generation {
                    return;
                }
                // 重啟或重連後先確認連線，不讓狀態等完整的長輪詢才更新。
                let timeout = if inner.phase == "online" {
                    POLL_SECONDS
                } else {
                    0
                };
                // 限制單批筆數，讓含長引文的訊息也能在回應大小上限內處理。
                json!({"timeout":timeout, "offset":inner.offset, "limit":20, "allowed_updates":["message","callback_query"]})
            };
            let reply = self.api.call(&token, "getUpdates", &params).await;
            let wait = {
                let mut inner = self.lock();
                if inner.generation != generation {
                    return;
                }
                match reply {
                    Ok(batch) if inner.batch(&batch).is_ok() => {
                        backoff = 1;
                        continue;
                    }
                    Err(e) if matches!(e.code, "unauthorized" | "conflict") => {
                        inner.fatal(e.code);
                        return;
                    }
                    other => {
                        inner.expire(now_ms());
                        inner.phase("offline", Some("network"));
                        let retry = other.err().and_then(|e| e.retry_after).unwrap_or(0);
                        // 一般網路退避最多一分鐘，Telegram 指定的限流期限則最多一小時。
                        let wait = retry.clamp(backoff, MAX_POLL_RETRY_SECONDS);
                        backoff = (backoff * 2).min(60);
                        wait
                    }
                }
            };
            // 分段等待，取消輪詢時不讓背景執行緒繼續睡上整個限流期間。
            let mut remaining = wait;
            while remaining > 0 {
                let seconds = remaining.min(60);
                delay(self.api.second * seconds as u32).await;
                remaining -= seconds;
            }
        }
    }

    async fn outgoing(
        self: &Arc<Self>,
        method: &str,
        mut body: Value,
        expected_user_id: i64,
    ) -> Result<Value> {
        let queued = method != "answerCallbackQuery";
        let (token, delivery) = {
            let inner = self.lock();
            if inner.phase != "online" {
                return Err("network");
            }
            let saved = inner.saved.as_ref().ok_or("network")?;
            let peer = saved.paired.as_ref().ok_or("not_paired")?;
            // 前端還沒收到換人事件時，不能把前一位使用者的內容送到新的聊天。
            if peer.user.id != expected_user_id {
                return Err("pairing_mismatch");
            }
            if queued {
                body["chat_id"] = json!(peer.chat_id);
            }
            (saved.token.clone(), inner.delivery)
        };
        // Tauri 匯出的非同步 Mutex 依呼叫順序取得。回應按鈕不佔用傳送佇列。
        let mut queue = if queued {
            Some(self.queue.lock().await)
        } else {
            None
        };
        let mut remaining = MAX_RETRY_SECONDS;
        loop {
            if self.lock().delivery != delivery {
                return Err("network");
            }
            if let Some(last) = queue.as_deref_mut() {
                if let Some(sent) = last {
                    delay(self.api.second.saturating_sub(sent.elapsed())).await;
                }
                if self.lock().delivery != delivery {
                    return Err("network");
                }
                *last = Some(Instant::now());
            }
            // 已送達的訊息仍需回傳 ID，讓前端能移除按鈕。只有失敗時才檢查是否
            // 仍能變更連線狀態或重試。
            let error = match self.api.call(&token, method, &body).await {
                Ok(value) => return Ok(value),
                Err(error) => error,
            };
            {
                let mut inner = self.lock();
                if inner.delivery != delivery {
                    return Err("network");
                }
                if matches!(error.code, "unauthorized" | "conflict") {
                    inner.fatal(error.code);
                } else if error.code == "network" {
                    // 傳送結果不明時不重送。取消舊長輪詢，改由短輪詢確認恢復。
                    inner.stop();
                    inner.phase("offline", Some("network"));
                    inner.poll = Some(async_runtime::spawn(
                        self.clone().poll(inner.generation, token.clone()),
                    ));
                }
            }
            let wait = error.retry_after.ok_or(error.code)?;
            remaining = remaining.checked_sub(wait).ok_or("network")?;
            // 換人或斷線時，最多再占用一秒佇列。
            for _ in 0..wait {
                delay(self.api.second).await;
                if self.lock().delivery != delivery {
                    return Err("network");
                }
            }
        }
    }
}

fn message_body(text: String, buttons: Vec<TelegramButton>, edit: Option<i64>) -> Result<Value> {
    if !(1..=4096).contains(&text.encode_utf16().count())
        || buttons.iter().any(|b| !(1..=64).contains(&b.data.len()))
    {
        return Err("rejected");
    }
    let mut body = json!({"text":text, "link_preview_options":{"is_disabled":true}});
    if let Some(id) = edit {
        body["message_id"] = json!(id);
    }
    if !buttons.is_empty() || edit.is_some() {
        let row: Vec<_> = buttons
            .into_iter()
            .map(|b| json!({"text":b.label,"callback_data":b.data}))
            .collect();
        let rows: Vec<_> = if row.is_empty() { vec![] } else { vec![row] };
        body["reply_markup"] = json!({"inline_keyboard":rows});
    }
    Ok(body)
}

pub fn start_saved(app: &AppHandle) {
    let state = app.state::<TelegramState>();
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let Ok(api) = Api::new() else {
        return;
    };
    let handle = app.clone();
    let emit =
        Box::new(move |event: &str, value| handle.emit(event, value).map_err(|_| "internal"));
    let connection = Arc::new(Connection {
        api,
        dir: dir.join("telegram"),
        inner: Mutex::new(Inner::new(emit)),
        queue: async_runtime::Mutex::new(None),
    });
    if state.0.set(connection.clone()).is_ok() {
        let mut inner = connection.lock();
        if let Some(saved) = load(&connection.dir) {
            connection.start(&mut inner, saved, "connecting");
        }
    }
}

#[tauri::command]
pub async fn telegram_connect(
    state: State<'_, TelegramState>,
    token: String,
) -> Result<TelegramStatus> {
    state.connection()?.connect(token.trim().to_owned()).await
}

#[tauri::command]
pub async fn telegram_begin_pairing(state: State<'_, TelegramState>) -> Result<TelegramPairing> {
    state.connection()?.lock().begin_pairing(now_ms())
}

#[tauri::command]
pub async fn telegram_confirm_pairing(
    state: State<'_, TelegramState>,
    user_id: i64,
) -> Result<TelegramStatus> {
    let connection = state.connection()?;
    connection
        .lock()
        .confirm(&connection.dir, user_id, now_ms())
}

#[tauri::command]
pub async fn telegram_reject_pairing(state: State<'_, TelegramState>) -> Result<TelegramStatus> {
    Ok(state.connection()?.lock().reject_pairing())
}

#[tauri::command]
pub async fn telegram_confirm_operator(
    state: State<'_, TelegramState>,
    user_id: i64,
) -> Result<TelegramStatus> {
    state.connection()?.lock().confirm_operator(user_id)
}

#[tauri::command]
pub async fn telegram_status(state: State<'_, TelegramState>) -> Result<TelegramStatus> {
    let mut inner = state.connection()?.lock();
    inner.expire(now_ms());
    Ok(inner.publish())
}

#[tauri::command]
pub async fn telegram_disconnect(state: State<'_, TelegramState>) -> Result<TelegramStatus> {
    state.connection()?.disconnect()
}

#[tauri::command]
pub async fn telegram_send(
    state: State<'_, TelegramState>,
    expected_user_id: i64,
    text: String,
    buttons: Vec<TelegramButton>,
) -> Result<i64> {
    let body = message_body(text, buttons, None)?;
    state
        .connection()?
        .outgoing("sendMessage", body, expected_user_id)
        .await?["message_id"]
        .as_i64()
        .ok_or("rejected")
}

#[tauri::command]
pub async fn telegram_edit(
    state: State<'_, TelegramState>,
    expected_user_id: i64,
    message_id: i64,
    text: String,
    buttons: Vec<TelegramButton>,
) -> Result<()> {
    let body = message_body(text, buttons, Some(message_id))?;
    state
        .connection()?
        .outgoing("editMessageText", body, expected_user_id)
        .await?;
    Ok(())
}

#[tauri::command]
pub async fn telegram_answer(
    state: State<'_, TelegramState>,
    expected_user_id: i64,
    callback_id: String,
    text: String,
) -> Result<()> {
    state
        .connection()?
        .outgoing(
            "answerCallbackQuery",
            json!({"callback_query_id":callback_id,"text":text}),
            expected_user_id,
        )
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_runtime::{block_on, spawn};
    use std::sync::mpsc;
    use tiny_http::{Request, Response, Server};

    const TOKEN: &str = "123:fake_secret-123";

    fn saved() -> Credentials {
        Credentials {
            token: TOKEN.into(),
            bot_id: 123,
            bot: TelegramBot {
                name: "Bot".into(),
                username: "test_bot".into(),
            },
            paired: Some(Peer {
                user: TelegramUser {
                    id: 7,
                    name: "Ada".into(),
                    username: None,
                },
                chat_id: 7,
            }),
        }
    }

    fn message(id: i64, text: &str) -> Value {
        json!({"update_id":11,"message":{"from":{"id":id,"first_name":"A\n\u{202e}da","username":"usr\u{2067}"},
            "chat":{"id":id,"type":"private"},"message_id":9,"text":text,"date":45}})
    }

    fn start(inner: &mut Inner, now: u64) -> String {
        let pairing = inner.begin_pairing(now).unwrap();
        assert_eq!(pairing.expires_at, now + 300_000);
        let code = pairing
            .link
            .strip_prefix("https://t.me/test_bot?start=")
            .unwrap();
        assert!(code.len() == 64 && code.bytes().all(|b| b.is_ascii_hexdigit()));
        format!("/start {code}")
    }

    struct Fake {
        connection: Arc<Connection>,
        events: mpsc::Receiver<(String, Value)>,
        server: Server,
    }

    impl Fake {
        fn new() -> Self {
            let server = Server::http("127.0.0.1:0").unwrap();
            let mut api = Api::new().unwrap();
            api.base = format!("http://{}", server.server_addr());
            api.second = Duration::from_millis(10);
            let (tx, events) = mpsc::channel();
            let emit = Box::new(move |event: &str, value: Value| {
                assert!(!value.to_string().contains(TOKEN));
                tx.send((event.to_owned(), value)).map_err(|_| "internal")
            });
            let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("target")
                .join(generate_token().unwrap());
            let connection = Arc::new(Connection {
                api,
                dir,
                inner: Mutex::new(Inner::new(emit)),
                queue: async_runtime::Mutex::new(None),
            });
            Self {
                connection,
                events,
                server,
            }
        }

        fn online(&self) {
            let mut inner = self.connection.lock();
            inner.saved = Some(saved());
            inner.phase("online", None);
            self.status("online");
        }

        fn request(&self, method: &str) -> (Request, Value) {
            let mut req = self
                .server
                .recv_timeout(Duration::from_secs(2))
                .unwrap()
                .expect("缺少請求");
            assert!(req.url().ends_with(&format!("/{method}")));
            let body = serde_json::from_reader(req.as_reader()).unwrap();
            (req, body)
        }

        fn status(&self, phase: &str) -> Value {
            let (event, value) = self.events.recv_timeout(Duration::from_secs(2)).unwrap();
            assert_eq!(event, "telegram://status");
            assert_eq!(value["phase"], phase);
            value
        }

        fn connect(
            &self,
            token: &'static str,
        ) -> async_runtime::JoinHandle<Result<TelegramStatus>> {
            let c = self.connection.clone();
            spawn(async move { c.connect(token.to_owned()).await })
        }

        fn outgoing(&self, method: &'static str) -> async_runtime::JoinHandle<Result<Value>> {
            let c = self.connection.clone();
            spawn(async move { c.outgoing(method, json!({"text":"ok"}), 7).await })
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = self.connection.disconnect();
            let _ = fs::remove_dir(&self.connection.dir);
        }
    }

    fn respond(req: Request, status: u16, body: Value) {
        let _ = req.respond(Response::from_string(body.to_string()).with_status_code(status));
    }

    fn me(req: Request, id: i64) {
        respond(
            req,
            200,
            json!({"ok":true,"result":{"id":id,"is_bot":true,"username":"test_bot","first_name":format!("Bot\n{TOKEN}")}}),
        );
    }

    #[test]
    fn display_names_strip_paragraph_separators_and_invisible_characters() {
        let hidden = "\u{00ad}\u{034f}\u{061c}\u{180e}\u{200b}\u{200c}\u{200d}\u{200e}\u{200f}\u{2028}\u{2029}\u{202e}\u{2060}\u{2067}\u{feff}";
        assert_eq!(display_name(&format!("甲{hidden}乙"), TOKEN), "甲乙");
        assert_eq!(display_name(&"甲".repeat(140), TOKEN), "甲".repeat(128));
    }

    #[test]
    fn private_chat_must_match_user_on_disk_during_pairing_and_on_delivery() {
        let fake = Fake::new();
        let mut altered = saved();
        altered.paired.as_mut().unwrap().chat_id = 8;
        save(&fake.connection.dir, &altered).unwrap();
        assert!(load(&fake.connection.dir).is_none());

        fake.online();
        let mut inner = fake.connection.lock();
        let command = start(&mut inner, 0);
        let code = command.strip_prefix("/start ").unwrap();
        inner.offer(code, 7, 8, &json!({"id":7}));
        assert!(inner.status().candidate.is_none());
        let mut mismatched = message(7, &command);
        mismatched["message"]["chat"]["id"] = json!(8);
        inner.handle(&mismatched, 1).unwrap();
        assert!(inner.status().candidate.is_none());

        // 即使記憶體中也有相同的錯誤配對，handle 仍須獨立拒絕。
        inner.saved = Some(altered);
        mismatched["message"]["text"] = json!("/status");
        inner.handle(&mismatched, 2).unwrap();
        assert!(fake.events.try_recv().is_err());
        inner.handle(&message(7, &command), 3).unwrap();
        assert_eq!(inner.status().candidate.unwrap().id, 7);
    }

    #[test]
    fn pairing_expiry_wrong_codes_and_single_use() {
        let fake = Fake::new();
        fake.online();
        let mut inner = fake.connection.lock();
        let dir = &fake.connection.dir;
        let old = start(&mut inner, 0);
        inner.handle(&message(8, &old), 300_000).unwrap();
        assert!(inner.pairing.is_none());
        let code = start(&mut inner, 0);
        for _ in 0..5 {
            inner.handle(&message(8, "/start wrong"), 1).unwrap();
        }
        inner.handle(&message(8, &code), 2).unwrap();
        assert!(inner.pairing.is_none());
        let code = start(&mut inner, 0);
        inner.handle(&message(8, &code), 1).unwrap();
        assert_eq!(
            inner.confirm(dir, 8, 300_000).err(),
            Some("pairing_expired")
        );

        let code = start(&mut inner, 0);
        let mut group = message(9, &code);
        group["message"]["chat"]["type"] = json!("group");
        inner.handle(&group, 1).unwrap();
        inner.handle(&message(8, &code), 2).unwrap();
        inner.handle(&message(9, &code), 3).unwrap();
        assert_eq!(inner.confirm(dir, 9, 4).err(), Some("pairing_mismatch"));
        assert_eq!(inner.peer().unwrap().user.id, 7);
        inner.handle(&message(7, "/status"), 5).unwrap();
        assert!(fake
            .events
            .try_iter()
            .any(|(e, _)| e == "telegram://update"));
        let status = inner.confirm(dir, 8, 6).unwrap();
        let user = status.paired.unwrap();
        assert_eq!(user.id, 8);
        assert_eq!(user.name, "Ada");
        assert_eq!(user.username.as_deref(), Some("usr"));
        assert!(status.operator_confirmed);
        inner.handle(&message(9, &code), 7).unwrap();
        assert!(inner.status().candidate.is_none());
        assert!(inner.confirm(dir, 8, 8).is_err());
    }

    #[test]
    fn rejecting_pairing_clears_candidate_and_invalidates_link() {
        let fake = Fake::new();
        fake.online();
        let mut inner = fake.connection.lock();
        let command = start(&mut inner, 0);
        inner.handle(&message(8, &command), 1).unwrap();
        assert_eq!(inner.status().candidate.unwrap().id, 8);
        let status = inner.reject_pairing();
        assert!(status.candidate.is_none());
        assert_eq!(status.paired.unwrap().id, 7);
        assert!(inner.pairing.is_none());
        assert!(inner.confirm(&fake.connection.dir, 8, 2).is_err());
        inner.handle(&message(9, &command), 3).unwrap();
        assert!(inner.status().candidate.is_none());

        // 在對方開啟連結前取消，也不能再拿尚未使用的配對碼加入。
        let unused = start(&mut inner, 4);
        inner.reject_pairing();
        inner.handle(&message(8, &unused), 5).unwrap();
        assert!(inner.status().candidate.is_none());
    }

    #[test]
    fn only_private_paired_text_and_callbacks_reach_frontend() {
        let fake = Fake::new();
        fake.online();
        let mut inner = fake.connection.lock();
        let text = message(7, "/status");
        let callback = json!({"callback_query":{"id":"q","from":{"id":7},"data":"yes",
            "message":{"message_id":9,"chat":{"type":"private","id":7},"from":{"id":123}}}});
        for (mut update, key) in [
            (text.clone(), "message"),
            (callback.clone(), "callback_query"),
        ] {
            update[key]["from"]["id"] = json!(8);
            inner.handle(&update, 0).unwrap();
            update[key]["from"]["id"] = json!(7);
            let msg = if key == "message" {
                &mut update[key]
            } else {
                &mut update[key]["message"]
            };
            msg["chat"]["id"] = json!(8);
            inner.handle(&update, 0).unwrap();
            let msg = if key == "message" {
                &mut update[key]
            } else {
                &mut update[key]["message"]
            };
            msg["chat"] = json!({"id":7,"type":"group"});
            inner.handle(&update, 0).unwrap();
        }
        assert!(fake.events.try_recv().is_err());
        inner.handle(&text, 0).unwrap();
        inner.handle(&callback, 0).unwrap();
        assert_eq!(
            fake.events.try_recv().unwrap(),
            (
                "telegram://update".into(),
                json!({"kind":"text","messageId":9,"sentAt":45000,"text":"/status"})
            )
        );
        assert_eq!(
            fake.events.try_recv().unwrap(),
            (
                "telegram://update".into(),
                json!({"kind":"callback","callbackId":"q","messageId":9,"data":"yes"})
            )
        );
        let mut reply = text;
        reply["message"]["reply_to_message"] = json!({"message_id":5});
        inner.handle(&reply, 0).unwrap();
        assert_eq!(fake.events.try_recv().unwrap().1["replyTo"], 5);
    }

    #[test]
    fn load_save_and_disconnect_clear_interrupted_credential_writes() {
        let fake = Fake::new();
        let dir = &fake.connection.dir;
        fs::create_dir_all(dir).unwrap();
        let temp = dir.join(TEMP_CREDENTIALS);
        let legacy = dir.join(generate_token().unwrap());
        let other = dir.join("unrelated.tmp");
        fs::write(&other, b"keep").unwrap();
        let interrupted = || {
            fs::write(&temp, TOKEN).unwrap();
            fs::write(&legacy, TOKEN).unwrap();
        };
        interrupted();
        assert!(load(dir).is_none());
        assert!(!temp.exists() && !legacy.exists());
        fs::write(&temp, TOKEN).unwrap();
        save(dir, &saved()).unwrap();
        assert!(!temp.exists());
        interrupted();
        assert!(load(dir).is_some());
        assert!(!temp.exists() && !legacy.exists());
        interrupted();
        fake.connection.disconnect().unwrap();
        assert!(!temp.exists() && !legacy.exists() && !dir.join(CREDENTIALS).exists());
        assert_eq!(fs::read(&other).unwrap(), b"keep");
        fs::remove_file(other).unwrap();
    }

    #[test]
    fn saved_pairing_requires_new_confirmation_and_never_reloads() {
        let fake = Fake::new();
        let dir = &fake.connection.dir;
        let file = dir.join(CREDENTIALS);
        save(dir, &saved()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(dir.metadata().unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(!fs::read_to_string(&file).unwrap().contains("confirmed"));
        let mut inner = fake.connection.lock();
        inner.saved = load(dir);
        fs::write(&file, b"{").unwrap();
        assert!(load(dir).is_none());
        assert!(!inner.status().operator_confirmed);
        assert_eq!(inner.confirm_operator(8).err(), Some("pairing_mismatch"));
        assert!(inner.confirm_operator(7).unwrap().operator_confirmed);
        assert!(!json!(inner.status()).to_string().contains(TOKEN));
    }

    #[test]
    fn offsets_only_advance_after_handling() {
        let mut inner = Inner::new(Box::new(|name, _| {
            if name == "telegram://update" {
                Err("internal")
            } else {
                Ok(())
            }
        }));
        inner.saved = Some(saved());
        assert!(inner
            .batch(&json!([{"update_id":5},message(7,"text")]))
            .is_err());
        assert_eq!(inner.offset, 6);
    }

    #[test]
    fn poll_accepts_smaller_ids_and_resets_offset_only_after_empty_success() {
        let fake = Fake::new();
        let c = &fake.connection;
        c.start(&mut c.lock(), saved(), "online");
        fake.status("online");
        let (req, body) = fake.request("getUpdates");
        assert_eq!(body["limit"], 20);
        respond(req, 200, json!({"ok":true,"result":[{"update_id":900}]}));
        let (req, body) = fake.request("getUpdates");
        assert_eq!(body["offset"], 901);
        respond(req, 200, json!({"ok":true,"result":[message(7,"smaller")]}));
        let (req, body) = fake.request("getUpdates");
        assert_eq!(fake.events.try_recv().unwrap().1["text"], "smaller");
        assert_eq!(body["offset"], 12);
        let before = Instant::now();
        respond(req, 429, json!({"parameters":{"retry_after":3}}));
        fake.status("offline");
        let (req, body) = fake.request("getUpdates");
        assert!(before.elapsed() >= c.api.second * 3);
        assert_eq!(body["offset"], 12);
        respond(req, 200, json!({"ok":true,"result":[]}));
        fake.status("online");
        assert_eq!(fake.request("getUpdates").1["offset"], 0);
    }

    #[test]
    fn poll_honors_retry_after_beyond_network_backoff_limit() {
        let mut fake = Fake::new();
        Arc::get_mut(&mut fake.connection).unwrap().api.second = Duration::from_micros(500);
        let c = &fake.connection;
        c.start(&mut c.lock(), saved(), "online");
        fake.status("online");
        let req = fake.request("getUpdates").0;
        let before = Instant::now();
        respond(req, 429, json!({"parameters":{"retry_after":300}}));
        fake.status("offline");
        let (next, _) = fake.request("getUpdates");
        assert!(before.elapsed() >= c.api.second * 300);
        c.disconnect().unwrap();
        respond(next, 200, json!({"ok":true,"result":[]}));
    }

    #[test]
    fn poll_backoff_recovery_and_fatal_errors() {
        for (code, error) in [(401, "unauthorized"), (409, "conflict")] {
            let fake = Fake::new();
            let c = &fake.connection;
            c.start(&mut c.lock(), saved(), "connecting");
            fake.status("connecting");
            for _ in 0..2 {
                let (req, _) = fake.request("getUpdates");
                respond(req, 503, json!({"description":TOKEN}));
            }
            fake.status("offline");
            let (req, _) = fake.request("getUpdates");
            respond(req, 200, json!({"ok":true,"result":[message(7,"ok")]}));
            fake.status("online");
            let (req, body) = fake.request("getUpdates");
            assert_eq!(fake.events.try_recv().unwrap().0, "telegram://update");
            assert_eq!(
                body["allowed_updates"],
                json!(["message", "callback_query"])
            );
            assert_eq!(body["offset"], 12);
            assert_eq!(body["timeout"], POLL_SECONDS);
            respond(req, code, json!({"description":TOKEN}));
            assert_eq!(fake.status("error")["error"], error);
            assert!(c.lock().poll.is_none());
            assert_eq!(c.lock().begin_pairing(0).err(), Some(error));
            assert!(c.lock().pairing.is_none());
            assert!(fake
                .server
                .recv_timeout(Duration::from_millis(30))
                .unwrap()
                .is_none());
        }
    }

    #[test]
    fn verify_before_saving_and_keep_only_same_bot_pairing() {
        let fake = Fake::new();
        let c = &fake.connection;
        let attempt = fake.connect(TOKEN);
        respond(fake.request("getMe").0, 401, json!({"description":TOKEN}));
        assert_eq!(block_on(attempt).unwrap().err(), Some("invalid_token"));
        assert!(!c.dir.join(CREDENTIALS).exists());
        fake.status("connecting");
        fake.status("off");
        fake.online();
        assert!(c.lock().confirm_operator(7).unwrap().operator_confirmed);
        let mut pending_polls = Vec::new();
        for (token, id, paired) in [(TOKEN, 123, true), ("456:new_bot", 456, false)] {
            let attempt = fake.connect(token);
            me(fake.request("getMe").0, id);
            let status = block_on(attempt).unwrap().unwrap();
            assert_eq!(status.paired.is_some(), paired);
            assert_eq!(status.operator_confirmed, paired);
            assert_eq!(load(&c.dir).unwrap().paired.is_some(), paired);
            assert!(!json!(status).to_string().contains(token));
            // 保留未回應的請求，避免第一輪重送 getUpdates 搶在下一個 getMe 前面。
            pending_polls.push(fake.request("getUpdates").0);
        }
        let generation = c.lock().generation;
        let before = Instant::now();
        c.disconnect().unwrap();
        assert!(before.elapsed() < Duration::from_secs(1));
        assert_ne!(c.lock().generation, generation);
        for pending in pending_polls {
            respond(pending, 200, json!({"ok":true,"result":[]}));
        }
        assert_eq!(c.lock().phase, "off");
        assert!(!c.dir.join(CREDENTIALS).exists());
    }

    #[test]
    fn disconnect_invalidates_pending_validation_poll_and_send() {
        let fake = Fake::new();
        let c = &fake.connection;
        c.start(&mut c.lock(), saved(), "online");
        fake.status("online");
        let poll = fake.request("getUpdates").0;
        let attempt = fake.connect(TOKEN);
        let get_me = fake.request("getMe").0;
        let send = fake.outgoing("sendMessage");
        let pending = fake.request("sendMessage").0;
        // 刻意讓 disconnect 無法 abort 這一輪，確定晚到的結果真的通過世代檢查才被丟棄。
        let old_poll = c.lock().poll.take().unwrap();
        c.disconnect().unwrap();
        fake.status("off");
        respond(poll, 200, json!({"ok":true,"result":[message(7,"late")]}));
        block_on(old_poll).unwrap();
        assert_eq!(c.lock().offset, 0);
        me(get_me, 123);
        respond(pending, 401, json!({}));
        assert_eq!(block_on(attempt).unwrap().err(), Some("network"));
        assert_eq!(block_on(send).unwrap().err(), Some("network"));
        assert_eq!(c.lock().phase, "off");
        assert!(!c.dir.join(CREDENTIALS).exists());
        assert!(fake.events.try_recv().is_err());
    }

    #[test]
    fn successful_send_returns_message_id_even_when_poll_goes_offline() {
        let fake = Fake::new();
        let c = &fake.connection;
        c.start(&mut c.lock(), saved(), "online");
        fake.status("online");
        let poll = fake.request("getUpdates").0;
        let sending = fake.outgoing("sendMessage");
        let send = fake.request("sendMessage").0;
        respond(poll, 503, json!({}));
        fake.status("offline");
        respond(send, 200, json!({"ok":true,"result":{"message_id":42}}));
        assert_eq!(block_on(sending).unwrap().unwrap()["message_id"], 42);
        assert_eq!(c.lock().phase, "offline");
    }

    #[test]
    fn unauthorized_send_stops_inflight_poll() {
        let fake = Fake::new();
        let c = &fake.connection;
        c.start(&mut c.lock(), saved(), "online");
        fake.status("online");
        let poll = fake.request("getUpdates").0;
        let sending = fake.outgoing("sendMessage");
        respond(fake.request("sendMessage").0, 401, json!({}));
        assert_eq!(block_on(sending).unwrap().err(), Some("unauthorized"));
        assert_eq!(fake.status("error")["error"], "unauthorized");
        assert!(c.lock().poll.is_none());
        respond(poll, 200, json!({"ok":true,"result":[]}));
        assert!(fake
            .server
            .recv_timeout(c.api.second * 3)
            .unwrap()
            .is_none());
        assert_eq!(c.lock().phase, "error");
    }

    #[test]
    fn stale_recipient_is_rejected_before_queueing() {
        let fake = Fake::new();
        fake.online();
        for method in ["sendMessage", "editMessageText", "answerCallbackQuery"] {
            assert_eq!(
                block_on(fake.connection.outgoing(method, json!({}), 8)).err(),
                Some("pairing_mismatch")
            );
        }
    }

    #[test]
    fn send_and_edit_share_one_per_second_throttle() {
        let fake = Fake::new();
        fake.online();
        let send = fake.outgoing("sendMessage");
        respond(
            fake.request("sendMessage").0,
            200,
            json!({"ok":true,"result":{"message_id":1}}),
        );
        block_on(send).unwrap().unwrap();
        // 用第一則實際出發的時間，避免把 HTTP 往返時間誤扣在間隔外。
        let first = block_on(fake.connection.queue.lock()).unwrap();
        let edit = fake.outgoing("editMessageText");
        let req = fake.request("editMessageText").0;
        assert!(first.elapsed() >= fake.connection.api.second);
        respond(req, 200, json!({"ok":true,"result":true}));
        block_on(edit).unwrap().unwrap();
    }

    #[test]
    fn disconnect_releases_queue_before_expired_delivery_retries() {
        let mut fake = Fake::new();
        Arc::get_mut(&mut fake.connection).unwrap().api.second = Duration::from_millis(30);
        fake.online();
        let sending = fake.outgoing("sendMessage");
        respond(
            fake.request("sendMessage").0,
            429,
            json!({"parameters":{"retry_after":30}}),
        );
        std::thread::sleep(fake.connection.api.second * 2);
        assert!(!sending.inner().is_finished());
        let before = Instant::now();
        fake.connection.disconnect().unwrap();
        assert_eq!(block_on(sending).unwrap().err(), Some("network"));
        assert!(before.elapsed() < fake.connection.api.second * 15);
        assert!(fake.connection.queue.try_lock().is_ok());
    }

    #[test]
    fn send_edit_queue_retries_and_answers_bypass_it() {
        let fake = Fake::new();
        assert_eq!(
            block_on(fake.outgoing("sendMessage")).unwrap().err(),
            Some("network")
        );
        fake.online();
        let first = fake.outgoing("sendMessage");
        let (send, body) = fake.request("sendMessage");
        assert_eq!(body["chat_id"], 7);
        let edit = fake.outgoing("editMessageText");
        let answer = fake.outgoing("answerCallbackQuery");
        respond(
            fake.request("answerCallbackQuery").0,
            200,
            json!({"ok":true,"result":true}),
        );
        assert!(block_on(answer).unwrap().is_ok());
        let start = Instant::now();
        respond(send, 429, json!({"parameters":{"retry_after":2}}));
        let (retry, body2) = fake.request("sendMessage");
        assert!(start.elapsed() >= fake.connection.api.second * 2);
        assert_eq!(body, body2);
        respond(retry, 200, json!({"ok":true,"result":{"message_id":99}}));
        assert_eq!(block_on(first).unwrap().unwrap()["message_id"], 99);
        respond(
            fake.request("editMessageText").0,
            400,
            json!({"description":"Bad Request: message is not modified"}),
        );
        assert!(block_on(edit).unwrap().is_ok());
        let last = fake.outgoing("sendMessage");
        respond(
            fake.request("sendMessage").0,
            429,
            json!({"parameters":{"retry_after":999}}),
        );
        assert_eq!(block_on(last).unwrap().err(), Some("network"));
    }

    #[test]
    fn plain_text_utf16_button_bytes_and_keyboard_removal() {
        let button = |data: &str| TelegramButton {
            label: "ok".into(),
            data: data.into(),
        };
        let body = message_body("🦀".repeat(2048), vec![button(&"🦀".repeat(16))], None).unwrap();
        assert!(body.get("parse_mode").is_none());
        assert_eq!(body["link_preview_options"]["is_disabled"], true);
        let edit = message_body("done".into(), vec![], Some(44)).unwrap();
        assert_eq!(edit["reply_markup"], json!({"inline_keyboard":[]}));
        for text in ["".to_owned(), "🦀".repeat(2049)] {
            assert_eq!(message_body(text, vec![], None).err(), Some("rejected"));
        }
        for data in ["".to_owned(), "🦀".repeat(17)] {
            assert_eq!(
                message_body("ok".into(), vec![button(&data)], None).err(),
                Some("rejected")
            );
        }
    }
}
