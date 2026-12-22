// ACP（Agent Client Protocol）session 的行程管理：以 piped stdio 啟動 agent，
// stdout 逐行轉給前端、前端給的行寫進 stdin、stderr 留最後一段供診斷、終止整個
// 行程樹。協定本身全部在前端（docs/acp-design.md §4.1）——這裡只搬「行」。
// 介面契約見 docs/acp-design.md §11.1；改協定時 Rust、前端與該節要一起改。
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};

use crate::ctl::CtlState;
use crate::pty::{dirs_home, is_reserved_env_key, is_valid_env_key, Registry};

/// 單行上限。超過的行整行丟棄並回報 overflow：失控或惡意的 agent 送一條沒有
/// 換行的無限輸出時，記憶體用量停在這裡。
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// stderr 只留最後這麼多 bytes（診斷用，見 acp_stderr）。
const STDERR_CAP: usize = 64 * 1024;

/// 尚未寫進 stdin 的資料上限。agent 不讀 stdin 時 acp_write 只會排隊，不會阻塞；
/// 超過上限就回錯誤，而不是無限累積在記憶體裡。
const MAX_QUEUED_WRITE_BYTES: usize = 32 * 1024 * 1024;

/// 從 Helm 自己的環境繼承來、spawn 前必須移除的變數（§8 決定 6）。
/// HELM_SESSION_ID／HELM_EVENT_TOKEN：ACP 已是權威來源，不讓 agent 的 hook 再送一份
/// （沒有 token 的 hook 轉發會被 hook server 丟棄）；Helm 從 Helm 終端機啟動（開發時）
/// 會繼承到外層 PTY 的值，留著會把事件送錯 session。
/// HELM_CTL_TOKEN／HELM_EVENT_PORT：繼承來的是外層 PTY 的身分與 Helm 的 port，必須
/// 換成這個 session 自己的——helm-ctl 啟用時兩者一起重新注入（CLI 需要兩者才能連線）。
const INHERITED_HELM_KEYS: [&str; 4] = [
    "HELM_SESSION_ID",
    "HELM_EVENT_PORT",
    "HELM_EVENT_TOKEN",
    "HELM_CTL_TOKEN",
];

/// SIGTERM 之後等多久才改送 SIGKILL。
const KILL_GRACE: Duration = Duration::from_secs(2);

#[cfg(unix)]
const SIGTERM: i32 = 15;
#[cfg(unix)]
const SIGKILL: i32 = 9;

/// 行程結束後，送出 exit 之前最多等 stderr 讀完多久：前端收到 exit 會立刻讀
/// stderr 顯示原因，太早送會讀到不完整的內容。有孫行程握著 stderr 時不能
/// 無限等。
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// 探測 login shell PATH 時印出的標記。profile 可能印任何東西（歡迎訊息、沒有
/// 換行的提示），只取兩個標記之間的內容。
const PATH_BEGIN: &[u8] = b"__HELM_PATH_BEGIN__";
const PATH_END: &[u8] = b"__HELM_PATH_END__";
/// `<shell> -i -l -c <PATH_PROBE_SCRIPT>`：PATH 以 printf 的參數傳入，不會被當成格式。
#[cfg_attr(not(unix), allow(dead_code))]
const PATH_PROBE_SCRIPT: &str = "printf '__HELM_PATH_BEGIN__%s__HELM_PATH_END__' \"$PATH\"";
/// profile 卡住（等待輸入、網路）時不能讓 ACP session 開不起來：逾時就退回繼承的 PATH。
#[cfg(unix)]
const PATH_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// 探測輸出的上限：只需要一個 PATH，profile 印再多也不累積。
#[cfg(unix)]
const PATH_PROBE_MAX_BYTES: usize = 1024 * 1024;

/// 探測 PATH 時可以安全地以 `-i -l -c '<script>'` 執行的 shell 家族。
/// fish、nushell 等的 `-c` 語意不同，退回系統預設。
const POSIX_SHELLS: [&str; 9] = [
    "sh", "bash", "zsh", "dash", "ksh", "mksh", "ksh93", "oksh", "pdksh",
];

/// 經 cmd.exe 傳遞時無法安全跳脫的字元（§11.1）。
const CMD_METACHARS: [char; 9] = ['&', '|', '<', '>', '^', '%', '"', '\n', '\r'];

/// PATHEXT 未設定時的 Windows 預設值。
const DEFAULT_PATHEXT: &str = ".COM;.EXE;.BAT;.CMD";

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Deserialize)]
pub struct AcpSpawnOptions {
    /// Helm session id，與 PTY 共用同一個 id 空間。
    pub id: String,
    /// 例如 "claude-agent-acp"。
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// 工作目錄；None 則用使用者 home。
    pub cwd: Option<String>,
    /// Workspace recipe 的環境變數；保留 key 與不合法 key 在這裡濾掉。
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    /// 缺省 true，語意同 pty 的 SpawnOptions.ctl。
    #[serde(default)]
    pub ctl: Option<bool>,
}

/// 經 Channel 送給前端的訊息（契約 §11.1 的 `AcpMessage`）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum AcpMessage {
    /// stdout 的一行，不含行尾的 `\n`（`\r\n` 的 `\r` 也去掉）。
    Line { line: String },
    /// 單行超過 16 MiB 被丟棄；bytes 是被丟棄的長度（不含 `\n`）。
    Overflow { bytes: u64 },
    /// 行程結束（被 signal 終止時 code 為 None）。走同一條 Channel、排在最後一行
    /// 之後送出，前端一定先處理完最後的輸出才看到 exit；只有仍是該 id 最新的
    /// 一代才送。
    Exit { code: Option<i32> },
}

// ───────────────────────── 分行 ─────────────────────────

/// 把 stdout 的位元組串流切成行。跨 chunk 的半行留在 buf，等到 `\n` 才送出；
/// UTF-8 在行尾才解碼，所以 chunk 邊界切在多位元組字元中間也不會變成亂碼。
struct LineSplitter {
    max: usize,
    buf: Vec<u8>,
    /// Some(n)：目前這一行已超過上限，正在丟棄，已看到 n bytes。
    discarding: Option<u64>,
}

impl LineSplitter {
    fn new(max: usize) -> Self {
        Self {
            max,
            buf: Vec::new(),
            discarding: None,
        }
    }

    fn push(&mut self, mut chunk: &[u8], out: &mut dyn FnMut(AcpMessage)) {
        while !chunk.is_empty() {
            match chunk.iter().position(|&b| b == b'\n') {
                Some(i) => {
                    self.absorb(&chunk[..i]);
                    self.end_line(out);
                    chunk = &chunk[i + 1..];
                }
                None => {
                    self.absorb(chunk);
                    break;
                }
            }
        }
    }

    /// EOF：最後一行沒有 `\n` 也照樣送出。
    fn finish(&mut self, out: &mut dyn FnMut(AcpMessage)) {
        if self.discarding.is_some() || !self.buf.is_empty() {
            self.end_line(out);
        }
    }

    fn absorb(&mut self, segment: &[u8]) {
        if let Some(seen) = &mut self.discarding {
            *seen += segment.len() as u64;
            return;
        }
        let len = self.buf.len() + segment.len();
        if len > self.max {
            // 超過上限：不再保存，連已緩衝的部分一起釋放，只繼續計數到下一個 \n。
            self.discarding = Some(len as u64);
            self.buf = Vec::new();
        } else {
            self.buf.extend_from_slice(segment);
        }
    }

    fn end_line(&mut self, out: &mut dyn FnMut(AcpMessage)) {
        if let Some(bytes) = self.discarding.take() {
            out(AcpMessage::Overflow { bytes });
            return;
        }
        let mut line: &[u8] = &self.buf;
        if let Some(stripped) = line.strip_suffix(b"\r") {
            line = stripped;
        }
        let line = String::from_utf8_lossy(line).into_owned();
        self.buf.clear();
        // 一條很長的行過去之後不要一直佔著那塊容量。
        if self.buf.capacity() > 1024 * 1024 {
            self.buf.shrink_to(64 * 1024);
        }
        out(AcpMessage::Line { line });
    }
}

/// 讀 stdout 到 EOF，逐行交給 `send`。`send` 回 false 代表接收端（webview）已不在，
/// 此時立刻停止並回傳 true，由呼叫端終止 agent。
fn pump_stdout(
    mut reader: impl Read,
    max_line: usize,
    mut send: impl FnMut(AcpMessage) -> bool,
) -> bool {
    let mut splitter = LineSplitter::new(max_line);
    let mut buf = vec![0u8; 65536];
    let mut connected = true;
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        splitter.push(&buf[..n], &mut |msg| {
            if connected && !send(msg) {
                connected = false;
            }
        });
        if !connected {
            return true;
        }
    }
    splitter.finish(&mut |msg| {
        if connected && !send(msg) {
            connected = false;
        }
    });
    !connected
}

// ───────────────────────── stderr ─────────────────────────

/// 只保留最後 `cap` bytes 的 stderr。
struct StderrRing {
    cap: usize,
    buf: VecDeque<u8>,
    /// 是否曾丟掉開頭：開頭可能切在多位元組字元中間。
    truncated: bool,
}

impl StderrRing {
    fn new(cap: usize) -> Self {
        Self {
            cap,
            buf: VecDeque::new(),
            truncated: false,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        if chunk.len() >= self.cap {
            self.truncated |= chunk.len() > self.cap || !self.buf.is_empty();
            self.buf.clear();
            self.buf.extend(&chunk[chunk.len() - self.cap..]);
            return;
        }
        let excess = (self.buf.len() + chunk.len()).saturating_sub(self.cap);
        if excess > 0 {
            self.truncated = true;
            self.buf.drain(..excess);
        }
        self.buf.extend(chunk);
    }

    /// lossy UTF-8。開頭被截斷時跳過殘留的 continuation bytes（最多 3 個），
    /// 免得第一個字變成替代字元。
    fn text(&self) -> String {
        let bytes: Vec<u8> = self.buf.iter().copied().collect();
        let mut start = 0;
        if self.truncated {
            while start < bytes.len().min(3) && bytes[start] & 0xC0 == 0x80 {
                start += 1;
            }
        }
        String::from_utf8_lossy(&bytes[start..]).into_owned()
    }
}

fn pump_stderr(mut reader: impl Read, ring: &Mutex<StderrRing>) {
    let mut buf = vec![0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => lock(ring).push(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

// ───────────────────────── 啟動方式（純函式） ─────────────────────────

/// 實際交給 std::process::Command 的程式與參數。
#[derive(Debug, PartialEq)]
struct Launch {
    program: String,
    args: Vec<String>,
    /// Windows 經 cmd.exe 時的原始命令列（不經 std 的引號規則，見 cmd_command_line）。
    #[cfg_attr(not(windows), allow(dead_code))]
    raw_args: Option<String>,
}

/// Unix：選出 login shell。`$SHELL` 是絕對路徑且屬於 POSIX shell 家族才採用，
/// 否則 macOS 退回 /bin/zsh、其他退回 /bin/sh。
#[cfg_attr(not(unix), allow(dead_code))]
fn login_shell(shell_env: Option<&str>, macos: bool) -> String {
    if let Some(shell) = shell_env.filter(|s| s.starts_with('/')) {
        let name = shell.rsplit('/').next().unwrap_or("");
        if POSIX_SHELLS.contains(&name) {
            return shell.to_string();
        }
    }
    if macos { "/bin/zsh" } else { "/bin/sh" }.to_string()
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn rfind_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).rposition(|w| w == needle)
}

/// 從探測輸出取出 PATH：最後一個 BEGIN 之後、緊接著的 END 之前。profile 的輸出
/// （在標記前後、有沒有換行都一樣）全部丟掉。空的 PATH 視為探測失敗。
#[cfg_attr(not(unix), allow(dead_code))]
fn parse_probed_path(output: &[u8]) -> Option<Vec<u8>> {
    let begin = rfind_bytes(output, PATH_BEGIN)? + PATH_BEGIN.len();
    let len = find_bytes(&output[begin..], PATH_END)?;
    let path = &output[begin..begin + len];
    (!path.is_empty()).then(|| path.to_vec())
}

/// Unix：GUI app 的 PATH 只有系統預設，找不到 `npm -g` 裝的 adapter。所以先以
/// 使用者的 shell 跑一次 `-i -l -c <PATH_PROBE_SCRIPT>` 取得它的 PATH，agent 本身
/// 則**直接** spawn（不經 shell）：profile 的輸出不會混進 ACP 的 stdout，helm-ctl
/// 目錄也是在 env 裡前置、不會被 path_helper 重排。stdin 為 null（profile 等待輸入
/// 時讀到 EOF），stderr 丟棄；逾時、失敗或沒有標記都回 None。
///
/// 用**互動式** login shell（同 VS Code 解析 shell 環境的作法）：nvm 這類只寫在
/// `.zshrc`／`.bashrc` 的 PATH 設定，非互動的 `-l` 讀不到，而 npm 全域安裝的
/// adapter（claude-agent-acp 等）通常就在那裡。
#[cfg(unix)]
fn probe_login_path(shell: &str, timeout: Duration) -> Option<Vec<u8>> {
    use std::os::unix::process::CommandExt;
    extern "C" {
        fn setsid() -> i32;
    }
    let mut cmd = Command::new(shell);
    cmd.args(["-i", "-l", "-c", PATH_PROBE_SCRIPT])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // 新的 session（沒有控制終端機）：互動式 shell 會嘗試接管控制終端機——Helm 從
    // 終端機啟動時（開發、cargo test）它在背景行程群組裡，bash 會為了取得前景
    // 反覆對自己送 SIGTTIN 而停住。setsid 同時讓它自成一個行程群組（pgid = pid），
    // 逾時時能連 profile 啟動的背景工作一起收掉。（不能再加 process_group(0)：
    // 已是群組 leader 的行程呼叫 setsid 會失敗。）
    // SAFETY: pre_exec 在 fork 之後、exec 之前執行；setsid 是 async-signal-safe，
    // 這個閉包不配置記憶體、不取鎖。
    unsafe {
        cmd.pre_exec(|| {
            if setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    for key in INHERITED_HELM_KEYS {
        cmd.env_remove(key);
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        // 看到完整的標記就停：profile 留下的背景行程可能一直握著 stdout，不能等 EOF。
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    out.extend_from_slice(&buf[..n]);
                    if parse_probed_path(&out).is_some() || out.len() > PATH_PROBE_MAX_BYTES {
                        break;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(out);
    });
    let pgid = child.id();
    let started = std::time::Instant::now();
    let Ok(out) = rx.recv_timeout(timeout) else {
        signal_group(pgid, SIGKILL);
        let _ = child.kill();
        let _ = child.wait();
        return None;
    };
    // 印完 PATH 之後 shell 應該立刻結束；沒結束（例如 logout 檔卡住）就收掉。
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < timeout => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                signal_group(pgid, SIGKILL);
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    parse_probed_path(&out)
}

#[cfg(unix)]
static LOGIN_PATH: std::sync::OnceLock<Option<OsString>> = std::sync::OnceLock::new();

/// 使用者 login shell 的 PATH，整個 app 生命週期只探測一次（profile 可能很慢）。
/// 探測失敗為 None，呼叫端退回繼承的 PATH。Windows 的 GUI app 本來就繼承完整的
/// 使用者 PATH，不探測。
pub(crate) fn login_path() -> Option<OsString> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        LOGIN_PATH
            .get_or_init(|| {
                let shell_env = std::env::var("SHELL").ok();
                let shell = login_shell(shell_env.as_deref(), cfg!(target_os = "macos"));
                probe_login_path(&shell, PATH_PROBE_TIMEOUT).map(OsString::from_vec)
            })
            .clone()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// app 啟動時在背景先探測一次，第一個 ACP session 就不必在（主執行緒上的）
/// acp_spawn 裡等 profile 跑完。
pub fn warm_login_path() {
    let _ = login_path();
}

/// 子行程的有效工作目錄：沒給就用 home；相對路徑以 `base`（Helm 自己的工作目錄）
/// 轉成絕對路徑。解析命令與 current_dir 必須用同一個絕對路徑——否則 Windows 上
/// 解析出的相對 shim 路徑，會被 cmd.exe 在相對的 cwd 裡再解析一次。
fn effective_cwd(cwd: Option<String>, home: Option<String>, base: Option<&Path>) -> Option<String> {
    let cwd = cwd.or(home)?;
    if Path::new(&cwd).is_absolute() {
        return Some(cwd);
    }
    let joined = base.map(|base| base.join(&cwd));
    Some(
        joined
            .as_deref()
            .and_then(Path::to_str)
            .map_or(cwd.clone(), str::to_string),
    )
}

/// PATHEXT 拆成副檔名清單（保留原本的大小寫與順序）。
#[cfg_attr(not(windows), allow(dead_code))]
fn pathext_list(pathext: Option<&str>) -> Vec<String> {
    pathext
        .filter(|v| !v.trim().is_empty())
        .unwrap_or(DEFAULT_PATHEXT)
        .split(';')
        .map(str::trim)
        .filter(|e| e.len() > 1 && e.starts_with('.'))
        .map(str::to_string)
        .collect()
}

/// 檔名部分（最後一個 `\` 或 `/` 之後）是否帶副檔名。
#[cfg_attr(not(windows), allow(dead_code))]
fn has_extension(name: &str) -> bool {
    let file = name.rsplit(['\\', '/']).next().unwrap_or(name);
    matches!(file.rfind('.'), Some(i) if i > 0 && i + 1 < file.len())
}

/// 一個基底路徑要嘗試的完整路徑：本身帶副檔名時先試原名，再依序接上 PATHEXT。
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_candidates(base: &str, exts: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    if has_extension(base) {
        out.push(base.to_string());
    }
    out.extend(exts.iter().map(|ext| format!("{base}{ext}")));
    out
}

/// Windows 路徑是否不需要以 cwd 為基準：`C:\…`、`\\server\…`、`\…`（目前磁碟
/// 的根目錄）。`C:foo` 這種「磁碟相對」路徑也原樣保留——它的基準是該磁碟的
/// 目前目錄，不是 session 的 cwd。
#[cfg_attr(not(windows), allow(dead_code))]
fn is_anchored_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    p.starts_with(['\\', '/']) || (b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic())
}

/// 以 Windows 規則接上路徑（開頭的 `.\` 去掉，結果較好讀、比對也一致）。
#[cfg_attr(not(windows), allow(dead_code))]
fn join_windows_path(base: &str, rel: &str) -> String {
    let mut rel = rel;
    while let Some(rest) = rel.strip_prefix(".\\").or_else(|| rel.strip_prefix("./")) {
        rel = rest;
    }
    if rel.is_empty() || rel == "." {
        return base.to_string();
    }
    if base.ends_with(['\\', '/']) {
        format!("{base}{rel}")
    } else {
        format!("{base}\\{rel}")
    }
}

/// 相對路徑以 session 的有效 cwd 為基準（不是 Helm 自己的工作目錄）。
#[cfg_attr(not(windows), allow(dead_code))]
fn anchor_windows_path(p: &str, cwd: Option<&str>) -> String {
    match cwd {
        Some(cwd) if !is_anchored_windows_path(p) => join_windows_path(cwd, p),
        _ => p.to_string(),
    }
}

/// Windows：依 PATH／PATHEXT 找出命令的實際檔案。帶路徑的相對命令（`.\agent`）
/// 與 PATH 裡的相對項目都以 session 的有效 `cwd` 為基準解析——子行程是在那裡
/// 執行，Helm 自己的工作目錄和它無關。除此之外刻意不搜尋目前目錄（cmd.exe 會
/// 先找，那是執行檔劫持的老問題）。找不到回 None。
#[cfg_attr(not(windows), allow(dead_code))]
fn find_windows_executable(
    command: &str,
    path_var: Option<&str>,
    pathext: Option<&str>,
    cwd: Option<&str>,
    is_file: &dyn Fn(&str) -> bool,
) -> Option<String> {
    let exts = pathext_list(pathext);
    if command.contains(['\\', '/', ':']) {
        return windows_candidates(&anchor_windows_path(command, cwd), &exts)
            .into_iter()
            .find(|c| is_file(c));
    }
    for dir in path_var.unwrap_or("").split(';') {
        let dir = dir.trim().trim_matches('"');
        if dir.is_empty() {
            continue;
        }
        let base = join_windows_path(&anchor_windows_path(dir, cwd), command);
        if let Some(found) = windows_candidates(&base, &exts)
            .into_iter()
            .find(|c| is_file(c))
        {
            return Some(found);
        }
    }
    None
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_batch_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// 給 cmd.exe 的一個參數加上引號。含 CMD_METACHARS 時拒絕：cmd 的 `%` 展開與
/// `"` 的處理沒有可靠的跳脫方式。結尾的反斜線加倍——npm shim 會把 `%*` 轉給
/// node，node 以 MSVCRT 規則解析，`\"` 會被當成跳脫的引號。
#[cfg_attr(not(windows), allow(dead_code))]
fn quote_cmd_arg(arg: &str) -> Result<String, String> {
    if let Some(c) = arg.chars().find(|c| CMD_METACHARS.contains(c)) {
        return Err(format!(
            "argument {arg:?} contains {c:?}, which cannot be passed safely through cmd.exe"
        ));
    }
    let trailing = arg.len() - arg.trim_end_matches('\\').len();
    Ok(format!("\"{arg}{}\"", "\\".repeat(trailing)))
}

/// `cmd.exe /d /s /c ""<script>" "<arg>" ..."`：/s 讓 cmd 只剝掉最外層那對引號，
/// 裡面每一項各自帶引號；/d 不執行 AutoRun。
#[cfg_attr(not(windows), allow(dead_code))]
fn cmd_command_line(script: &str, args: &[String]) -> Result<String, String> {
    let mut parts = vec![quote_cmd_arg(script)?];
    for arg in args {
        parts.push(quote_cmd_arg(arg)?);
    }
    Ok(format!("/d /s /c \"{}\"", parts.join(" ")))
}

/// Windows：解析命令。`.cmd`／`.bat`（npm 全域指令的 shim）經 cmd.exe 啟動，
/// 其餘直接執行；找不到時原樣交給 std，讓 spawn 回報找不到程式。
#[cfg_attr(not(windows), allow(dead_code))]
fn windows_launch(
    command: &str,
    args: &[String],
    path_var: Option<&str>,
    pathext: Option<&str>,
    cwd: Option<&str>,
    is_file: &dyn Fn(&str) -> bool,
) -> Result<Launch, String> {
    let program = find_windows_executable(command, path_var, pathext, cwd, is_file)
        .unwrap_or_else(|| command.to_string());
    if is_batch_file(&program) {
        return Ok(Launch {
            program: "cmd.exe".to_string(),
            args: Vec::new(),
            raw_args: Some(cmd_command_line(&program, args)?),
        });
    }
    Ok(Launch {
        program,
        args: args.to_vec(),
        raw_args: None,
    })
}

/// 依平台組出 Launch。`env.path` 是子行程最後的 PATH（login shell 探測、recipe 都
/// 可能改過）、`cwd` 是子行程的有效（絕對）工作目錄。
fn platform_launch(
    command: &str,
    args: &[String],
    env: &EnvPlan,
    cwd: Option<&str>,
) -> Result<Launch, String> {
    #[cfg(windows)]
    {
        let path = env.path.as_ref().and_then(|p| p.to_str());
        let pathext = std::env::var("PATHEXT").ok();
        windows_launch(command, args, path, pathext.as_deref(), cwd, &|p| {
            Path::new(p).is_file()
        })
    }
    #[cfg(not(windows))]
    {
        // 直接執行：std 在 env 設了 PATH 時以子行程的 PATH 搜尋命令。
        let _ = (env, cwd);
        Ok(Launch {
            program: command.to_string(),
            args: args.to_vec(),
            raw_args: None,
        })
    }
}

/// 給其他模組（輸入框的外部編輯器）用：以和 ACP 轉接器相同的規則解析命令
/// （Windows 的 `.cmd`／`.bat` shim 經 cmd.exe、PATH 用 login shell 探測結果），
/// 回傳可直接 spawn 的 Command。stdio 與 creation flags 由呼叫端決定。
pub(crate) fn resolved_command(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
) -> Result<Command, String> {
    let path = login_path().or_else(|| std::env::var_os("PATH"));
    let env = EnvPlan {
        path: path.clone(),
        ..EnvPlan::default()
    };
    let launch = platform_launch(command, args, &env, cwd)?;
    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(raw) = &launch.raw_args {
            cmd.raw_arg(raw);
        }
    }
    if let Some(path) = path {
        cmd.env("PATH", path);
    }
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    Ok(cmd)
}

// ───────────────────────── 環境變數（純函式） ─────────────────────────

/// 子行程環境相對於繼承環境的變更。
#[derive(Debug, Default, PartialEq)]
struct EnvPlan {
    remove: Vec<&'static str>,
    /// 依序套用（後面的覆蓋前面的；Windows 上 std 的 env 不分大小寫）。
    set: Vec<(String, OsString)>,
    /// 子行程最後的 PATH（Windows 用來解析命令）。
    path: Option<OsString>,
}

fn is_path_key(key: &str) -> bool {
    if cfg!(windows) {
        key.eq_ignore_ascii_case("PATH")
    } else {
        key == "PATH"
    }
}

/// helm-ctl 啟用時要注入的東西。
struct CtlEnv<'a> {
    token: &'a str,
    /// hook server 的 port：helm-ctl CLI 以 HELM_EVENT_PORT + HELM_CTL_TOKEN 連線。
    port: u16,
    /// helm-ctl 所在目錄，前置到 PATH。
    dir: Option<&'a Path>,
}

/// env 順序（契約 §11.1）：移除繼承來的 Helm 變數 → PATH 換成 login shell 探測到的
/// （有的話）→ 套用 recipe env（濾掉保留 key 與不合法 key）→ helm-ctl 啟用時注入
/// HELM_CTL_TOKEN 與 HELM_EVENT_PORT，並把 helm-ctl 目錄前置到最後的 PATH。
/// 不注入 HELM_SESSION_ID／HELM_EVENT_TOKEN（§8 決定 6）。agent 是直接 spawn 的，
/// 沒有 profile 會在之後重排 PATH。
fn plan_env(
    inherited_path: Option<OsString>,
    login_path: Option<OsString>,
    recipe: Option<&HashMap<String, String>>,
    ctl: Option<CtlEnv<'_>>,
) -> EnvPlan {
    let mut plan = EnvPlan {
        remove: INHERITED_HELM_KEYS.to_vec(),
        set: Vec::new(),
        path: inherited_path,
    };
    if let Some(path) = login_path {
        plan.set.push(("PATH".to_string(), path.clone()));
        plan.path = Some(path);
    }
    if let Some(recipe) = recipe {
        let mut entries: Vec<_> = recipe
            .iter()
            .filter(|(k, _)| is_valid_env_key(k) && !is_reserved_env_key(k))
            .collect();
        entries.sort();
        for (key, value) in entries {
            if is_path_key(key) {
                plan.path = Some(OsString::from(value));
            }
            plan.set.push((key.clone(), OsString::from(value)));
        }
    }
    if let Some(ctl) = ctl {
        plan.set
            .push(("HELM_CTL_TOKEN".to_string(), OsString::from(ctl.token)));
        plan.set.push((
            "HELM_EVENT_PORT".to_string(),
            OsString::from(ctl.port.to_string()),
        ));
        if let Some(dir) = ctl.dir {
            if let Some(path) = crate::ctl::prepend_path(plan.path.as_deref(), dir) {
                plan.set.push(("PATH".to_string(), path.clone()));
                plan.path = Some(path);
            }
        }
    }
    plan
}

// ───────────────────────── 行程 ─────────────────────────

/// 剛啟動、三條 pipe 都已取出的子行程。
struct Started {
    child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
    stderr: ChildStderr,
}

/// 以 piped stdio 啟動子行程（不依賴 Tauri，整合測試直接呼叫）。
/// Unix 放進自己的行程群組，kill 才能 killpg 整棵樹；Windows 不開主控台視窗。
fn start(launch: &Launch, cwd: Option<&str>, env: &EnvPlan) -> std::io::Result<Started> {
    let mut cmd = Command::new(&launch.program);
    cmd.args(&launch.args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(raw) = &launch.raw_args {
            cmd.raw_arg(raw);
        }
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    for key in &env.remove {
        cmd.env_remove(key);
    }
    for (key, value) in &env.set {
        cmd.env(key, value);
    }
    if let Some(cwd) = cwd {
        cmd.current_dir(cwd);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
        (Some(stdin), Some(stdout), Some(stderr)) => Ok(Started {
            child,
            stdin,
            stdout,
            stderr,
        }),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            Err(std::io::Error::other("missing stdio pipe"))
        }
    }
}

/// 子行程 stdin 的寫入佇列。Tauri 的同步 command 在主執行緒上執行，agent 暫停
/// 讀取 stdin 時直接 write 會卡在填滿的 pipe 上、讓整個 Helm 失去回應（連
/// acp_kill 都送不出去）。所以 acp_write 只排隊，由每個行程自己的寫入執行緒
/// 依序寫入；行程被 kill 後 pipe 斷掉，寫入執行緒拿到 EPIPE 自行結束。
struct StdinQueue {
    tx: mpsc::Sender<Vec<u8>>,
    /// 已排隊、還沒寫完的 bytes（寫完一筆才扣掉，含正在寫的那筆）。
    queued: Arc<AtomicUsize>,
    limit: usize,
}

impl StdinQueue {
    fn spawn(mut writer: impl Write + Send + 'static, limit: usize) -> Self {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let queued = Arc::new(AtomicUsize::new(0));
        let pending = Arc::clone(&queued);
        std::thread::spawn(move || {
            // 所有 Sender 被 drop（行程移出登記表）時，寫完剩下的就結束，
            // writer 隨之關閉，agent 讀到 EOF。
            for data in rx {
                let ok = writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_ok();
                pending.fetch_sub(data.len(), Ordering::SeqCst);
                if !ok {
                    // pipe 已斷：丟掉 rx，之後的 enqueue 會回 "stdin is closed"。
                    break;
                }
            }
        });
        Self { tx, queued, limit }
    }

    /// 排入一行（補上 `\n`）。不阻塞。
    fn enqueue(&self, line: String) -> Result<(), String> {
        if line.contains(['\n', '\r']) {
            return Err("acp line must not contain \\n or \\r".to_string());
        }
        let mut data = line.into_bytes();
        data.push(b'\n');
        let n = data.len();
        let before = self.queued.fetch_add(n, Ordering::SeqCst);
        if before + n > self.limit {
            self.queued.fetch_sub(n, Ordering::SeqCst);
            return Err(format!(
                "acp write queue is full ({before} bytes pending; the agent is not reading stdin)"
            ));
        }
        if self.tx.send(data).is_err() {
            self.queued.fetch_sub(n, Ordering::SeqCst);
            return Err("acp stdin is closed".to_string());
        }
        Ok(())
    }
}

/// 終止整個行程樹（adapter 底下還有 claude／codex 子行程）。不阻塞呼叫端。
pub(crate) fn kill_tree(pid: u32, finished: &AtomicBool) {
    #[cfg(unix)]
    {
        // Unix 不看 finished：leader 收到 SIGTERM 就退出、被讀取執行緒回收之後，
        // 同群組裡忽略 SIGTERM 的 helper 仍可能活著。要不要補 SIGKILL 一律以
        // 探測群組決定（terminate_group）。
        let _ = finished;
        terminate_group(pid, KILL_GRACE);
    }
    #[cfg(windows)]
    {
        // taskkill 以 pid 為準：leader 被回收後 pid 可能被重用，不能再送。
        if finished.load(Ordering::SeqCst) {
            return;
        }
        // §8 決定 11：P0 用 taskkill /T，不引入 Job Object。
        std::thread::spawn(move || {
            use std::os::windows::process::CommandExt;
            let _ = Command::new("taskkill.exe")
                .args(["/T", "/F", "/PID"])
                .arg(pid.to_string())
                .creation_flags(CREATE_NO_WINDOW)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        });
    }
}

/// 對行程群組送 signal。子行程以 process_group(0) 啟動，pgid = 它的 pid。
/// 直接呼叫 libc 的 killpg（每個 Unix 都會連結 libc；不必新增 crate，也不必再
/// spawn 一個 kill 行程、依賴 GUI app 的 PATH）。
/// 回傳 signal 是否送達（signal 0 只做探測：群組仍有成員時為 true）。
#[cfg(unix)]
fn signal_group(pgid: u32, signal: i32) -> bool {
    extern "C" {
        fn killpg(pgrp: i32, sig: i32) -> i32;
    }
    let Ok(pgid) = i32::try_from(pgid) else {
        return false;
    };
    // 0 代表「呼叫者自己的群組」、1 是 init：都絕不能送。
    if pgid <= 1 {
        return false;
    }
    // SAFETY: killpg 只接收兩個整數，不涉及任何記憶體；失敗（群組已不存在）無害。
    unsafe { killpg(pgid, signal) == 0 }
}

#[cfg(unix)]
fn group_alive(pgid: u32) -> bool {
    signal_group(pgid, 0)
}

/// `grace` 內每 50ms 探測一次群組，屆時仍有成員就 SIGKILL。判斷看的是群組而不是
/// leader：leader 早早退出時，忽略 SIGTERM 的 helper 仍在群組裡。群組只要還有
/// 成員，pgid 就不會分給別的群組，所以探測到「活著」時送 SIGKILL 是安全的。
#[cfg(unix)]
fn escalate_after(pgid: u32, grace: Duration) {
    let step = Duration::from_millis(50);
    let mut waited = Duration::ZERO;
    while waited < grace {
        std::thread::sleep(step);
        waited += step;
        if !group_alive(pgid) {
            return;
        }
    }
    signal_group(pgid, SIGKILL);
}

/// SIGTERM 整個群組，grace 之後仍有成員就 SIGKILL。SIGTERM 同步送出，等待與
/// SIGKILL 在背景執行緒，不阻塞呼叫端。
#[cfg(unix)]
fn terminate_group(pgid: u32, grace: Duration) {
    if !signal_group(pgid, SIGTERM) {
        return; // 群組已不存在
    }
    std::thread::spawn(move || escalate_after(pgid, grace));
}

/// 同 terminate_group，但在目前執行緒等到結束（讀取執行緒用）。
#[cfg(unix)]
fn terminate_group_blocking(pgid: u32, grace: Duration) {
    if signal_group(pgid, SIGTERM) {
        escalate_after(pgid, grace);
    }
}

/// 讀取執行緒的主體（不依賴 Tauri，整合測試直接呼叫）：stdout 逐行交給 `send`
/// 直到 EOF → wait leader → 收掉群組裡剩下的成員 → 回傳 exit code（被 signal
/// 終止時為 None）。`send` 回 false（webview 已不在）時終止整個行程樹。
///
/// leader 自己結束（或崩潰）時，它啟動、已關掉 stdio 的 helper 不會延後 stdout 的
/// EOF；leader 一被回收、registry 項目一移除，之後的 acp_kill 就再也找不到它們。
/// 所以在送出 exit、結束這一代之前，就把群組剩下的成員收掉，不留孤兒。
fn supervise(
    mut child: Child,
    stdout: impl Read,
    send: impl FnMut(AcpMessage) -> bool,
    finished: &AtomicBool,
    grace: Duration,
) -> Option<i32> {
    let pid = child.id();
    if pump_stdout(stdout, MAX_LINE_BYTES, send) {
        kill_tree(pid, finished);
    }
    let code = child.wait().ok().and_then(|status| status.code());
    finished.store(true, Ordering::SeqCst);
    #[cfg(unix)]
    {
        terminate_group_blocking(pid, grace);
    }
    #[cfg(not(unix))]
    {
        // Windows：leader 結束後 taskkill /T 已找不到它的子孫（§8 決定 11 接受的代價）。
        let _ = grace;
    }
    code
}

/// 單一 ACP 行程在登記表裡的資源。
struct AcpProcess {
    stdin: StdinQueue,
    pid: u32,
    finished: Arc<AtomicBool>,
    ctl_token: Option<String>,
}

/// 全域 ACP 管理器，作為 Tauri managed state。
#[derive(Default)]
pub struct AcpManager {
    /// generation 的理由同 pty.rs 的 Registry。
    processes: Mutex<Registry<AcpProcess>>,
    /// stderr 刻意和行程分開存：行程結束後前端才需要讀它（顯示失敗原因）。
    /// 重新 spawn 時取代、acp_kill 時移除。
    stderr_logs: Mutex<HashMap<String, Arc<Mutex<StderrRing>>>>,
}

/// 容忍 poisoning：持鎖執行緒 panic 不該讓所有 ACP 指令永久失效。
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// 回收被取代或被 kill 的行程：先註銷 token（結束前的空檔不該還能呼叫
/// helm-ctl），再終止行程樹。wait 由它自己那一代的讀取執行緒負責。
fn retire(id: &str, process: AcpProcess, ctl: &CtlState) {
    if let Some(token) = &process.ctl_token {
        ctl.unregister_if(id, token);
    }
    kill_tree(process.pid, &process.finished);
}

/// 第 `generation` 代的讀取執行緒結束：在**同一次持鎖**內判斷是否仍是最新一代並
/// 送出 exit。若先放鎖再送，同一個 id 在空檔裡重新 spawn 時，新 pane 會收到舊
/// 行程的 exit。回傳屬於這一代、仍在表裡的那筆，由呼叫端在鎖外 drop。
fn finish_generation<S>(
    registry: &Mutex<Registry<S>>,
    id: &str,
    generation: u64,
    deliver_exit: impl FnOnce(),
) -> Option<S> {
    let mut registry = lock(registry);
    let exit = registry.on_reader_exit(id, generation);
    if exit.emit_exit {
        deliver_exit();
    }
    exit.reap
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum AcpSpawnError {
    CommandNotFound(String),
    SpawnFailed(String),
}

impl AcpSpawnError {
    fn from_io(error: std::io::Error, cwd: Option<&str>) -> Self {
        let message = format!("spawn failed: {error}");
        // A nonexistent working directory can also surface as NotFound.
        if error.kind() == std::io::ErrorKind::NotFound
            && cwd.is_none_or(|dir| Path::new(dir).is_dir())
        {
            Self::CommandNotFound(message)
        } else {
            Self::SpawnFailed(message)
        }
    }
}

/// 啟動 ACP agent。stdout 的每一行經 `on_message` 送出，行程結束時在同一條
/// Channel 送 `{type:"exit"}`（只有仍是最新一代時）。
#[tauri::command]
pub fn acp_spawn(
    app: AppHandle,
    state: State<'_, AcpManager>,
    options: AcpSpawnOptions,
    on_message: Channel<AcpMessage>,
) -> Result<(), AcpSpawnError> {
    if options.command.trim().is_empty() {
        return Err(AcpSpawnError::SpawnFailed(
            "acp command is empty".to_string(),
        ));
    }
    // helm-ctl：與 pty_spawn 相同，hook server 沒有 port 時不給 token。
    // token 先產生、等子行程成功啟動才登記：同一個 id 重新 spawn 失敗（例如 cwd
    // 不存在）時，仍在執行的舊 agent 的 token 必須繼續有效。
    let hook_port = app.state::<crate::hookserver::HookServer>().port();
    let ctl = app.state::<CtlState>();
    let ctl_token = if options.ctl.unwrap_or(true) && hook_port > 0 {
        crate::hookserver::generate_token().ok()
    } else {
        None
    };
    let ctl_dir = ctl_token.as_ref().and_then(|_| crate::ctl::sidecar_dir());
    let env = plan_env(
        std::env::var_os("PATH"),
        // 通常已由 warm_login_path 在啟動時探測好；否則第一次會在這裡等 profile。
        login_path(),
        options.env.as_ref(),
        ctl_token.as_deref().map(|token| CtlEnv {
            token,
            port: hook_port,
            dir: ctl_dir.as_deref(),
        }),
    );
    // 解析命令與 current_dir 用同一個絕對路徑。
    let cwd = effective_cwd(
        options.cwd.clone(),
        dirs_home(),
        std::env::current_dir().ok().as_deref(),
    );
    let launch = platform_launch(&options.command, &options.args, &env, cwd.as_deref())
        .map_err(AcpSpawnError::SpawnFailed)?;
    let Started {
        child,
        stdin,
        stdout,
        stderr,
    } = start(&launch, cwd.as_deref(), &env)
        .map_err(|error| AcpSpawnError::from_io(error, cwd.as_deref()))?;
    if let Some(token) = &ctl_token {
        ctl.register_token(&options.id, token);
    }

    let pid = child.id();
    let finished = Arc::new(AtomicBool::new(false));
    let ring = Arc::new(Mutex::new(StderrRing::new(STDERR_CAP)));
    lock(&state.stderr_logs).insert(options.id.clone(), Arc::clone(&ring));

    let process = AcpProcess {
        stdin: StdinQueue::spawn(stdin, MAX_QUEUED_WRITE_BYTES),
        pid,
        finished: Arc::clone(&finished),
        ctl_token: ctl_token.clone(),
    };
    let (generation, replaced) = lock(&state.processes).insert(&options.id, process);
    // 同一個 id 的舊行程還活著：鎖外終止它。
    if let Some(old) = replaced {
        retire(&options.id, old, &ctl);
    }

    let (stderr_done_tx, stderr_done_rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        pump_stderr(stderr, &ring);
        let _ = stderr_done_tx.send(());
    });

    let id = options.id.clone();
    std::thread::spawn(move || {
        let code = supervise(
            child,
            stdout,
            |msg| on_message.send(msg).is_ok(),
            &finished,
            KILL_GRACE,
        );
        let _ = stderr_done_rx.recv_timeout(STDERR_DRAIN_TIMEOUT);

        // 用 unregister_if：同一個 id 若已重新 spawn，map 裡是新 token。
        if let Some(token) = &ctl_token {
            app.state::<CtlState>().unregister_if(&id, token);
        }
        // exit 排在最後一行之後、走同一條 Channel，前端不會在處理完輸出前看到它。
        let manager = app.state::<AcpManager>();
        let reaped = finish_generation(&manager.processes, &id, generation, || {
            let _ = on_message.send(AcpMessage::Exit { code });
        });
        // 行程已結束，回收只是 drop 掉 stdin 佇列（寫入執行緒隨之結束）。
        drop(reaped);
    });

    Ok(())
}

/// 把一行排進 agent 的 stdin（Rust 端補上 `\n`）。只排隊、不阻塞：實際寫入在
/// 該行程的寫入執行緒，順序與呼叫順序相同。
#[tauri::command]
pub fn acp_write(state: State<'_, AcpManager>, id: String, line: String) -> Result<(), String> {
    lock(&state.processes)
        .get(&id)
        .ok_or_else(|| format!("no acp session: {id}"))?
        .stdin
        .enqueue(line)
}

/// 終止 agent 的整個行程樹並釋放它的 stderr。不存在時視為成功。
#[tauri::command]
pub fn acp_kill(
    state: State<'_, AcpManager>,
    ctl: State<'_, CtlState>,
    id: String,
) -> Result<(), String> {
    let process = lock(&state.processes).remove(&id);
    lock(&state.stderr_logs).remove(&id);
    if let Some(process) = process {
        retire(&id, process, &ctl);
    }
    Ok(())
}

/// 最近 ≤64 KiB 的 stderr（lossy UTF-8）。行程結束後仍可讀，直到 acp_kill 或
/// 同一個 id 重新 spawn；不存在時回空字串。
#[tauri::command]
pub fn acp_stderr(state: State<'_, AcpManager>, id: String) -> Result<String, String> {
    let ring = lock(&state.stderr_logs).get(&id).cloned();
    Ok(ring.map(|r| lock(&r).text()).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty::ReaderExit;

    #[test]
    fn spawn_error_distinguishes_missing_command_from_invalid_cwd() {
        let missing = || std::io::Error::from(std::io::ErrorKind::NotFound);
        let cwd = std::env::current_dir().unwrap();
        let error = AcpSpawnError::from_io(missing(), cwd.to_str());
        assert_eq!(
            serde_json::to_value(error).unwrap()["kind"],
            "commandNotFound"
        );

        let invalid_cwd = cwd.join("Cargo.toml");
        let error = AcpSpawnError::from_io(missing(), invalid_cwd.to_str());
        assert!(matches!(error, AcpSpawnError::SpawnFailed(_)));
    }

    fn split(max: usize, chunks: &[&[u8]]) -> Vec<AcpMessage> {
        let mut out = Vec::new();
        let mut splitter = LineSplitter::new(max);
        for chunk in chunks {
            splitter.push(chunk, &mut |m| out.push(m));
        }
        splitter.finish(&mut |m| out.push(m));
        out
    }

    fn line(s: &str) -> AcpMessage {
        AcpMessage::Line {
            line: s.to_string(),
        }
    }

    #[test]
    fn splits_lf_and_crlf_lines() {
        assert_eq!(
            split(1024, &[b"a\r\nb\n\nc\n"]),
            vec![line("a"), line("b"), line(""), line("c")]
        );
    }

    #[test]
    fn keeps_partial_line_across_chunks() {
        assert_eq!(
            split(1024, &[b"{\"x\":", b"1}\n{\"y\"", b":2}\n"]),
            vec![line("{\"x\":1}"), line("{\"y\":2}")]
        );
        // \r 與 \n 分在兩個 chunk。
        assert_eq!(split(1024, &[b"a\r", b"\n"]), vec![line("a")]);
        // 多位元組字元被 chunk 邊界切開，行尾才解碼所以不會變成替代字元。
        let s = "你好\n".as_bytes();
        assert_eq!(split(1024, &[&s[..2], &s[2..]]), vec![line("你好")]);
    }

    #[test]
    fn eof_flushes_last_line_without_newline() {
        assert_eq!(
            split(1024, &[b"a\nta", b"il"]),
            vec![line("a"), line("tail")]
        );
        assert_eq!(split(1024, &[b"a\n"]), vec![line("a")]);
    }

    #[test]
    fn invalid_utf8_is_decoded_lossily() {
        assert_eq!(split(1024, &[b"a\xffb\n"]), vec![line("a\u{fffd}b")]);
    }

    #[test]
    fn oversize_line_is_discarded_and_reported_then_recovers() {
        assert_eq!(
            split(8, &[b"12345", b"6789", b"0\nok\n"]),
            vec![AcpMessage::Overflow { bytes: 10 }, line("ok")]
        );
        // 一個 chunk 內就超過上限、之後跨好幾個 chunk 才遇到 \n。
        assert_eq!(
            split(4, &[b"first\nxxxxxxxx", b"yyyy", b"zz\nnext\n"]),
            vec![
                AcpMessage::Overflow { bytes: 5 },
                AcpMessage::Overflow { bytes: 14 },
                line("next")
            ]
        );
        // 剛好等於上限的行保留。
        assert_eq!(split(8, &[b"12345678\n"]), vec![line("12345678")]);
        // EOF 時正在丟棄的行同樣回報。
        assert_eq!(
            split(4, &[b"ok\n123456"]),
            vec![line("ok"), AcpMessage::Overflow { bytes: 6 }]
        );
    }

    #[test]
    fn discarding_releases_the_buffer() {
        let mut splitter = LineSplitter::new(4);
        splitter.push(b"123", &mut |_| {});
        splitter.push(b"456789", &mut |_| {});
        assert_eq!(splitter.buf.capacity(), 0, "oversize line is not buffered");
    }

    #[test]
    fn pump_stops_when_receiver_is_gone() {
        let data: &[u8] = b"a\nb\nc\n";
        let mut got = Vec::new();
        let disconnected = pump_stdout(data, 1024, |m| {
            got.push(m);
            got.len() < 2
        });
        assert!(disconnected);
        assert_eq!(got, vec![line("a"), line("b")]);
        let mut all = Vec::new();
        assert!(!pump_stdout(data, 1024, |m| {
            all.push(m);
            true
        }));
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn messages_serialize_to_the_contract_shape() {
        assert_eq!(
            serde_json::to_value(line("x")).unwrap(),
            serde_json::json!({ "type": "line", "line": "x" })
        );
        assert_eq!(
            serde_json::to_value(AcpMessage::Overflow { bytes: 3 }).unwrap(),
            serde_json::json!({ "type": "overflow", "bytes": 3 })
        );
        assert_eq!(
            serde_json::to_value(AcpMessage::Exit { code: Some(1) }).unwrap(),
            serde_json::json!({ "type": "exit", "code": 1 })
        );
        assert_eq!(
            serde_json::to_value(AcpMessage::Exit { code: None }).unwrap(),
            serde_json::json!({ "type": "exit", "code": null })
        );
    }

    #[test]
    fn stderr_ring_keeps_only_the_tail() {
        let mut ring = StderrRing::new(8);
        ring.push(b"abcdef");
        assert_eq!(ring.text(), "abcdef");
        ring.push(b"ghij");
        assert_eq!(ring.text(), "cdefghij");
        ring.push(b"0123456789ABCDEFGHIJ");
        assert_eq!(ring.text(), "CDEFGHIJ");
        assert_eq!(ring.buf.len(), 8);
    }

    #[test]
    fn stderr_ring_skips_a_cut_utf8_prefix() {
        let mut ring = StderrRing::new(4);
        ring.push("a你".as_bytes()); // 61 E4 BD A0
        ring.push(b"b"); // E4 BD A0 62
        assert_eq!(ring.text(), "你b");
        ring.push(b"c"); // BD A0 62 63：開頭是被切斷的字元
        assert_eq!(ring.text(), "bc");
        // 沒被截斷時不跳過任何東西（lossy 照常顯示）。
        let mut whole = StderrRing::new(16);
        whole.push(b"\xbdx");
        assert_eq!(whole.text(), "\u{fffd}x");
    }

    #[test]
    fn probed_path_is_taken_only_between_the_markers() {
        assert_eq!(
            parse_probed_path(b"__HELM_PATH_BEGIN__/a:/b__HELM_PATH_END__"),
            Some(b"/a:/b".to_vec())
        );
        // profile 的雜訊（沒有換行的提示、標記之後的 logout 輸出）全部丟掉。
        assert_eq!(
            parse_probed_path(
                b"Welcome!\nlast login: x> __HELM_PATH_BEGIN__/usr/bin__HELM_PATH_END__bye\n"
            ),
            Some(b"/usr/bin".to_vec())
        );
        // 只有 BEGIN（讀到一半）、沒有標記、空 PATH：都視為探測失敗。
        assert_eq!(parse_probed_path(b"__HELM_PATH_BEGIN__/usr/bin"), None);
        assert_eq!(parse_probed_path(b"/usr/bin"), None);
        assert_eq!(
            parse_probed_path(b"__HELM_PATH_BEGIN____HELM_PATH_END__"),
            None
        );
        assert_eq!(parse_probed_path(b""), None);
    }

    // Helm 的工作目錄和 session 的 cwd 是兩回事：相對的 cwd 先轉成絕對路徑，
    // 解析命令與 current_dir 都用它，不會被套用兩次。
    #[test]
    fn effective_cwd_is_absolute() {
        let base = std::env::temp_dir();
        let abs = base.join("abs-cwd").to_str().unwrap().to_string();
        assert_eq!(
            effective_cwd(Some("workspace".into()), None, Some(&base)),
            Some(base.join("workspace").to_str().unwrap().to_string())
        );
        assert_eq!(
            effective_cwd(Some(abs.clone()), None, Some(&base)),
            Some(abs.clone())
        );
        // 沒給 cwd 就用 home（home 也是相對的話同樣轉換）。
        assert_eq!(
            effective_cwd(None, Some(abs.clone()), Some(&base)),
            Some(abs)
        );
        assert_eq!(
            effective_cwd(None, Some("h".into()), Some(&base)),
            Some(base.join("h").to_str().unwrap().to_string())
        );
        assert_eq!(effective_cwd(None, None, Some(&base)), None);
        // 拿不到 Helm 的工作目錄時維持原樣（讓 spawn 自己回報錯誤）。
        assert_eq!(
            effective_cwd(Some("rel".into()), None, None),
            Some("rel".into())
        );
    }

    #[test]
    fn login_shell_falls_back_outside_the_posix_family() {
        assert_eq!(
            login_shell(Some("/opt/homebrew/bin/zsh"), true),
            "/opt/homebrew/bin/zsh"
        );
        assert_eq!(login_shell(Some("/bin/dash"), false), "/bin/dash");
        assert_eq!(login_shell(Some("/usr/bin/ksh93"), false), "/usr/bin/ksh93");
        assert_eq!(login_shell(Some("/usr/local/bin/fish"), true), "/bin/zsh");
        assert_eq!(login_shell(Some("/usr/bin/nu"), false), "/bin/sh");
        assert_eq!(login_shell(None, true), "/bin/zsh");
        assert_eq!(login_shell(None, false), "/bin/sh");
        assert_eq!(login_shell(Some(""), false), "/bin/sh");
        // 不是絕對路徑就不採用。
        assert_eq!(login_shell(Some("zsh"), false), "/bin/sh");
    }

    fn files(list: &'static [&'static str]) -> impl Fn(&str) -> bool {
        move |p| list.contains(&p)
    }

    #[test]
    fn windows_resolves_npm_cmd_shim_through_pathext() {
        let is_file = files(&[r"C:\npm\claude-agent-acp.CMD"]);
        let launch = windows_launch(
            "claude-agent-acp",
            &["--x".to_string(), "two words".to_string()],
            Some(r"C:\Windows\system32;C:\npm\"),
            Some(".COM;.EXE;.BAT;.CMD"),
            None,
            &is_file,
        )
        .unwrap();
        assert_eq!(launch.program, "cmd.exe");
        assert!(launch.args.is_empty());
        assert_eq!(
            launch.raw_args.as_deref(),
            Some(r#"/d /s /c ""C:\npm\claude-agent-acp.CMD" "--x" "two words"""#)
        );
    }

    #[test]
    fn windows_prefers_pathext_order_and_path_order() {
        let is_file = files(&[r"C:\a\agent.CMD", r"C:\a\agent.EXE", r"C:\b\agent.EXE"]);
        let launch =
            windows_launch("agent", &[], Some(r"C:\a;C:\b"), None, None, &is_file).unwrap();
        assert_eq!(launch.program, r"C:\a\agent.EXE");
        assert_eq!(launch.raw_args, None);
        // PATH 項目可帶引號、可有空項目。
        let is_file = files(&[r"C:\b\agent.EXE"]);
        let launch =
            windows_launch("agent", &[], Some(r#";"C:\a";C:\b"#), None, None, &is_file).unwrap();
        assert_eq!(launch.program, r"C:\b\agent.EXE");
    }

    // Helm 自己的工作目錄和 session 的 cwd 不同：相對命令與 PATH 裡的相對項目
    // 一律以 session 的 cwd 為基準。
    #[test]
    fn windows_resolves_relative_paths_against_the_session_cwd() {
        let cwd = Some(r"D:\work");
        let is_file = files(&[r"D:\work\agent.CMD"]);
        let launch = windows_launch(r".\agent", &[], None, None, cwd, &is_file).unwrap();
        assert_eq!(launch.program, "cmd.exe");
        assert_eq!(
            launch.raw_args.as_deref(),
            Some(r#"/d /s /c ""D:\work\agent.CMD"""#)
        );
        // 沒有 cwd 就找不到（不會落到 Helm 自己的工作目錄去找）。
        let launch = windows_launch(r".\agent", &[], None, None, None, &is_file).unwrap();
        assert_eq!(launch.program, r".\agent");

        let is_file = files(&[r"D:\work\node_modules\.bin\agent.CMD"]);
        let launch = windows_launch(
            "agent",
            &[],
            Some(r"C:\Windows;node_modules\.bin"),
            None,
            cwd,
            &is_file,
        )
        .unwrap();
        assert_eq!(
            launch.raw_args.as_deref(),
            Some(r#"/d /s /c ""D:\work\node_modules\.bin\agent.CMD"""#)
        );
        // 帶子目錄的相對命令同樣接在 cwd 後面；絕對路徑與 UNC 不受 cwd 影響。
        let is_file = files(&[r"D:\work\tools\agent.EXE"]);
        let launch = windows_launch(r"tools\agent", &[], None, None, cwd, &is_file).unwrap();
        assert_eq!(launch.program, r"D:\work\tools\agent.EXE");
        assert_eq!(anchor_windows_path(r"C:\x", cwd), r"C:\x");
        assert_eq!(anchor_windows_path(r"\\srv\share\x", cwd), r"\\srv\share\x");
        assert_eq!(anchor_windows_path(r"\x", cwd), r"\x");
        assert_eq!(anchor_windows_path(".", cwd), r"D:\work");
    }

    #[test]
    fn windows_direct_exe_keeps_args_and_allows_metachars() {
        let is_file = files(&[r"C:\bin\gemini.exe"]);
        let args = vec!["a&b".to_string(), "50%".to_string()];
        let launch =
            windows_launch("gemini.exe", &args, Some(r"C:\bin"), None, None, &is_file).unwrap();
        assert_eq!(launch.program, r"C:\bin\gemini.exe");
        assert_eq!(launch.args, args, "no cmd.exe involved, std quotes them");
    }

    #[test]
    fn windows_unresolved_command_is_passed_through() {
        let launch =
            windows_launch("missing", &[], Some(r"C:\bin"), None, None, &|_| false).unwrap();
        assert_eq!(launch.program, "missing");
        // 明確的 .bat 路徑即使找不到也走 cmd.exe。
        let launch =
            windows_launch(r"C:\tools\run.bat", &[], None, None, None, &|_| false).unwrap();
        assert_eq!(launch.program, "cmd.exe");
        assert_eq!(
            launch.raw_args.as_deref(),
            Some(r#"/d /s /c ""C:\tools\run.bat"""#)
        );
    }

    #[test]
    fn windows_explicit_path_tries_pathext() {
        let is_file = files(&[r"D:\x\agent.cmd"]);
        let launch =
            windows_launch(r"D:\x\agent", &[], None, Some(".exe;.cmd"), None, &is_file).unwrap();
        assert_eq!(launch.program, "cmd.exe");
    }

    #[test]
    fn windows_cmd_rejects_metacharacters() {
        // 預設 PATHEXT 是大寫；真正的檔案系統不分大小寫，這裡的假清單要對上。
        let is_file = files(&[r"C:\npm\agent.CMD"]);
        for bad in [
            "a&b",
            "a|b",
            "a<b",
            "a>b",
            "a^b",
            "%PATH%",
            "say \"hi\"",
            "a\nb",
            "a\rb",
        ] {
            let result = windows_launch(
                "agent",
                &[bad.to_string()],
                Some(r"C:\npm"),
                None,
                None,
                &is_file,
            );
            assert!(result.is_err(), "{bad:?} must be rejected");
        }
        // 程式路徑本身含 % 也拒絕。
        assert!(windows_launch(r"C:\100%\agent.cmd", &[], None, None, None, &|_| false).is_err());
        // 空白、括號、驚嘆號在引號內是安全的。
        assert!(windows_launch(
            "agent",
            &["a b (c)!".to_string()],
            Some(r"C:\npm"),
            None,
            None,
            &is_file
        )
        .is_ok());
    }

    #[test]
    fn windows_cmd_doubles_trailing_backslashes_and_quotes_empty_args() {
        assert_eq!(quote_cmd_arg(r"C:\dir\").unwrap(), r#""C:\dir\\""#);
        assert_eq!(quote_cmd_arg(r"a\b").unwrap(), r#""a\b""#);
        assert_eq!(quote_cmd_arg("").unwrap(), r#""""#);
    }

    #[test]
    fn pathext_defaults_and_extension_detection() {
        assert_eq!(pathext_list(None), vec![".COM", ".EXE", ".BAT", ".CMD"]);
        assert_eq!(pathext_list(Some("  ")), pathext_list(None));
        assert_eq!(pathext_list(Some(".exe; .cmd;;bad")), vec![".exe", ".cmd"]);
        assert!(has_extension(r"C:\a\b.cmd"));
        assert!(!has_extension(r"C:\a.b\tool"));
        assert!(!has_extension(".hidden"));
        assert!(is_batch_file(r"C:\x\A.Cmd"));
        assert!(is_batch_file("x.BAT"));
        assert!(!is_batch_file("x.exe"));
    }

    #[test]
    fn env_plan_removes_inherited_helm_keys_and_filters_recipe() {
        let recipe: HashMap<String, String> = [
            ("HELM_SESSION_ID", "evil"),
            ("HELM_EVENT_TOKEN", "evil"),
            ("HELM_CTL_TOKEN", "evil"),
            ("TERM", "dumb"),
            ("BAD KEY", "x"),
            ("FOO", "bar"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        let plan = plan_env(Some("/usr/bin".into()), None, Some(&recipe), None);
        assert_eq!(
            plan.remove,
            vec![
                "HELM_SESSION_ID",
                "HELM_EVENT_PORT",
                "HELM_EVENT_TOKEN",
                "HELM_CTL_TOKEN"
            ]
        );
        assert_eq!(plan.set, vec![("FOO".to_string(), OsString::from("bar"))]);
        assert_eq!(plan.path, Some(OsString::from("/usr/bin")));
    }

    fn ctl_env(dir: Option<&Path>) -> Option<CtlEnv<'_>> {
        Some(CtlEnv {
            token: "tok",
            port: 4242,
            dir,
        })
    }

    #[test]
    fn env_plan_injects_ctl_token_and_prepends_after_recipe_path() {
        let recipe_path = std::env::join_paths(["/recipe/bin", "/usr/bin"]).unwrap();
        let recipe: HashMap<String, String> = [(
            "PATH".to_string(),
            recipe_path.to_str().unwrap().to_string(),
        )]
        .into();
        let plan = plan_env(
            Some("/inherited".into()),
            None,
            Some(&recipe),
            ctl_env(Some(Path::new("/opt/helm"))),
        );
        let expected = std::env::join_paths(["/opt/helm", "/recipe/bin", "/usr/bin"]).unwrap();
        assert_eq!(
            plan.set,
            vec![
                ("PATH".to_string(), recipe_path),
                ("HELM_CTL_TOKEN".to_string(), OsString::from("tok")),
                ("HELM_EVENT_PORT".to_string(), OsString::from("4242")),
                ("PATH".to_string(), expected.clone()),
            ]
        );
        assert_eq!(plan.path, Some(expected));
    }

    // helm-ctl CLI 需要 HELM_EVENT_PORT + HELM_CTL_TOKEN 才能連線：兩者只在 helm-ctl
    // 啟用時一起注入。HELM_SESSION_ID／HELM_EVENT_TOKEN 永遠不注入（hook 轉發因此
    // 認證失敗、被丟棄，這是刻意的）。
    #[test]
    fn env_plan_injects_event_port_only_together_with_the_ctl_token() {
        let names =
            |plan: &EnvPlan| -> Vec<String> { plan.set.iter().map(|(k, _)| k.clone()).collect() };
        let plan = plan_env(Some("/inherited".into()), None, None, ctl_env(None));
        assert_eq!(names(&plan), ["HELM_CTL_TOKEN", "HELM_EVENT_PORT"]);
        assert_eq!(
            plan.path,
            Some(OsString::from("/inherited")),
            "no dir, no PATH change"
        );
        for key in ["HELM_SESSION_ID", "HELM_EVENT_TOKEN"] {
            assert!(plan.remove.contains(&key));
            assert!(!names(&plan).iter().any(|k| k == key));
        }
        // 繼承來的 port／token 一律先移除（新的才會生效、或 helm-ctl 關閉時不留下）。
        assert!(plan.remove.contains(&"HELM_EVENT_PORT"));
        assert!(plan.remove.contains(&"HELM_CTL_TOKEN"));

        // helm-ctl 關閉：不注入 token、port，也不改 PATH。
        let plan = plan_env(Some("/inherited".into()), None, None, None);
        assert!(plan.set.is_empty());
        assert_eq!(plan.path, Some(OsString::from("/inherited")));
    }

    // login shell 探測到的 PATH 取代繼承的；recipe 仍可覆寫；helm-ctl 目錄在最後
    // 前置（agent 直接 spawn，沒有 profile 會再重排）。
    #[test]
    fn env_plan_uses_the_login_path_and_prepends_ctl_dir_last() {
        let login = std::env::join_paths(["/opt/homebrew/bin", "/usr/bin"]).unwrap();
        let plan = plan_env(
            Some("/usr/bin".into()),
            Some(login.clone()),
            None,
            ctl_env(Some(Path::new("/opt/helm"))),
        );
        let expected =
            std::env::join_paths(["/opt/helm", "/opt/homebrew/bin", "/usr/bin"]).unwrap();
        assert_eq!(plan.set.first(), Some(&("PATH".to_string(), login)));
        assert_eq!(
            plan.set.last(),
            Some(&("PATH".to_string(), expected.clone()))
        );
        assert_eq!(plan.path, Some(expected));
    }

    // kill 之後立刻用同一個 id 重開，舊讀取執行緒才結束：不能移除新行程、不能替它 emit。
    #[test]
    fn registry_generations_isolate_respawned_ids() {
        let mut r = Registry::default();
        let (g1, _) = r.insert("a", "acp-1");
        assert_eq!(r.remove("a"), Some("acp-1"));
        let (g2, replaced) = r.insert("a", "acp-2");
        assert_eq!(replaced, None);
        assert_eq!(
            r.on_reader_exit("a", g1),
            ReaderExit {
                reap: None,
                emit_exit: false
            }
        );
        assert_eq!(r.get("a"), Some(&"acp-2"));
        // 舊行程還活著就重開：舊的交回呼叫端終止，新的一代照常結束並 emit。
        let (g3, replaced) = r.insert("a", "acp-3");
        assert_eq!(replaced, Some("acp-2"));
        assert!(!r.on_reader_exit("a", g2).emit_exit);
        assert_eq!(
            r.on_reader_exit("a", g3),
            ReaderExit {
                reap: Some("acp-3"),
                emit_exit: true
            }
        );
    }

    /// gate 打開之前每次 write 都阻塞（模擬不讀 stdin 的 agent）；寫入內容收進 `out`。
    struct GateWriter {
        gate: Arc<(Mutex<bool>, std::sync::Condvar)>,
        out: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for GateWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let (open, cv) = &*self.gate;
            let mut open = lock(open);
            while !*open {
                open = cv.wait(open).unwrap_or_else(|e| e.into_inner());
            }
            lock(&self.out).extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !cond() {
            assert!(std::time::Instant::now() < deadline, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn stdin_queue_never_blocks_keeps_order_and_caps_pending_bytes() {
        let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        let out = Arc::new(Mutex::new(Vec::new()));
        let q = StdinQueue::spawn(
            GateWriter {
                gate: Arc::clone(&gate),
                out: Arc::clone(&out),
            },
            16,
        );
        let begun = std::time::Instant::now();
        q.enqueue("abc".to_string()).unwrap(); // 4 bytes
        q.enqueue("0123456789".to_string()).unwrap(); // 共 15 bytes
        let err = q.enqueue("x".to_string()).unwrap_err(); // 17 > 16
        assert!(err.contains("full"), "{err}");
        assert!(q.enqueue("a\nb".to_string()).is_err());
        assert!(q.enqueue("a\rb".to_string()).is_err());
        assert!(
            begun.elapsed() < Duration::from_secs(1),
            "enqueue never waits for the writer"
        );

        let (open, cv) = &*gate;
        *lock(open) = true;
        cv.notify_all();
        wait_until("queue drained", || q.queued.load(Ordering::SeqCst) == 0);
        assert_eq!(lock(&out).as_slice(), b"abc\n0123456789\n");
        // 寫完之後額度回來了。
        q.enqueue("x".to_string()).unwrap();
        wait_until("x written", || lock(&out).ends_with(b"x\n"));
    }

    #[test]
    fn stdin_queue_reports_closed_after_a_write_error() {
        struct Broken;
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                Err(std::io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let q = StdinQueue::spawn(Broken, 1024);
        q.enqueue("first".to_string()).unwrap();
        wait_until(
            "queue closed",
            || matches!(q.enqueue("next".to_string()), Err(e) if e.contains("closed")),
        );
    }

    // 舊一代正在送 exit 時，同一個 id 的重新 spawn（登記新一代）必須等它送完；
    // 反過來，新一代先登記時，舊一代結束就不送 exit。
    #[test]
    fn exit_delivery_is_serialized_with_respawn() {
        let registry = Arc::new(Mutex::new(Registry::default()));
        let (g1, _) = lock(&registry).insert("a", 1);
        let log = Arc::new(Mutex::new(Vec::<&str>::new()));
        let (entered_tx, entered_rx) = mpsc::channel();
        let reader = {
            let registry = Arc::clone(&registry);
            let log = Arc::clone(&log);
            std::thread::spawn(move || {
                finish_generation(&registry, "a", g1, || {
                    entered_tx.send(()).unwrap();
                    std::thread::sleep(Duration::from_millis(100));
                    lock(&log).push("exit delivered");
                })
            })
        };
        entered_rx.recv().unwrap();
        let (g2, replaced) = lock(&registry).insert("a", 2);
        lock(&log).push("respawned");
        assert_eq!(replaced, None);
        assert_eq!(reader.join().unwrap(), Some(1));
        assert_eq!(*lock(&log), ["exit delivered", "respawned"]);

        // 新一代已登記：舊一代（重複）結束時不送 exit，也不動新一代。
        let mut delivered = false;
        assert_eq!(
            finish_generation(&registry, "a", g1, || delivered = true),
            None
        );
        assert!(!delivered);
        assert_eq!(
            finish_generation(&registry, "a", g2, || delivered = true),
            Some(2)
        );
        assert!(delivered);
    }

    #[cfg(unix)]
    fn sh(script: &str) -> Launch {
        Launch {
            program: "/bin/sh".to_string(),
            args: vec!["-c".to_string(), script.to_string()],
            raw_args: None,
        }
    }

    // 真的啟動子行程：寫一行、讀回來、stderr 進環狀緩衝、拿到 exit code。
    #[cfg(unix)]
    #[test]
    fn real_child_round_trip() {
        let env = plan_env(std::env::var_os("PATH"), None, None, None);
        let started = start(
            &sh("read l; echo \"$l\"; printf 'cr\\r\\n'; echo err >&2; exit 3"),
            None,
            &env,
        )
        .expect("spawn /bin/sh");
        let Started {
            mut child,
            stdin,
            stdout,
            stderr,
        } = started;
        let ring = Arc::new(Mutex::new(StderrRing::new(STDERR_CAP)));
        let ring2 = Arc::clone(&ring);
        let stderr_thread = std::thread::spawn(move || pump_stderr(stderr, &ring2));

        let q = StdinQueue::spawn(stdin, MAX_QUEUED_WRITE_BYTES);
        q.enqueue("{\"jsonrpc\":\"2.0\"}".to_string()).unwrap();
        let mut got = Vec::new();
        assert!(!pump_stdout(stdout, MAX_LINE_BYTES, |m| {
            got.push(m);
            true
        }));
        assert_eq!(got, vec![line("{\"jsonrpc\":\"2.0\"}"), line("cr")]);
        assert_eq!(child.wait().unwrap().code(), Some(3));
        stderr_thread.join().unwrap();
        assert_eq!(lock(&ring).text(), "err\n");
    }

    /// 這次測試專用的暫存目錄（以 pid 與標籤區分，重跑時覆寫）。
    #[cfg(unix)]
    fn scratch_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("helm-acp-test-{}-{tag}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_exe(dir: &Path, name: &str, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    // agent 直接 spawn：只在（探測到的）PATH 裡找得到的命令照樣能啟動，而且
    // stdout 的第一行就是 agent 自己的輸出——沒有 shell profile 混進來。
    #[cfg(unix)]
    #[test]
    fn real_agent_is_found_through_the_env_path_and_owns_stdout() {
        let dir = scratch_dir("path");
        write_exe(&dir, "fake-acp-agent", "#!/bin/sh\necho \"first:$1\"\n");
        let inherited = std::env::var_os("PATH");
        let mut parts = vec![dir.clone()];
        parts.extend(std::env::split_paths(
            inherited.as_deref().unwrap_or_default(),
        ));
        let probed = std::env::join_paths(parts).unwrap();
        let env = plan_env(inherited, Some(probed), None, None);
        let launch = Launch {
            program: "fake-acp-agent".to_string(),
            args: vec!["{\"jsonrpc\":\"2.0\",\"id\":0}".to_string()],
            raw_args: None,
        };
        let got = run_to_end(&launch, &env);
        assert_eq!(got, vec![line("first:{\"jsonrpc\":\"2.0\",\"id\":0}")]);
    }

    // profile 印出沒有換行的提示：探測只取標記之間的內容。
    #[cfg(unix)]
    #[test]
    fn real_path_probe_discards_profile_noise() {
        let dir = scratch_dir("noisy");
        // 假的 shell：$1 = -i、$2 = -l、$3 = -c、$4 = 探測腳本。
        let shell = write_exe(
            &dir,
            "noisy-sh",
            "#!/bin/sh\nprintf 'Welcome! no newline> '\nexec /bin/sh -c \"$4\"\n",
        );
        let probed = probe_login_path(shell.to_str().unwrap(), Duration::from_secs(5));
        let expected = std::env::var("PATH").unwrap().into_bytes();
        assert_eq!(probed, Some(expected));
    }

    // profile 留下握著 stdout 的背景行程：看到結束標記就返回，不等 EOF。
    #[cfg(unix)]
    #[test]
    fn real_path_probe_does_not_wait_for_stdout_eof() {
        let dir = scratch_dir("holder");
        let shell = write_exe(
            &dir,
            "holder-sh",
            "#!/bin/sh\nsleep 5 &\nexec /bin/sh -c \"$4\"\n",
        );
        let begun = std::time::Instant::now();
        let probed = probe_login_path(shell.to_str().unwrap(), Duration::from_secs(10));
        assert!(probed.is_some());
        assert!(
            begun.elapsed() < Duration::from_secs(3),
            "returned at the end marker"
        );
    }

    // profile 卡住：逾時回 None（呼叫端退回繼承的 PATH），整個群組被收掉。
    #[cfg(unix)]
    #[test]
    fn real_path_probe_times_out() {
        let dir = scratch_dir("stuck");
        let shell = write_exe(&dir, "stuck-sh", "#!/bin/sh\nexec sleep 30\n");
        let begun = std::time::Instant::now();
        assert_eq!(
            probe_login_path(shell.to_str().unwrap(), Duration::from_millis(300)),
            None
        );
        assert!(begun.elapsed() < Duration::from_secs(2));
        // 不存在的 shell 同樣只是探測失敗。
        assert_eq!(
            probe_login_path("/nonexistent/helm-sh", Duration::from_secs(1)),
            None
        );
    }

    // 探測以互動式 login shell 執行（`-i -l -c <script>`），nvm 這類只寫在
    // .zshrc／.bashrc 的 PATH 才讀得到。
    #[cfg(unix)]
    #[test]
    fn real_path_probe_runs_an_interactive_login_shell() {
        let dir = scratch_dir("argv");
        // 腳本本身含標記，不能印回 stdout：旗標走 stdout，腳本另存成檔案比對。
        let script_file = dir.join("script.txt");
        let shell = write_exe(
            &dir,
            "argv-sh",
            &format!(
                "#!/bin/sh\nprintf '%s' \"$4\" > '{}'\nprintf '__HELM_PATH_BEGIN__%s|%s|%s|%s__HELM_PATH_END__' \"$1\" \"$2\" \"$3\" \"$#\"\n",
                script_file.display()
            ),
        );
        let probed = probe_login_path(shell.to_str().unwrap(), Duration::from_secs(5)).unwrap();
        assert_eq!(String::from_utf8(probed).unwrap(), "-i|-l|-c|4");
        assert_eq!(
            std::fs::read_to_string(&script_file).unwrap(),
            PATH_PROBE_SCRIPT
        );
    }

    // 真的互動式 login shell（/bin/sh -i -l，stdin 為 null、沒有控制終端機）
    // 能探測到 PATH，不會卡住。
    #[cfg(unix)]
    #[test]
    fn real_path_probe_with_a_login_shell() {
        let probed = probe_login_path("/bin/sh", PATH_PROBE_TIMEOUT).expect("probe /bin/sh -i -l");
        assert!(!probed.is_empty());
    }

    // adapter 自己結束（不是被 kill），留下忽略 SIGTERM、已關掉 stdio 的 helper：
    // 結束這一代之前 supervise 就把群組收乾淨，不留孤兒。
    #[cfg(unix)]
    #[test]
    fn real_supervise_reaps_helpers_left_by_an_adapter_that_exited_by_itself() {
        let env = plan_env(std::env::var_os("PATH"), None, None, None);
        let script =
            "( trap '' TERM; echo ready; exec sleep 30 >/dev/null ) </dev/null 2>/dev/null & \
                      sleep 0.3; exit 7";
        let Started { child, stdout, .. } = start(&sh(script), None, &env).expect("spawn");
        let pgid = child.id();
        let finished = AtomicBool::new(false);
        let mut got = Vec::new();
        let code = supervise(
            child,
            stdout,
            |m| {
                got.push(m);
                true
            },
            &finished,
            Duration::from_millis(500),
        );
        assert_eq!(code, Some(7), "the adapter's own exit code");
        assert!(finished.load(Ordering::SeqCst));
        assert_eq!(got, vec![line("ready")]);
        wait_until("helper reaped", || !group_alive(pgid));
    }

    #[cfg(unix)]
    fn run_to_end(launch: &Launch, env: &EnvPlan) -> Vec<AcpMessage> {
        let Started {
            mut child, stdout, ..
        } = start(launch, None, env).expect("spawn");
        let mut got = Vec::new();
        pump_stdout(stdout, MAX_LINE_BYTES, |m| {
            got.push(m);
            true
        });
        assert_eq!(child.wait().unwrap().code(), Some(0), "{got:?}");
        got
    }

    // leader 收到 SIGTERM 就退出並被回收，同群組裡忽略 SIGTERM、已關掉 stdio 的
    // helper 仍活著：grace 之後要以探測群組的結果補上 SIGKILL。
    #[cfg(unix)]
    #[test]
    fn real_kill_reaches_a_helper_that_outlives_its_leader() {
        let env = plan_env(std::env::var_os("PATH"), None, None, None);
        let script = "trap 'exit 0' TERM; \
                      ( trap '' TERM; echo ready; exec sleep 30 >/dev/null ) </dev/null 2>/dev/null & \
                      wait";
        let Started {
            mut child, stdout, ..
        } = start(&sh(script), None, &env).expect("spawn");
        let pgid = child.id();
        let mut got = Vec::new();
        pump_stdout(stdout, MAX_LINE_BYTES, |m| {
            if m == line("ready") {
                terminate_group(pgid, Duration::from_secs(1));
            }
            got.push(m);
            true
        });
        assert_eq!(got, vec![line("ready")]);
        assert_eq!(
            child.wait().unwrap().code(),
            Some(0),
            "leader exited through its TERM trap"
        );
        assert!(
            group_alive(pgid),
            "helper ignored SIGTERM and is still alive"
        );
        wait_until("helper killed after the grace period", || {
            !group_alive(pgid)
        });
    }

    // agent 完全不讀 stdin：大量寫入只會排隊（不阻塞），kill 照樣立刻返回並結束
    // 行程；pipe 斷掉後寫入執行緒自行結束。
    #[cfg(unix)]
    #[test]
    fn real_kill_works_while_the_stdin_writer_is_blocked() {
        let env = plan_env(std::env::var_os("PATH"), None, None, None);
        let Started {
            mut child,
            stdin,
            stdout,
            ..
        } = start(&sh("exec sleep 30"), None, &env).expect("spawn");
        let q = StdinQueue::spawn(stdin, MAX_QUEUED_WRITE_BYTES);
        let big = "x".repeat(1024 * 1024);
        let begun = std::time::Instant::now();
        for _ in 0..4 {
            q.enqueue(big.clone()).unwrap();
        }
        assert!(
            begun.elapsed() < Duration::from_secs(1),
            "enqueue does not wait for the agent"
        );
        // 4 MiB 遠大於 pipe 緩衝：寫入執行緒此刻卡在 write 上。
        assert!(q.queued.load(Ordering::SeqCst) > 0);

        let begun = std::time::Instant::now();
        kill_tree(child.id(), &AtomicBool::new(false));
        assert!(
            begun.elapsed() < Duration::from_millis(200),
            "kill returns promptly"
        );
        pump_stdout(stdout, MAX_LINE_BYTES, |_| true);
        assert_eq!(child.wait().unwrap().code(), None, "killed by a signal");
        wait_until(
            "writer saw the broken pipe",
            || matches!(q.enqueue("y".to_string()), Err(e) if e.contains("closed")),
        );
    }

    // kill_tree 終止整個行程群組：背景的孫行程也握著 stdout，它沒死就不會 EOF。
    #[cfg(unix)]
    #[test]
    fn real_kill_tree_terminates_grandchildren() {
        let env = plan_env(std::env::var_os("PATH"), None, None, None);
        let Started {
            mut child, stdout, ..
        } = start(&sh("sleep 30 & echo ready; wait"), None, &env).expect("spawn");
        let finished = Arc::new(AtomicBool::new(false));
        let pid = child.id();
        let begun = std::time::Instant::now();
        let mut got = Vec::new();
        pump_stdout(stdout, MAX_LINE_BYTES, |m| {
            if m == line("ready") {
                kill_tree(pid, &finished);
            }
            got.push(m);
            true
        });
        let status = child.wait().unwrap();
        finished.store(true, Ordering::SeqCst);
        assert_eq!(got, vec![line("ready")]);
        assert_eq!(status.code(), None, "killed by a signal");
        assert!(
            begun.elapsed() < Duration::from_secs(10),
            "sleep 30 was killed too"
        );
    }
}
