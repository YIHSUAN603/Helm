// PTY 管理：每個 session 一條 PTY。
// 設計為多 session（id -> PtySession 的 map），Phase 1 可直接沿用。
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::ctl::CtlState;

/// 每條 PTY 最多接受 4 MiB 尚未寫完的輸入（含正在寫的那一批），容納大段貼上。
const INPUT_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct InputQueue {
    bytes: Vec<u8>,
    pending: usize,
    stopped: bool,
    error: Option<String>,
}

/// 同步指令只負責依序入列。每條 PTY 只有一個寫入者，且寫入時不持有任何鎖。
struct PtyWriter {
    queue: Arc<(Mutex<InputQueue>, Condvar)>,
    // macOS 的 portable-pty writer 在 drop 時會送換行和 EOT。即使寫入失敗，也要
    // 把它留在執行緒的回傳值裡，等子行程結束才跟著 session 釋放。
    _worker: std::thread::JoinHandle<Box<dyn Write + Send>>,
}

impl PtyWriter {
    fn start(mut writer: Box<dyn Write + Send>) -> Self {
        let queue = Arc::new((Mutex::new(InputQueue::default()), Condvar::new()));
        let worker_queue = Arc::clone(&queue);
        let worker = std::thread::spawn(move || {
            let (lock, ready) = &*worker_queue;
            let mut input = lock.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                while input.bytes.is_empty() && !input.stopped {
                    input = ready.wait(input).unwrap_or_else(|e| e.into_inner());
                }
                if input.stopped {
                    break;
                }
                let bytes = std::mem::take(&mut input.bytes);
                drop(input);
                let result = writer.write_all(&bytes).and_then(|()| writer.flush());
                input = lock.lock().unwrap_or_else(|e| e.into_inner());
                input.pending -= bytes.len();
                if let Err(e) = result {
                    input.error = Some(format!("write failed: {e}"));
                    input.bytes = Vec::new();
                    break;
                }
            }
            writer
        });
        Self {
            queue,
            _worker: worker,
        }
    }

    fn enqueue(&self, data: &[u8]) -> Result<(), String> {
        let (lock, ready) = &*self.queue;
        let mut input = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(error) = &input.error {
            return Err(error.clone());
        }
        if input.stopped {
            return Err("pty writer stopped".into());
        }
        if data.len() > INPUT_LIMIT - input.pending {
            return Err("pty input queue full".into());
        }
        input.pending += data.len();
        input.bytes.extend_from_slice(data);
        ready.notify_one();
        Ok(())
    }

    fn stop(&self) {
        let (lock, ready) = &*self.queue;
        lock.lock().unwrap_or_else(|e| e.into_inner()).stopped = true;
        ready.notify_one();
    }
}

impl Drop for PtyWriter {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Linux 的 master 寫入端。緩衝區滿時不能停在 write(2)：核心關閉最後一個 slave 時，
/// 先喚醒寫入者才把開啟計數歸零，寫入者可能因此又睡回去，執行緒與 fd 就永遠留著。
/// 改在 poll 等待，slave 關閉後一定會回報 POLLHUP。
#[cfg(target_os = "linux")]
struct PollingWriter(std::fs::File);

#[cfg(target_os = "linux")]
impl Write for PollingWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        use std::os::fd::AsRawFd;
        let mut fd = libc::pollfd {
            fd: self.0.as_raw_fd(),
            events: libc::POLLOUT,
            revents: 0,
        };
        // SAFETY: fd 是一個有效的 pollfd，呼叫期間 self.0 持有該檔案描述符。
        if unsafe { libc::poll(&mut fd, 1, -1) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
        if fd.revents & libc::POLLOUT == 0 || fd.revents & libc::POLLHUP != 0 {
            return Err(std::io::ErrorKind::BrokenPipe.into());
        }
        // 只要還有空間，核心就會整塊收下一頁以內的資料，不會阻塞。
        // shortcut: 核心配置緩衝區失敗（記憶體極度不足）時仍可能阻塞；O_NONBLOCK 會連
        // 讀取端一起改到，真的遇到時再讓兩端都處理 WouldBlock。
        self.0.write(&data[..data.len().min(1024)])
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn pty_master_writer(master: &dyn MasterPty) -> Result<Box<dyn Write + Send>, String> {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::BorrowedFd;
        let fd = master.as_raw_fd().ok_or("take writer failed: no fd")?;
        // SAFETY: fd 屬於 master，複製期間 master 仍被借用。
        let fd = unsafe { BorrowedFd::borrow_raw(fd) }
            .try_clone_to_owned()
            .map_err(|e| format!("take writer failed: {e}"))?;
        Ok(Box::new(PollingWriter(fd.into())))
    }
    #[cfg(not(target_os = "linux"))]
    master
        .take_writer()
        .map_err(|e| format!("take writer failed: {e}"))
}

/// 單一 PTY session 在 Rust 端持有的資源。
struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer: PtyWriter,
    // 保留 child 以便日後查詢或終止。
    child: Box<dyn portable_pty::Child + Send + Sync>,
    // 這條 PTY 的 HELM_CTL_TOKEN（沒有啟用 helm-ctl 時為 None）；pty_kill 時用來
    // 註銷，見 CtlState::unregister_if。
    ctl_token: Option<String>,
    // 這條 PTY 的 HELM_EVENT_TOKEN（hook server 沒起來時為 None）；註銷時機同上。
    hook_token: Option<String>,
}

/// session id → PTY 的登記表，另外替每次 spawn 編一個 generation（全域遞增、
/// 永不重複）。
///
/// 為什麼需要 generation：前端會用同一個 id 重新 spawn（Terminal 的 effect 依賴
/// cwd/shell/launchCommand 變動、StrictMode 的 mount→unmount→mount），舊 PTY 的
/// 讀取執行緒稍後才收到 EOF。只用 id 判斷的話，舊執行緒結束時會把**新**的 session
/// 從表裡移除（之後 pty_write 全部回 "no pty session"），還會替新 session emit
/// `pty://exit/<id>`——新掛上的 Terminal 已在聽這個事件，於是印出
/// "[process exited]"，以為新 PTY 死了。讀取執行緒帶著自己的 generation，只處理
/// 屬於自己的那一筆。
///
/// 泛型 S 只為了讓這份判斷能脫離真正的 PTY 做單元測試。
pub(crate) struct Registry<S> {
    /// id → (generation, session)。
    sessions: HashMap<String, (u64, S)>,
    /// id → 最近一次 spawn 的 generation。被 pty_kill 移出 sessions 之後仍保留，
    /// 讓被 kill 的那一代的讀取執行緒照舊 emit exit（前端行為不變）；由那一代的
    /// 讀取執行緒結束時移除，所以不會無限累積。
    pub(crate) latest: HashMap<String, u64>,
    next_generation: u64,
}

impl<S> Default for Registry<S> {
    fn default() -> Self {
        Self {
            sessions: HashMap::new(),
            latest: HashMap::new(),
            next_generation: 0,
        }
    }
}

/// 讀取執行緒結束時該做的事。
#[derive(Debug, PartialEq)]
pub(crate) struct ReaderExit<S> {
    /// 仍在表裡、屬於這一代的 session：交給呼叫端回收。
    pub(crate) reap: Option<S>,
    /// 是否 emit `pty://exit/<id>`：只有這一代仍是該 id 最新的一代時才 emit。
    pub(crate) emit_exit: bool,
}

impl<S> Registry<S> {
    /// 登記新 session，回傳它的 generation 與被取代的舊 session（若有）。
    /// 舊 session 必須由呼叫端回收，否則舊 shell 會變成沒人管的孤兒行程。
    pub(crate) fn insert(&mut self, id: &str, session: S) -> (u64, Option<S>) {
        self.next_generation += 1;
        let generation = self.next_generation;
        self.latest.insert(id.to_string(), generation);
        let replaced = self
            .sessions
            .insert(id.to_string(), (generation, session))
            .map(|(_, old)| old);
        (generation, replaced)
    }

    pub(crate) fn get(&self, id: &str) -> Option<&S> {
        self.sessions.get(id).map(|(_, s)| s)
    }

    #[cfg(windows)]
    fn get_generation_mut(&mut self, id: &str, generation: u64) -> Option<&mut S> {
        self.sessions
            .get_mut(id)
            .filter(|(registered, _)| *registered == generation)
            .map(|(_, session)| session)
    }

    /// pty_kill：移出表外，但保留 latest，讓這一代的讀取執行緒仍會 emit exit。
    pub(crate) fn remove(&mut self, id: &str) -> Option<S> {
        self.sessions.remove(id).map(|(_, s)| s)
    }

    /// 第 `generation` 代的讀取執行緒結束，且送出 exit 前不必再等待。
    pub(crate) fn on_reader_exit(&mut self, id: &str, generation: u64) -> ReaderExit<S> {
        ReaderExit {
            reap: self.take_generation(id, generation),
            emit_exit: self.finish_latest(id, generation),
        }
    }

    /// 只把屬於這一代、仍在表裡的 session 取出回收；latest 不動。
    fn take_generation(&mut self, id: &str, generation: u64) -> Option<S> {
        match self.sessions.get(id) {
            Some((g, _)) if *g == generation => self.sessions.remove(id).map(|(_, s)| s),
            _ => None,
        }
    }

    /// 這一代是否仍是該 id 最新的一代（該不該 emit exit）；是的話順便移除 latest。
    /// 送出前要等待（例如等結束碼）的呼叫端必須等完才呼叫，否則等待期間重新 spawn
    /// 又結束的下一代會讓舊的一代誤送。
    fn finish_latest(&mut self, id: &str, generation: u64) -> bool {
        let latest = self.latest.get(id) == Some(&generation);
        if latest {
            self.latest.remove(id);
        }
        latest
    }
}

/// 全域 PTY 管理器，作為 Tauri managed state。
#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<Registry<PtySession>>,
}

/// 取得登記表的鎖；容忍 poisoning（持鎖執行緒 panic 不該永久癱瘓所有 PTY 指令，
/// 每個方法都在單次持鎖內完成，沒有跨呼叫的不變量會被打斷）。
fn lock_sessions(sessions: &Mutex<Registry<PtySession>>) -> MutexGuard<'_, Registry<PtySession>> {
    sessions.lock().unwrap_or_else(|e| e.into_inner())
}

/// 終止並回收子行程（kill 後 wait 避免殭屍；已結束的 child kill 失敗無害）。
fn reap(mut session: PtySession) {
    // 不等寫入執行緒：先讓子行程關掉 slave，阻塞中的寫入才能返回。
    // Windows 還要釋放 master 關閉 ConPTY，讀取執行緒此時仍可排空輸出。
    session.writer.stop();
    let _ = session.child.kill();
    let _ = session.child.wait();
}

/// portable-pty 的 kill 會等候 SIGHUP 生效，不能在 Tauri 主執行緒執行。
fn reap_in_background(session: PtySession) {
    std::thread::spawn(move || reap(session));
}

/// 讀到 EOF 之後取得子行程自己的結束碼。EOF 常比行程真正結束早一點點，所以最多等
/// 500ms；還沒結束（例如讀取錯誤、前端斷線）回 None，由呼叫端 kill。
fn natural_exit_code(child: &mut (dyn portable_pty::Child + Send + Sync)) -> Option<u32> {
    for _ in 0..50 {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status.exit_code());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    None
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PtyProgram {
    LazyGit,
}

#[derive(Deserialize)]
pub struct SpawnOptions {
    pub id: String,
    pub cols: u16,
    pub rows: u16,
    /// 啟動的 shell / 指令；None 則用使用者預設 shell。
    pub shell: Option<String>,
    pub program: Option<PtyProgram>,
    /// 工作目錄；None 則用使用者 home。
    pub cwd: Option<String>,
    /// Workspace recipe 帶來的額外環境變數（見 workspaceGroups.ts）。
    /// Helm 自己的變數不可被覆寫 —— 前端已濾過一次，這裡再濾一次，
    /// 因為 hook 路由的正確性不該只靠呼叫端自律。
    #[serde(default)]
    pub env: Option<std::collections::HashMap<String, String>>,
    /// 是否為這條 PTY 啟用 helm-ctl（設定裡的總開關）；缺省視為 true。false 時
    /// 不產生 token、不注入 HELM_CTL_TOKEN、不前置 PATH（契約 §11.1）。
    #[serde(default)]
    pub ctl: Option<bool>,
    /// 這條 PTY 是否屬於一個 session（注入 HELM_SESSION_ID，hook server 起來時再注入
    /// HELM_EVENT_PORT／HELM_EVENT_TOKEN 並登記 hook token）；缺省視為 true。
    /// false 給不在 session 列表裡的附屬終端機（ACP 窗格的終端機抽屜）：hook 事件
    /// 沒有 session 可以對回，所以不注入也不登記，並移除從 Helm 自己環境繼承來的
    /// 同名變數。已安裝的 hook 轉發腳本缺 HELM_EVENT_PORT 時直接略過。
    #[serde(default)]
    pub hooks: Option<bool>,
}

/// 一條 PTY 要接上哪些 Helm 整合（純判斷，給單元測試用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Integrations {
    /// 注入 HELM_SESSION_ID。false 時另外移除繼承來的 Helm 變數。
    pub(crate) session_id: bool,
    /// 產生並登記這條 PTY 的 hook token（HELM_EVENT_TOKEN）。
    pub(crate) hook_token: bool,
    /// 產生並登記 helm-ctl token（HELM_CTL_TOKEN），並把 helm-ctl 目錄前置到 PATH。
    pub(crate) ctl: bool,
    /// 注入 HELM_EVENT_PORT：hook 轉發與 helm-ctl CLI 都靠它連線。
    pub(crate) event_port: bool,
}

/// `utility` = 指定了 program（LazyGit 等工具程式）；`hooks`／`ctl` 是前端的選項；
/// `hook_port` 為 0 代表 hook server 沒起來（沒有 listener，token 給了也沒用）。
pub(crate) fn plan_integrations(
    utility: bool,
    hooks: bool,
    ctl: bool,
    hook_port: u16,
) -> Integrations {
    let served = hook_port > 0;
    let session_id = !utility && hooks;
    let hook_token = session_id && served;
    let ctl = !utility && ctl && served;
    Integrations {
        session_id,
        hook_token,
        ctl,
        event_port: hook_token || ctl,
    }
}

/// 從 Helm 自己環境繼承來、不屬於 session 的 PTY 必須移除的變數（同 acp.rs 的
/// INHERITED_HELM_KEYS）：Helm 從 Helm 終端機啟動（開發時）會繼承外層 PTY 的值，
/// 留著會把 hook 事件送到外層 session，或讓 helm-ctl 冒用外層的身分。
const INHERITED_HELM_KEYS: [&str; 4] = [
    "HELM_SESSION_ID",
    "HELM_EVENT_PORT",
    "HELM_EVENT_TOKEN",
    "HELM_CTL_TOKEN",
];

fn strip_inherited_helm_env(cmd: &mut CommandBuilder) {
    for key in INHERITED_HELM_KEYS {
        cmd.env_remove(key);
    }
}

/// PTY 環境變數中屬於 Helm 自己、recipe 不得覆寫的 key。
/// 與前端 RESERVED_ENV_KEYS 對應，兩邊都擋。
/// PATH 刻意不在其中：helm-ctl 的目錄是「前置」上去的，使用者仍可自己調整 PATH。
const RESERVED_ENV_KEYS: [&str; 5] = [
    "HELM_SESSION_ID",
    "HELM_EVENT_PORT",
    "HELM_EVENT_TOKEN",
    "HELM_CTL_TOKEN",
    "TERM",
];

/// key 是否為 Helm 保留。Windows 的環境變數區塊不分大小寫，故該平台以
/// 不分大小寫比對 —— 否則 `helm_session_id` 會繞過檢查再覆蓋掉真正的那個。
pub(crate) fn is_reserved_env_key(key: &str) -> bool {
    if cfg!(windows) {
        RESERVED_ENV_KEYS
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key))
    } else {
        RESERVED_ENV_KEYS.contains(&key)
    }
}

/// 環境變數 key 的合法字元集（與前端 isValidEnvKey 相同）。
/// 帶 `=` 或空白的 key 在任何 shell 都無法 export，擋在這裡而不是讓它
/// 在子行程裡無聲失敗。
pub(crate) fn is_valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 把 helm-ctl 所在目錄前置到命令的 PATH。必須在 recipe env 套用之後呼叫：recipe
/// 改了 PATH 時讀到的是改過的值，helm-ctl 仍排在最前面。
///
/// Windows 的環境變數 key 不分大小寫（實際名稱通常是 `Path`）。CommandBuilder 在
/// Windows 上以小寫 key 存放環境變數，所以 get_env("PATH") 讀得到 `Path`、recipe
/// 寫的 `path`，env("PATH") 也會取代同一筆，不會在環境區塊裡留下兩個 PATH。
fn prepend_ctl_dir_to_path(cmd: &mut CommandBuilder, dir: &Path) {
    if let Some(path) = crate::ctl::prepend_path(cmd.get_env("PATH"), dir) {
        cmd.env("PATH", path);
    }
}

fn find_on_path(exe: &str) -> bool {
    let Ok(path) = std::env::var("PATH") else {
        return false;
    };
    std::env::split_paths(&path).any(|dir| dir.join(exe).is_file())
}

fn lazygit_on_path(path: &std::ffi::OsStr) -> Option<PathBuf> {
    let exe = if cfg!(windows) {
        "lazygit.exe"
    } else {
        "lazygit"
    };
    // Pass an absolute executable to portable-pty. Its Unix lookup checks
    // the working directory first, which is the repository being reviewed.
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(exe))
        .find(|candidate| {
            candidate.metadata().is_ok_and(|metadata| {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
                }
                #[cfg(not(unix))]
                metadata.is_file()
            })
        })
}

/// 預設 shell（程式 + 參數）。解析順序：HELM_SHELL → SHELL → 平台預設。
/// Windows 平台預設：pwsh（PowerShell 7）優先，否則 Windows PowerShell，
/// 並帶 -NoLogo 隱藏版權橫幅；Unix 預設 /bin/zsh。
pub(crate) fn default_shell_command() -> (String, Vec<String>) {
    for var in ["HELM_SHELL", "SHELL"] {
        if let Ok(shell) = std::env::var(var) {
            if !shell.is_empty() {
                return (shell, vec![]);
            }
        }
    }
    if cfg!(windows) {
        let ps = if find_on_path("pwsh.exe") {
            "pwsh.exe"
        } else {
            "powershell.exe"
        };
        return (ps.to_string(), vec!["-NoLogo".to_string()]);
    }
    ("/bin/zsh".to_string(), vec![])
}

/// 未滿一批時，兩次送出的最短間隔。
const OUTPUT_BATCH_WINDOW: Duration = Duration::from_millis(8);
/// 合併的上限。Tauri 對 1024 bytes 以上的訊息改走非同步 fetch，最後一批可能比
/// exit 事件晚到；前端每則訊息也只解析最後 200 行。兩者都要求單批保持小。
const OUTPUT_BATCH_MAX: usize = 1023;

/// 合併 PTY 輸出再送。macOS 的 PTY 一次常只讀得到幾十 bytes，而每則 Channel
/// 訊息都是一次 webview eval，逐塊送會在大量輸出時產生數十萬次 eval。
/// 安靜之後的第一塊立刻送出，打字回顯不會變慢；本來就超過上限的一塊原樣送出。
/// 讀取端結束且佇列送完，或 `send` 回 false（webview 已不在）時返回。
fn forward_output(rx: &Receiver<Vec<u8>>, mut send: impl FnMut(Vec<u8>) -> bool) {
    let mut last_sent: Option<Instant> = None;
    // 裝不進上一批的那一塊。
    let mut carried: Option<Vec<u8>> = None;
    while let Some(mut batch) = carried.take().or_else(|| rx.recv().ok()) {
        if let Some(deadline) = last_sent.map(|at| at + OUTPUT_BATCH_WINDOW) {
            while batch.len() < OUTPUT_BATCH_MAX {
                let left = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(left) {
                    Ok(chunk) if batch.len() + chunk.len() <= OUTPUT_BATCH_MAX => {
                        batch.extend_from_slice(&chunk)
                    }
                    Ok(chunk) => {
                        carried = Some(chunk);
                        break;
                    }
                    Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
                }
            }
        }
        if !send(batch) {
            return;
        }
        last_sent = Some(Instant::now());
    }
}

/// 建立一條新的 PTY 並啟動 shell，同時開一條讀取執行緒把輸出串流到前端。
/// Output goes through the invoke Channel as raw bytes (no base64, no JSON,
/// ordered delivery); only the once-per-lifetime exit stays on an event
/// (`pty://exit/<id>`).
#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyManager>,
    options: SpawnOptions,
    on_output: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let utility = options.program.is_some();
    let mut cmd = match options.program {
        Some(PtyProgram::LazyGit) => {
            let cwd = options
                .cwd
                .as_deref()
                .ok_or_else(|| "LazyGit worktree folder is unavailable".to_string())?;
            crate::git::selected_root(cwd)?;
            let path = crate::acp::login_path()
                .or_else(|| std::env::var_os("PATH"))
                .unwrap_or_default();
            let executable = lazygit_on_path(&path).ok_or("lazygit_not_found")?;
            let mut cmd = CommandBuilder::new(executable);
            cmd.env("PATH", path);
            // portable-pty falls back to home if cwd disappears just before
            // spawn. An explicit path keeps LazyGit bound to the selected worktree.
            cmd.args(["--path", cwd]);
            for key in [
                "GIT_DIR",
                "GIT_COMMON_DIR",
                "GIT_OBJECT_DIRECTORY",
                "GIT_ALTERNATE_OBJECT_DIRECTORIES",
                "GIT_WORK_TREE",
                "GIT_INDEX_FILE",
                "HELM_SESSION_ID",
                "HELM_EVENT_PORT",
                "HELM_EVENT_TOKEN",
                "HELM_CTL_TOKEN",
            ] {
                cmd.env_remove(key);
            }
            cmd
        }
        None => {
            let (program, args) = match options.shell {
                Some(shell) => (shell, vec![]),
                None => default_shell_command(),
            };
            let mut cmd = CommandBuilder::new(program);
            cmd.args(&args);
            cmd
        }
    };
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: options.rows.max(1),
            cols: options.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("openpty failed: {e}"))?;

    let hook_server = app.state::<crate::hookserver::HookServer>();
    let hook_port = hook_server.port();
    let integrations = plan_integrations(
        utility,
        options.hooks.unwrap_or(true),
        options.ctl.unwrap_or(true),
        hook_port,
    );
    // 不屬於 session 的 PTY：先移除繼承來的 Helm 變數，之後要注入的（helm-ctl）
    // 才寫上去。必須在任何 cmd.env 之前，env_remove 會蓋掉先前寫入的值。
    if !integrations.session_id {
        strip_inherited_helm_env(&mut cmd);
    }

    // Workspace recipe 的環境變數先套用，Helm 自己的隨後覆蓋上去。
    // 保留 key 已在上面濾掉，此處的順序是第二道保險：即使濾網有漏，
    // 後寫的 HELM_SESSION_ID / HELM_EVENT_TOKEN / TERM 仍然贏。
    if let Some(env) = options.env.as_ref().filter(|_| !utility) {
        for (key, value) in env {
            if is_valid_env_key(key) && !is_reserved_env_key(key) {
                cmd.env(key, value);
            }
        }
    }
    cmd.env("TERM", "xterm-256color");
    // Agent hook 整合：CLI spawn 的 hook 程序繼承這些變數，把事件對回本 session
    // （見 hookserver.rs）。port = 0 代表 hook server 沒起來，不注入。
    // HELM_EVENT_TOKEN 每條 PTY 一組，server 由它反查 session——不是 HELM_SESSION_ID，
    // 那只是給轉發腳本帶在 query 的舊欄位。拿不到亂數時不注入 token（這條 PTY 的
    // hook 轉發會被丟棄），PTY 照常開啟。token 在子行程成功啟動後才登記。
    if integrations.session_id {
        cmd.env("HELM_SESSION_ID", &options.id);
    }
    let hook_tokens = hook_server.tokens().clone();
    let hook_token = if integrations.hook_token {
        crate::hookserver::generate_token().ok()
    } else {
        None
    };
    if integrations.event_port {
        cmd.env("HELM_EVENT_PORT", hook_port.to_string());
    }
    if let Some(token) = &hook_token {
        cmd.env("HELM_EVENT_TOKEN", token);
    }
    // helm-ctl：每條 PTY 一組自己的 token，server 由 token 反查呼叫者（見 ctl.rs）。
    // 與 hook 共用 listener，所以 port = 0 時不注入——沒有 server 可連，給了 token
    // 也只是讓 helm-ctl 連線失敗。拿不到亂數時同樣不啟用，而不是讓 PTY 開不起來。
    let ctl = app.state::<CtlState>();
    let ctl_token = if integrations.ctl {
        ctl.register(&options.id).ok()
    } else {
        None
    };
    if let Some(token) = &ctl_token {
        cmd.env("HELM_CTL_TOKEN", token);
        // 只有 Helm 開出來的終端機找得到 helm-ctl：不改安裝器、不寫系統 PATH。
        if let Some(dir) = crate::ctl::sidecar_dir() {
            prepend_ctl_dir_to_path(&mut cmd, &dir);
        }
    }
    // 之後任何一步失敗都要註銷剛登記的 token，免得 map 裡留下沒有 PTY 的 token。
    // hook token 在 spawn 之前還沒登記，unregister_if 對它是 no-op。
    let unregister_on_err = |e: String| {
        if let Some(token) = &ctl_token {
            ctl.unregister_if(&options.id, token);
        }
        if let Some(token) = &hook_token {
            hook_tokens.unregister_if(&options.id, token);
        }
        e
    };
    if let Some(cwd) = &options.cwd {
        cmd.cwd(cwd);
    } else if let Some(home) = dirs_home() {
        cmd.cwd(home);
    }

    // 先取得讀取端 clone，再把 master 收進 session。
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("clone reader failed: {e}"))
        .map_err(unregister_on_err)?;
    let writer = pty_master_writer(pair.master.as_ref()).map_err(unregister_on_err)?;
    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("spawn failed: {e}"))
        .map_err(unregister_on_err)?;
    if let Some(token) = &hook_token {
        hook_tokens.register_token(&options.id, token);
    }

    // 讀取端 slave 已被 spawn 使用；drop 掉本地 slave handle 讓 EOF 能被偵測。
    drop(pair.slave);

    let session = PtySession {
        master: pair.master,
        writer: PtyWriter::start(writer),
        child,
        ctl_token: ctl_token.clone(),
        hook_token: hook_token.clone(),
    };

    let (generation, replaced) = lock_sessions(&state.sessions).insert(&options.id, session);
    // 同一個 id 的舊 PTY 還活著：結束並回收它（鎖外做，回收不得阻塞其他 PTY 指令）。
    // 它的 token 若仍登記著（這次 spawn 沒啟用 helm-ctl，沒有新 token 取代）也一併註銷。
    if let Some(old) = replaced {
        if let Some(token) = &old.ctl_token {
            ctl.unregister_if(&options.id, token);
        }
        if let Some(token) = &old.hook_token {
            hook_tokens.unregister_if(&options.id, token);
        }
        reap_in_background(old);
    }

    // 讀取執行緒只負責讀，另一條執行緒合併後送給前端（見 forward_output）。
    let id = options.id.clone();
    let exit_status = Arc::new(Mutex::new(None::<u32>));
    #[cfg(windows)]
    {
        let app = app.clone();
        let id = id.clone();
        let exit_status = Arc::clone(&exit_status);
        // The ConPTY master keeps its output pipe open after the executable
        // exits. Drop that master while the reader is still draining output.
        std::thread::spawn(move || loop {
            let removed = {
                let manager = app.state::<PtyManager>();
                let mut sessions = lock_sessions(&manager.sessions);
                let Some(session) = sessions.get_generation_mut(&id, generation) else {
                    break;
                };
                if let Ok(Some(status)) = session.child.try_wait() {
                    *exit_status.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(status.exit_code());
                    sessions.remove(&id)
                } else {
                    None
                }
            };
            if removed.is_some() {
                drop(removed);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        });
    }
    std::thread::spawn(move || {
        let exit_event = format!("pty://exit/{id}");
        // 有界佇列：前端送不動時讓讀取端停下來，記憶體不會無限成長。
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 65536];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break, // EOF：子行程結束
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        // 佇列送完才會返回，exit 事件在最後一段輸出之後才送出。只保證 Rust 端的順序：
        // 單次就讀到 1024 bytes 以上時走非同步 fetch，前端仍可能先收到 exit。
        forward_output(&rx, |batch| {
            on_output.send(InvokeResponseBody::Raw(batch)).is_ok()
        });
        // 讀取結束（EOF / 讀取錯誤 / 前端斷線）：從表裡移除並回收子行程，
        // 否則自然結束的 shell 會留下殭屍子行程、fd 洩漏在表裡直到 pty_kill。
        // 只動屬於自己這一代的那筆：pty_kill 先移除、或同一個 id 已重新 spawn 時
        // 這裡拿到 None（見 Registry）。
        let manager = app.state::<PtyManager>();
        let taken = lock_sessions(&manager.sessions).take_generation(&id, generation);
        let mut code = *exit_status.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut session) = taken {
            if code.is_none() {
                code = natural_exit_code(session.child.as_mut());
            }
            if code.is_none() {
                reap(session);
            }
        }
        // PTY 結束後 token 失效。用 unregister_if：同一個 id 若已重新 spawn，
        // map 裡是新 token，這裡不能把它刪掉。
        if let Some(token) = &ctl_token {
            app.state::<CtlState>().unregister_if(&id, token);
        }
        if let Some(token) = &hook_token {
            hook_tokens.unregister_if(&id, token);
        }
        // 已被同一個 id 的新 PTY 取代時不 emit：前端聽的是新 PTY 的 exit。
        // 等結束碼最多花 500ms，這期間可能重新 spawn，所以現在才判斷；持鎖送出，
        // 判斷和 emit 之間就插不進新的 spawn。
        let mut sessions = lock_sessions(&manager.sessions);
        if sessions.finish_latest(&id, generation) {
            let _ = app.emit(&exit_event, code);
        }
    });

    Ok(())
}

/// 成功只代表已依序入列，實際寫入失敗會在後續呼叫回報。
#[tauri::command]
pub fn pty_write(state: State<'_, PtyManager>, id: String, data: String) -> Result<(), String> {
    lock_sessions(&state.sessions)
        .get(&id)
        .ok_or_else(|| format!("no pty session: {id}"))?
        .writer
        .enqueue(data.as_bytes())
}

/// 調整 PTY 視窗大小（前端 fit addon 觸發）。
#[tauri::command]
pub fn pty_resize(
    state: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let sessions = lock_sessions(&state.sessions);
    let session = sessions
        .get(&id)
        .ok_or_else(|| format!("no pty session: {id}"))?;
    session
        .master
        .resize(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("resize failed: {e}"))?;
    Ok(())
}

/// 終止並移除指定 PTY session。
#[tauri::command]
pub fn pty_kill(
    state: State<'_, PtyManager>,
    ctl: State<'_, CtlState>,
    hook: State<'_, crate::hookserver::HookServer>,
    id: String,
) -> Result<(), String> {
    // 鎖外 kill + wait：回收不得阻塞其他 PTY 指令。
    let session = lock_sessions(&state.sessions).remove(&id);
    if let Some(session) = session {
        // 先註銷 token 再回收：被 kill 的 session 不該在結束前的空檔還能呼叫 helm-ctl。
        if let Some(token) = &session.ctl_token {
            ctl.unregister_if(&id, token);
        }
        if let Some(token) = &session.hook_token {
            hook.tokens().unregister_if(&id, token);
        }
        reap_in_background(session);
    }
    Ok(())
}

/// 使用者 home 目錄：Unix 用 HOME，Windows 用 USERPROFILE。
pub(crate) fn dirs_home() -> Option<String> {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use portable_pty::{native_pty_system, PtySize};

    // 連入列、回收或真實 PTY 的 read 卡住都必須讓測試逾時失敗。
    fn with_timeout(test: impl FnOnce() + Send + 'static) {
        let (done, finished) = sync_channel(1);
        std::thread::spawn(move || {
            test();
            done.send(()).unwrap();
        });
        finished.recv_timeout(Duration::from_secs(5)).unwrap();
    }

    struct TestWriter<F>(F);

    impl<F: FnMut(&[u8]) -> std::io::Result<usize>> Write for TestWriter<F> {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            (self.0)(data)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn small_writes_keep_call_order_even_with_short_writes() {
        with_timeout(|| {
            let (tx, rx) = std::sync::mpsc::channel();
            let writer = PtyWriter::start(Box::new(TestWriter(move |bytes: &[u8]| {
                let n = bytes.len().min(7);
                tx.send(bytes[..n].to_vec()).unwrap();
                Ok(n)
            })));
            let mut expected = Vec::new();
            for i in 0..20_000u32 {
                writer.enqueue(&i.to_le_bytes()).unwrap();
                expected.extend_from_slice(&i.to_le_bytes());
            }
            let mut actual = Vec::new();
            while actual.len() < expected.len() {
                actual.extend(rx.recv().unwrap());
            }
            assert_eq!(actual, expected);
        });
    }

    #[test]
    fn draining_input_restores_the_byte_budget() {
        with_timeout(|| {
            let (tx, rx) = sync_channel(1);
            let writer = PtyWriter::start(Box::new(TestWriter(move |bytes: &[u8]| {
                tx.send(bytes.len()).unwrap();
                Ok(bytes.len())
            })));
            writer.enqueue(&vec![b'x'; INPUT_LIMIT]).unwrap();
            assert_eq!(rx.recv().unwrap(), INPUT_LIMIT);

            // 收到通知時 write 可能還沒返回，等寫入執行緒歸還額度再入列。
            let deadline = Instant::now() + Duration::from_secs(5);
            while let Err(error) = writer.enqueue(b"y") {
                assert_eq!(error, "pty input queue full");
                assert!(Instant::now() < deadline, "排空後仍未歸還額度");
                std::thread::sleep(Duration::from_millis(1));
            }
            assert_eq!(rx.recv().unwrap(), 1);
        });
    }

    #[test]
    fn write_failure_rejects_later_input_and_retains_writer_until_teardown() {
        with_timeout(|| {
            let (tx, rx) = sync_channel(1);
            let writer = PtyWriter::start(Box::new(TestWriter(move |_: &[u8]| {
                tx.send(()).unwrap();
                Err(std::io::ErrorKind::BrokenPipe.into())
            })));
            writer.enqueue(b"a").unwrap();
            rx.recv().unwrap();
            while !writer._worker.is_finished() {
                std::thread::sleep(Duration::from_millis(1));
            }
            assert!(writer.enqueue(b"b").is_err());
            assert_eq!(rx.try_recv(), Err(std::sync::mpsc::TryRecvError::Empty));
            drop(writer);
            assert!(rx.recv().is_err());
        });
    }

    #[cfg(unix)]
    #[test]
    fn blocked_pty_write_is_bounded_and_kill_releases_writer() {
        with_timeout(|| {
            let pair = native_pty_system().openpty(PtySize::default()).unwrap();
            let mut cmd = CommandBuilder::new("/bin/sh");
            // 即使測試失敗，子行程也會自己結束。
            cmd.args(["-c", "stty raw -echo && printf ready && exec sleep 10"]);
            let child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().unwrap();
            let mut ready = [0; 5];
            reader.read_exact(&mut ready).unwrap();
            assert_eq!(&ready, b"ready");

            let mut master_writer = pty_master_writer(pair.master.as_ref()).unwrap();
            let (tx, rx) = std::sync::mpsc::channel();
            let writer = PtyWriter::start(Box::new(TestWriter(move |bytes: &[u8]| {
                tx.send(()).unwrap();
                master_writer.write(bytes)
            })));
            let session = PtySession {
                master: pair.master,
                writer,
                child,
                ctl_token: None,
                hook_token: None,
            };
            session
                .writer
                .enqueue(&vec![b'x'; INPUT_LIMIT - 1])
                .unwrap();
            rx.recv().unwrap();
            // 寫入者已取走整批，子行程不讀，仍要能立刻入列剩下的一個 byte。
            session.writer.enqueue(b"y").unwrap();
            assert!(session.writer.enqueue(b"z").is_err());
            reap_in_background(session);
            // 短寫可能會再試，直到 writer 連同 tx 一起釋放。
            while rx.recv().is_ok() {}
        });
    }

    #[cfg(unix)]
    #[test]
    fn large_input_survives_backpressure_in_order() {
        with_timeout(|| {
            let data: Vec<u8> = (0..64 * 1024u32).flat_map(u32::to_le_bytes).collect();
            let pair = native_pty_system().openpty(PtySize::default()).unwrap();
            let mut cmd = CommandBuilder::new("/bin/sh");
            // 先不讀，讓緩衝區塞滿，再原樣送回。
            let script = format!(
                "stty raw -echo && printf ready && sleep 0.3 && exec head -c {}",
                data.len()
            );
            cmd.args(["-c", &script]);
            let mut child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().unwrap();
            let mut ready = [0; 5];
            reader.read_exact(&mut ready).unwrap();

            let writer = PtyWriter::start(pty_master_writer(pair.master.as_ref()).unwrap());
            writer.enqueue(&data).unwrap();
            let mut echoed = vec![0; data.len()];
            reader.read_exact(&mut echoed).unwrap();
            assert!(echoed == data, "內容或順序不符");
            assert_eq!(natural_exit_code(child.as_mut()), Some(0));
        });
    }

    #[cfg(unix)]
    #[test]
    fn natural_exit_releases_blocked_pty_writer_on_session_drop() {
        with_timeout(|| {
            let pair = native_pty_system().openpty(PtySize::default()).unwrap();
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", "stty raw -echo && printf ready && exec sleep 1"]);
            let child = pair.slave.spawn_command(cmd).unwrap();
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().unwrap();
            let mut ready = [0; 5];
            reader.read_exact(&mut ready).unwrap();
            assert_eq!(&ready, b"ready");

            let mut master_writer = pty_master_writer(pair.master.as_ref()).unwrap();
            let (tx, rx) = std::sync::mpsc::channel();
            let writer = PtyWriter::start(Box::new(TestWriter(move |bytes: &[u8]| {
                tx.send(()).unwrap();
                master_writer.write(bytes)
            })));
            let mut session = PtySession {
                master: pair.master,
                writer,
                child,
                ctl_token: None,
                hook_token: None,
            };
            session.writer.enqueue(&vec![b'x'; INPUT_LIMIT]).unwrap();
            rx.recv().unwrap();
            assert!(session.child.try_wait().unwrap().is_none());

            // 比照讀取端，等 EOF 後取得自然結束碼，直接釋放 session，不主動 kill。
            assert_eq!(reader.read(&mut [0]).unwrap(), 0);
            drop(reader);
            assert_eq!(natural_exit_code(session.child.as_mut()), Some(0));
            drop(session);
            // 短寫可能會再試，直到 writer 連同 tx 一起釋放。
            while rx.recv().is_ok() {}
        });
    }

    #[test]
    fn output_is_batched_in_order_without_loss() {
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        let writer = std::thread::spawn(move || {
            for i in 0..20_000u32 {
                tx.send(i.to_le_bytes().to_vec()).unwrap();
            }
        });
        let mut batches: Vec<Vec<u8>> = Vec::new();
        forward_output(&rx, |b| {
            batches.push(b);
            true
        });
        writer.join().unwrap();
        let expected: Vec<u8> = (0..20_000u32).flat_map(u32::to_le_bytes).collect();
        assert_eq!(batches.concat(), expected);
        assert!(batches.len() < 2_000, "{} batches", batches.len());
        assert!(batches.iter().all(|b| b.len() <= OUTPUT_BATCH_MAX));
    }

    // 裝不下的一塊留到下一批、超過上限的一塊原樣送出，最後一塊也不能遺失。
    #[test]
    fn chunks_that_do_not_fit_are_carried_over() {
        let sizes = [1, 1000, 1000, 5000, 10, 1020];
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        let mut expected = Vec::new();
        for (i, size) in sizes.iter().enumerate() {
            let chunk = vec![i as u8; *size];
            expected.extend_from_slice(&chunk);
            tx.send(chunk).unwrap();
        }
        drop(tx);
        let mut batches: Vec<Vec<u8>> = Vec::new();
        forward_output(&rx, |b| {
            batches.push(b);
            true
        });
        assert_eq!(batches.concat(), expected);
        assert!(batches
            .iter()
            .all(|b| b.len() <= OUTPUT_BATCH_MAX || b.len() == 5000));
    }

    // 讀取端還開著、之後也沒有輸出：第一塊必須已經送出，不能等下一塊。
    #[test]
    fn first_chunk_is_sent_without_waiting_for_more() {
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        let (sent_tx, sent_rx) = std::sync::mpsc::channel();
        let sender = std::thread::spawn(move || forward_output(&rx, |b| sent_tx.send(b).is_ok()));
        for chunk in [b"a", b"b"] {
            tx.send(chunk.to_vec()).unwrap();
            assert_eq!(sent_rx.recv_timeout(Duration::from_secs(5)).unwrap(), chunk);
        }
        drop(tx);
        sender.join().unwrap();
    }

    #[test]
    fn forwarding_stops_when_the_webview_is_gone() {
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        tx.send(b"a".to_vec()).unwrap();
        tx.send(b"b".to_vec()).unwrap();
        let mut calls = 0;
        forward_output(&rx, |_| {
            calls += 1;
            false
        });
        assert_eq!(calls, 1);
        drop(rx);
        assert!(tx.send(b"c".to_vec()).is_err());
    }

    // 用真正的 PTY 量合併效果：cargo test pty_flood -- --ignored --nocapture
    #[cfg(unix)]
    #[test]
    #[ignore = "measurement"]
    fn pty_flood_message_count() {
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args(["-c", "seq 1 300000"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let (tx, rx) = sync_channel::<Vec<u8>>(64);
        let started = Instant::now();
        let reads = std::thread::spawn(move || {
            let (mut buf, mut reads, mut raw) = (vec![0u8; 65536], 0, Vec::new());
            while let Ok(n @ 1..) = reader.read(&mut buf) {
                reads += 1;
                raw.extend_from_slice(&buf[..n]);
                tx.send(buf[..n].to_vec()).unwrap();
            }
            (reads, raw)
        });
        let (mut messages, mut sent) = (0, Vec::new());
        forward_output(&rx, |b| {
            messages += 1;
            sent.extend_from_slice(&b);
            true
        });
        child.wait().unwrap();
        let (reads, raw) = reads.join().unwrap();
        println!(
            "{} bytes, {reads} reads, {messages} messages, {:?}",
            sent.len(),
            started.elapsed()
        );
        // 和實際讀到的內容比，不比固定長度：高負載時從 PTY 讀到的總量偶爾會多幾個 byte。
        assert!(sent == raw);
    }

    // 第 1 代在等結束碼時，第 2 代 spawn 又結束：第 1 代不能再 emit，否則前端會
    // 拿它的結束碼 0 關掉執行失敗的窗格。
    #[test]
    fn registry_waiting_generation_stays_silent_after_newer_one_ended() {
        let mut r = Registry::default();
        let (g1, _) = r.insert("a", "pty-1");
        assert_eq!(r.take_generation("a", g1), Some("pty-1"));
        let (g2, replaced) = r.insert("a", "pty-2");
        assert_eq!(replaced, None);
        assert_eq!(r.take_generation("a", g2), Some("pty-2"));
        assert!(r.finish_latest("a", g2));
        assert!(!r.finish_latest("a", g1));
        assert!(r.latest.is_empty());
    }

    // 前端靠結束碼決定要不要自動關閉 worker：互動 shell 跑完 `cmd ; exit` 後，
    // 讀到 EOF 就必須拿得到最後一個指令的結束碼。
    #[cfg(unix)]
    #[test]
    fn shell_exit_code_is_available_after_eof() {
        use std::io::{Read, Write};
        for (command, expected) in [("true ; exit\n", 0), ("(exit 7) ; exit\n", 7)] {
            let pair = native_pty_system()
                .openpty(PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .expect("openpty should succeed");
            let mut child = pair
                .slave
                .spawn_command(CommandBuilder::new("/bin/sh"))
                .expect("shell should spawn");
            drop(pair.slave);
            let mut reader = pair.master.try_clone_reader().expect("reader");
            let mut writer = pty_master_writer(pair.master.as_ref()).expect("writer");
            writer.write_all(command.as_bytes()).expect("write");
            let mut buf = [0u8; 4096];
            while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
            assert_eq!(
                natural_exit_code(child.as_mut()),
                Some(expected),
                "{command}"
            );
        }
    }

    // 平台預設 shell 必須真的能在 PTY 裡啟動（Windows 上驗證 ConPTY + PowerShell）。
    #[test]
    fn default_shell_spawns_in_pty() {
        let (program, args) = default_shell_command();
        let pty = native_pty_system();
        let pair = pty
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("openpty should succeed");
        let mut cmd = CommandBuilder::new(&program);
        cmd.args(&args);
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .unwrap_or_else(|e| panic!("default shell `{program}` should spawn: {e}"));
        let _ = child.kill();
        let _ = child.wait();
    }

    // 一般流程：自然結束 → 回收並 emit。
    #[test]
    fn registry_reader_exit_reaps_and_emits_its_own_generation() {
        let mut r = Registry::default();
        let (g, replaced) = r.insert("a", "pty-1");
        assert_eq!(replaced, None);
        assert_eq!(r.get("a"), Some(&"pty-1"));
        assert_eq!(
            r.on_reader_exit("a", g),
            ReaderExit {
                reap: Some("pty-1"),
                emit_exit: true
            }
        );
        assert_eq!(r.get("a"), None);
        assert!(r.latest.is_empty(), "latest entry is cleaned up");
    }

    // pty_kill 後讀取執行緒才結束：不必再回收，但照舊 emit exit（前端行為不變）。
    #[test]
    fn registry_kill_then_reader_exit_still_emits() {
        let mut r = Registry::default();
        let (g, _) = r.insert("a", "pty-1");
        assert_eq!(r.remove("a"), Some("pty-1"));
        assert_eq!(
            r.on_reader_exit("a", g),
            ReaderExit {
                reap: None,
                emit_exit: true
            }
        );
    }

    // 同一個 id 在舊 PTY 還活著時重新 spawn：舊的交回呼叫端回收；舊讀取執行緒結束時
    // 不能移除新 session，也不能替它 emit exit。新的一代照常運作。
    #[test]
    fn registry_respawn_same_id_isolates_generations() {
        let mut r = Registry::default();
        let (g1, _) = r.insert("a", "pty-1");
        let (g2, replaced) = r.insert("a", "pty-2");
        assert_ne!(g1, g2);
        assert_eq!(
            replaced,
            Some("pty-1"),
            "old session handed back for reaping"
        );
        assert_eq!(
            r.on_reader_exit("a", g1),
            ReaderExit {
                reap: None,
                emit_exit: false
            }
        );
        assert_eq!(r.get("a"), Some(&"pty-2"), "new session survives");
        assert_eq!(
            r.on_reader_exit("a", g2),
            ReaderExit {
                reap: Some("pty-2"),
                emit_exit: true
            }
        );
    }

    // kill 之後立刻用同一個 id 重開（Terminal effect 重跑的實際順序），舊執行緒才結束。
    #[test]
    fn registry_kill_respawn_then_old_reader_exit() {
        let mut r = Registry::default();
        let (g1, _) = r.insert("a", "pty-1");
        assert_eq!(r.remove("a"), Some("pty-1"));
        let (g2, replaced) = r.insert("a", "pty-2");
        assert_eq!(replaced, None);
        assert_eq!(
            r.on_reader_exit("a", g1),
            ReaderExit {
                reap: None,
                emit_exit: false
            }
        );
        assert_eq!(r.get("a"), Some(&"pty-2"));
        // 新的一代自己結束時照常回收並 emit。
        assert!(r.on_reader_exit("a", g2).emit_exit);
    }

    // 其他 id 互不影響。
    #[test]
    fn registry_ids_are_independent() {
        let mut r = Registry::default();
        let (ga, _) = r.insert("a", 1);
        let (gb, _) = r.insert("b", 2);
        assert_eq!(r.on_reader_exit("b", ga).reap, None);
        assert_eq!(r.get("b"), Some(&2));
        assert_eq!(r.on_reader_exit("b", gb).reap, Some(2));
        assert_eq!(r.get("a"), Some(&1));
    }

    // 一般 session：hook 與 helm-ctl 全開（與加入 hooks 選項之前的行為相同）。
    #[test]
    fn integrations_for_a_session_pty() {
        assert_eq!(
            plan_integrations(false, true, true, 4242),
            Integrations {
                session_id: true,
                hook_token: true,
                ctl: true,
                event_port: true
            }
        );
        // 設定關掉 helm-ctl：hook 照常，port 仍給 hook 轉發用。
        assert_eq!(
            plan_integrations(false, true, false, 4242),
            Integrations {
                session_id: true,
                hook_token: true,
                ctl: false,
                event_port: true
            }
        );
    }

    // ACP 抽屜（hooks = false、ctl = false）：不是 session，什麼都不注入。
    #[test]
    fn integrations_for_a_detached_pty_inject_nothing() {
        assert_eq!(
            plan_integrations(false, false, false, 4242),
            Integrations {
                session_id: false,
                hook_token: false,
                ctl: false,
                event_port: false
            }
        );
    }

    // 不屬於 session 但要 helm-ctl：CLI 需要 HELM_EVENT_PORT 才連得上，所以 port 仍注入，
    // 但沒有 HELM_SESSION_ID 與 hook token。
    #[test]
    fn integrations_ctl_without_hooks_still_get_the_port() {
        assert_eq!(
            plan_integrations(false, false, true, 4242),
            Integrations {
                session_id: false,
                hook_token: false,
                ctl: true,
                event_port: true
            }
        );
    }

    // hook server 沒起來（port 0）：只剩 HELM_SESSION_ID；工具程式（LazyGit）一律不注入。
    #[test]
    fn integrations_without_server_or_for_utilities() {
        assert_eq!(
            plan_integrations(false, true, true, 0),
            Integrations {
                session_id: true,
                hook_token: false,
                ctl: false,
                event_port: false
            }
        );
        assert_eq!(
            plan_integrations(true, true, true, 4242),
            Integrations {
                session_id: false,
                hook_token: false,
                ctl: false,
                event_port: false
            }
        );
    }

    // 不屬於 session 的 PTY 會移除繼承來的 Helm 變數；其他變數不受影響。
    #[test]
    fn detached_pty_strips_inherited_helm_env() {
        let mut cmd = CommandBuilder::new("shell");
        for key in INHERITED_HELM_KEYS {
            cmd.env(key, "outer");
        }
        cmd.env("KEEP_ME", "1");
        strip_inherited_helm_env(&mut cmd);
        for key in INHERITED_HELM_KEYS {
            assert_eq!(cmd.get_env(key), None, "{key} should be removed");
        }
        assert_eq!(cmd.get_env("KEEP_ME"), Some(std::ffi::OsStr::new("1")));
        // 移除之後再寫入（helm-ctl 啟用時）仍然有效。
        cmd.env("HELM_CTL_TOKEN", "own");
        assert_eq!(
            cmd.get_env("HELM_CTL_TOKEN"),
            Some(std::ffi::OsStr::new("own"))
        );
    }

    #[test]
    fn home_dir_resolves() {
        assert!(dirs_home().is_some(), "HOME or USERPROFILE should exist");
    }

    #[test]
    fn env_key_validation_matches_shell_rules() {
        assert!(is_valid_env_key("PATH"));
        assert!(is_valid_env_key("_UNDERSCORE_1"));
        assert!(!is_valid_env_key(""), "empty key");
        assert!(!is_valid_env_key("1LEADING_DIGIT"));
        assert!(!is_valid_env_key("HAS SPACE"));
        assert!(!is_valid_env_key("HAS=EQUALS"));
    }

    #[test]
    fn helm_owned_env_keys_are_reserved() {
        assert!(is_reserved_env_key("HELM_SESSION_ID"));
        assert!(is_reserved_env_key("HELM_EVENT_PORT"));
        assert!(is_reserved_env_key("HELM_EVENT_TOKEN"));
        assert!(is_reserved_env_key("HELM_CTL_TOKEN"));
        assert!(is_reserved_env_key("TERM"));
        assert!(!is_reserved_env_key("ANTHROPIC_API_KEY"));
        // PATH 不保留：helm-ctl 目錄是前置上去的，使用者仍可自己調整 PATH。
        assert!(!is_reserved_env_key("PATH"));
        // Windows 環境變數不分大小寫，該平台的小寫拼法同樣要擋下。
        assert_eq!(is_reserved_env_key("helm_session_id"), cfg!(windows));
        assert_eq!(is_reserved_env_key("helm_ctl_token"), cfg!(windows));
    }

    // recipe 改過 PATH 之後再前置：helm-ctl 目錄在最前面，recipe 的值保留在後面。
    // Windows 上 recipe 寫的是 `Path`（大小寫不同）也要讀得到、取代同一筆。
    #[test]
    fn ctl_dir_is_prepended_after_recipe_path() {
        let mut cmd = CommandBuilder::new("shell");
        let recipe_key = if cfg!(windows) { "Path" } else { "PATH" };
        let recipe_path = std::env::join_paths(["/recipe/bin", "/usr/bin"]).unwrap();
        cmd.env(recipe_key, &recipe_path);
        let dir = Path::new("/opt/helm");
        prepend_ctl_dir_to_path(&mut cmd, dir);
        let path = cmd.get_env("PATH").expect("PATH set");
        let parts: Vec<_> = std::env::split_paths(path).collect();
        assert_eq!(
            parts,
            [
                std::path::PathBuf::from("/opt/helm"),
                "/recipe/bin".into(),
                "/usr/bin".into()
            ]
        );
        if cfg!(windows) {
            assert_eq!(
                cmd.get_env("path"),
                Some(path),
                "case-insensitive on Windows"
            );
        }
    }
}
