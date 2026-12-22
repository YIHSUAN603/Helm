// ACP 輸入框的本機輔助指令。這些指令都不經過 agent：
// - `composer_run_shell`：`!` shell 模式，在 session 的 cwd 以非互動 shell 執行一行指令。
// - `composer_list_files`：`@` 檔案提及的候選清單（git ls-files；不是 git 專案時改走訪目錄）。
// - `composer_read_lines`：`@path#20-45` 的行範圍內容，路徑限定在 cwd 之內。
// - `composer_edit_text`：Ctrl+E 以外部編輯器編輯草稿。
//
// 執行 shell 指令不是新的權限：webview 本來就能開 PTY 並寫入任意指令。
use base64::Engine;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// shell 指令的執行上限，逾時就終止整個行程樹。
const SHELL_TIMEOUT: Duration = Duration::from_secs(60);
/// stdout 與 stderr 共用的輸出上限（位元組）。超過的部分照樣讀掉丟棄，子行程才不會卡在寫滿的 pipe。
const SHELL_OUTPUT_CAP: usize = 64 * 1024;
/// 指令長度上限：PowerShell 以 -EncodedCommand 傳入（UTF-16 再 base64，約 2.7 倍），
/// Windows 命令列最多 32767 個字元。
const SHELL_COMMAND_CAP: usize = 8 * 1024;
/// 行程結束後最多再等 pipe 讀完多久：背景孫行程可能一直握著 pipe。
const PIPE_DRAIN_GRACE: Duration = Duration::from_secs(2);
/// git ls-files 最多回傳幾個檔案（大型 monorepo 動輒十萬個）。
const GIT_LIST_LIMIT: usize = 20_000;
/// git ls-files 的輸出最多讀多少位元組。
const GIT_LIST_BYTES: u64 = 8 * 1024 * 1024;
/// 非 git 專案走訪目錄時最多收幾個檔案、最多看幾個目錄項目。
const WALK_FILE_LIMIT: usize = 5_000;
const WALK_VISIT_LIMIT: usize = 50_000;
/// 走訪時跳過的目錄（版本控制、相依套件、建置產物、虛擬環境）。
const SKIP_DIRS: [&str; 11] = [
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".turbo",
    ".cache",
];
/// 行範圍內容的上限（位元組）。
const RANGE_TEXT_CAP: usize = 64 * 1024;
/// 為了找到起始行最多掃描多少位元組。
const RANGE_SCAN_CAP: u64 = 16 * 1024 * 1024;
/// 外部編輯器讀回的草稿上限。
const EDITOR_TEXT_CAP: u64 = 1024 * 1024;
/// 編輯器在這段時間內結束且內容沒變，視為「沒有等使用者編輯就返回」（缺少 wait 參數，
/// 或 Windows 11 記事本把檔案開成既有視窗的分頁）。
const EDITOR_EARLY_EXIT: Duration = Duration::from_millis(1500);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Helm 自己的身分變數：開發時 Helm 從 Helm 終端機啟動會繼承到外層 PTY 的值，不能傳下去。
const HELM_KEYS: [&str; 4] = [
    "HELM_SESSION_ID",
    "HELM_EVENT_PORT",
    "HELM_EVENT_TOKEN",
    "HELM_CTL_TOKEN",
];

// ───────────────────────── shell 模式 ─────────────────────────

#[derive(Debug, PartialEq, Clone, Copy)]
enum ShellKind {
    PowerShell,
    Cmd,
    Posix,
}

/// 依執行檔名稱判斷 shell 家族（決定非互動執行要帶哪些參數）。
fn shell_kind(program: &str) -> ShellKind {
    let name = program
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    match name.strip_suffix(".exe").unwrap_or(&name) {
        "pwsh" | "powershell" => ShellKind::PowerShell,
        "cmd" => ShellKind::Cmd,
        _ => ShellKind::Posix,
    }
}

/// PowerShell 前後包裝：輸出改成 UTF-8（預設是 OEM code page，中文會變亂碼），
/// 並讓結束碼反映最後一個原生程式的結束碼，或 cmdlet 失敗時回 1。
const PS_PRELUDE: &str = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n\
$OutputEncoding = [System.Text.Encoding]::UTF8\n\
$global:LASTEXITCODE = 0\n";
const PS_EPILOGUE: &str =
    "\n$helmOk = $?\nif ($LASTEXITCODE) { exit $LASTEXITCODE } elseif (-not $helmOk) { exit 1 }\n";

#[derive(Debug, PartialEq)]
struct ShellInvocation {
    args: Vec<String>,
    /// Windows 經 cmd.exe 時的原始命令列（不經 std 的引號規則）。
    #[cfg_attr(not(windows), allow(dead_code))]
    raw: Option<String>,
}

/// 非互動執行一行指令的參數。PowerShell 用 -EncodedCommand，完全避開命令列引號規則。
fn shell_invocation(program: &str, command: &str) -> ShellInvocation {
    match shell_kind(program) {
        ShellKind::PowerShell => {
            let script = format!("{PS_PRELUDE}{command}{PS_EPILOGUE}");
            let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
            ShellInvocation {
                args: [
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-EncodedCommand",
                ]
                .iter()
                .map(|s| s.to_string())
                .chain([base64::engine::general_purpose::STANDARD.encode(bytes)])
                .collect(),
                raw: None,
            }
        }
        ShellKind::Cmd => ShellInvocation {
            args: Vec::new(),
            raw: Some(format!("/d /s /c \"{command}\"")),
        },
        ShellKind::Posix => ShellInvocation {
            args: vec!["-c".to_string(), command.to_string()],
            raw: None,
        },
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellResult {
    /// 被 signal 終止或逾時時為 None。
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    truncated: bool,
    timed_out: bool,
}

/// 從共用額度取出最多 `want` 位元組，回傳實際取得的量。
fn reserve(budget: &AtomicUsize, want: usize) -> usize {
    budget
        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
            Some(left - left.min(want))
        })
        .map(|left| left.min(want))
        .unwrap_or(0)
}

/// 在背景執行緒讀完一條 pipe：額度內的存進緩衝區，其餘讀掉丟棄。讀完時通知 `done`。
fn capture<R: Read + Send + 'static>(
    pipe: Option<R>,
    budget: Arc<AtomicUsize>,
    cut: Arc<AtomicBool>,
    done: mpsc::Sender<()>,
) -> Arc<Mutex<Vec<u8>>> {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let sink = buffer.clone();
    std::thread::spawn(move || {
        if let Some(mut pipe) = pipe {
            let mut chunk = [0u8; 8192];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let take = reserve(&budget, n);
                        if take > 0 {
                            sink.lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .extend_from_slice(&chunk[..take]);
                        }
                        if take < n {
                            cut.store(true, Ordering::SeqCst);
                        }
                    }
                }
            }
        }
        let _ = done.send(());
    });
    buffer
}

fn run_shell(
    cwd: &str,
    shell: Option<&str>,
    command: &str,
    timeout: Duration,
) -> Result<ShellResult, String> {
    if command.trim().is_empty() {
        return Err("Command is empty".into());
    }
    if command.len() > SHELL_COMMAND_CAP {
        return Err("Command is too long".into());
    }
    if !Path::new(cwd).is_dir() {
        return Err("Working directory does not exist".into());
    }
    let program = shell
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| crate::pty::default_shell_command().0);
    let invocation = shell_invocation(&program, command);
    let mut cmd = Command::new(&program);
    cmd.args(&invocation.args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in HELM_KEYS {
        cmd.env_remove(key);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // 自己的行程群組：逾時時 kill_tree 才收得掉整棵樹。
        cmd.process_group(0);
        if let Some(path) = crate::acp::login_path() {
            cmd.env("PATH", path);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
        if let Some(raw) = &invocation.raw {
            cmd.raw_arg(raw);
        }
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start {program}: {e}"))?;
    let budget = Arc::new(AtomicUsize::new(SHELL_OUTPUT_CAP));
    let cut = Arc::new(AtomicBool::new(false));
    let (done, finished) = mpsc::channel();
    let stdout = capture(
        child.stdout.take(),
        budget.clone(),
        cut.clone(),
        done.clone(),
    );
    let stderr = capture(child.stderr.take(), budget, cut.clone(), done);
    let deadline = Instant::now() + timeout;
    let (status, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (Some(status), false),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            Ok(None) => {
                crate::acp::kill_tree(child.id(), &AtomicBool::new(false));
                let _ = child.kill();
                let _ = child.wait();
                break (None, true);
            }
            Err(e) => return Err(e.to_string()),
        }
    };
    let grace = Instant::now() + PIPE_DRAIN_GRACE;
    for _ in 0..2 {
        if finished
            .recv_timeout(grace.saturating_duration_since(Instant::now()))
            .is_err()
        {
            break;
        }
    }
    let text = |buffer: &Arc<Mutex<Vec<u8>>>| {
        String::from_utf8_lossy(&buffer.lock().unwrap_or_else(|e| e.into_inner())).into_owned()
    };
    Ok(ShellResult {
        exit_code: status.and_then(|s| s.code()),
        stdout: text(&stdout),
        stderr: text(&stderr),
        truncated: cut.load(Ordering::SeqCst),
        timed_out,
    })
}

#[tauri::command]
pub async fn composer_run_shell(
    cwd: String,
    command: String,
    shell: Option<String>,
) -> Result<ShellResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_shell(&cwd, shell.as_deref(), &command, SHELL_TIMEOUT)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────── @ 檔案清單 ─────────────────────────

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    /// 相對於 cwd、以 `/` 分隔的路徑。
    files: Vec<String>,
    truncated: bool,
    git: bool,
}

/// 解析 `git ls-files -z` 的輸出（NUL 分隔），最多 `limit` 筆。
fn parse_nul_list(bytes: &[u8], limit: usize) -> (Vec<String>, bool) {
    let mut files = Vec::new();
    for item in bytes.split(|b| *b == 0).filter(|item| !item.is_empty()) {
        if files.len() == limit {
            return (files, true);
        }
        if let Ok(path) = std::str::from_utf8(item) {
            files.push(path.to_string());
        }
    }
    (files, false)
}

/// 在 git 專案內列出追蹤中與未忽略的檔案；不是 git 專案（或沒有 git）時回 None。
fn git_files(cwd: &Path) -> Option<(Vec<String>, bool)> {
    let mut child = crate::git::git(cwd)
        .args(["ls-files", "-co", "--exclude-standard", "-z"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()?
        .take(GIT_LIST_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let over = bytes.len() as u64 > GIT_LIST_BYTES;
    if over {
        let _ = child.kill();
        // 截在最後一個完整的項目。
        let end = bytes.iter().rposition(|b| *b == 0).unwrap_or(0);
        bytes.truncate(end);
    }
    let ok = child.wait().ok()?.success();
    if !ok && !over {
        return None;
    }
    let (files, truncated) = parse_nul_list(&bytes, GIT_LIST_LIMIT);
    Some((files, truncated || over))
}

fn to_slash(path: &Path) -> String {
    path.components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// 廣度優先走訪目錄（淺層的檔案先收），跳過 SKIP_DIRS 與 symlink。
fn walk_files(root: &Path, file_limit: usize, visit_limit: usize) -> (Vec<String>, bool) {
    let mut queue = VecDeque::from([PathBuf::new()]);
    let mut files = Vec::new();
    let mut visited = 0;
    while let Some(rel) = queue.pop_front() {
        let Ok(read) = std::fs::read_dir(root.join(&rel)) else {
            continue;
        };
        let mut entries: Vec<_> = read.flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            visited += 1;
            if visited > visit_limit {
                return (files, true);
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            let child = rel.join(name);
            if kind.is_dir() {
                if !SKIP_DIRS.contains(&name) {
                    queue.push_back(child);
                }
            } else if kind.is_file() {
                if files.len() == file_limit {
                    return (files, true);
                }
                files.push(to_slash(&child));
            }
        }
    }
    (files, false)
}

fn list_files(cwd: &str) -> Result<FileList, String> {
    let root = Path::new(cwd);
    if !root.is_dir() {
        return Err("Working directory does not exist".into());
    }
    if let Some((files, truncated)) = git_files(root) {
        return Ok(FileList {
            files,
            truncated,
            git: true,
        });
    }
    let (files, truncated) = walk_files(root, WALK_FILE_LIMIT, WALK_VISIT_LIMIT);
    Ok(FileList {
        files,
        truncated,
        git: false,
    })
}

#[tauri::command]
pub async fn composer_list_files(cwd: String) -> Result<FileList, String> {
    tauri::async_runtime::spawn_blocking(move || list_files(&cwd))
        .await
        .map_err(|e| e.to_string())?
}

// ───────────────────────── @path#行範圍 ─────────────────────────

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineRange {
    /// 檔案的絕對路徑（已解析 symlink），給前端組 file URI。
    path: String,
    text: String,
    start: usize,
    /// 實際讀到的最後一行（檔案比要求的短時會小於要求的 end）。
    end: usize,
    truncated: bool,
}

fn read_lines(cwd: &str, rel: &str, start: usize, end: usize) -> Result<LineRange, String> {
    crate::git::validate_relative(rel)?;
    if start == 0 || end < start {
        return Err("Invalid line range".into());
    }
    let root = Path::new(cwd)
        .canonicalize()
        .map_err(|_| "Working directory does not exist".to_string())?;
    let file = root
        .join(rel)
        .canonicalize()
        .map_err(|_| "File not found".to_string())?;
    // 相對路徑本身不含 `..`，但路徑上的 symlink 仍可能指到 cwd 外面。
    if !file.starts_with(&root) {
        return Err("File is outside the working directory".into());
    }
    if !file.is_file() {
        return Err("Not a file".into());
    }
    let mut reader = BufReader::new(
        File::open(&file)
            .map_err(|e| e.to_string())?
            .take(RANGE_SCAN_CAP),
    );
    let mut out = Vec::new();
    let mut line = Vec::new();
    let mut number = 0;
    let mut last = 0;
    let mut truncated = false;
    loop {
        line.clear();
        if reader
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?
            == 0
        {
            break;
        }
        number += 1;
        if number < start {
            continue;
        }
        if line.contains(&0) {
            return Err("Binary file".into());
        }
        if out.len() + line.len() > RANGE_TEXT_CAP {
            truncated = true;
            if out.is_empty() {
                // 單一行就超過上限：保留前段，避免整段都送不出去。
                line.truncate(RANGE_TEXT_CAP);
                out.extend_from_slice(&line);
                last = number;
            }
            break;
        }
        out.extend_from_slice(&line);
        last = number;
        if number >= end {
            break;
        }
    }
    if last == 0 {
        return Err("Line range is outside the file".into());
    }
    Ok(LineRange {
        path: crate::launch::strip_unc(file)
            .to_string_lossy()
            .into_owned(),
        text: String::from_utf8_lossy(&out).into_owned(),
        start,
        end: last,
        truncated,
    })
}

#[tauri::command]
pub async fn composer_read_lines(
    cwd: String,
    path: String,
    start: usize,
    end: usize,
) -> Result<LineRange, String> {
    tauri::async_runtime::spawn_blocking(move || read_lines(&cwd, &path, start, end))
        .await
        .map_err(|e| e.to_string())?
}

// ───────────────────────── 外部編輯器 ─────────────────────────

/// 把編輯器指令拆成 argv：空白分隔，單、雙引號可以包住含空白的部分。
/// 反斜線是一般字元（Windows 路徑）。
fn split_command_line(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in input.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => current.push(c),
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                started = true;
            }
            None if c.is_whitespace() => {
                if started {
                    args.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            None => {
                current.push(c);
                started = true;
            }
        }
    }
    if started {
        args.push(current);
    }
    args
}

/// 編輯器的決定順序：設定欄位 → VISUAL → EDITOR → Windows 記事本。都沒有時回 None。
fn editor_command(
    setting: Option<&str>,
    visual: Option<&str>,
    editor: Option<&str>,
    windows: bool,
) -> Option<Vec<String>> {
    [setting, visual, editor]
        .into_iter()
        .flatten()
        .map(split_command_line)
        .find(|argv| argv.first().is_some_and(|program| !program.is_empty()))
        .or_else(|| windows.then(|| vec!["notepad.exe".to_string()]))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    text: String,
    /// 編輯器很快就結束、內容也沒變：多半是少了 wait 參數。
    returned_early: bool,
}

fn temp_prompt_file(text: &str) -> Result<PathBuf, String> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|e| format!("random file name failed: {e}"))?;
    let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let path = std::env::temp_dir().join(format!("helm-prompt-{name}.md"));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    Ok(path)
}

fn run_editor(
    argv: &[String],
    path: &Path,
    cwd: Option<&str>,
    original: &str,
) -> Result<EditResult, String> {
    let mut args = argv[1..].to_vec();
    args.push(path.to_string_lossy().into_owned());
    let mut cmd = crate::acp::resolved_command(&argv[0], &args, cwd)?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        // `code` 這類 npm／cmd shim 經 cmd.exe 啟動，不加這個會閃出主控台視窗。
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let started = Instant::now();
    let status = cmd
        .status()
        .map_err(|e| format!("Could not start editor {}: {e}", argv[0]))?;
    let elapsed = started.elapsed();
    if !status.success() {
        return Err(match status.code() {
            Some(code) => format!("Editor exited with code {code}"),
            None => "Editor was terminated".to_string(),
        });
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|e| e.to_string())?
        .take(EDITOR_TEXT_CAP + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > EDITOR_TEXT_CAP {
        return Err("Edited text is too large".into());
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
    Ok(EditResult {
        returned_early: elapsed < EDITOR_EARLY_EXIT && text == original,
        text,
    })
}

fn edit_text(text: &str, setting: Option<&str>, cwd: Option<&str>) -> Result<EditResult, String> {
    let visual = std::env::var("VISUAL").ok();
    let editor = std::env::var("EDITOR").ok();
    let argv = editor_command(setting, visual.as_deref(), editor.as_deref(), cfg!(windows))
        .ok_or_else(|| "no_editor".to_string())?;
    let cwd = cwd.filter(|dir| Path::new(dir).is_dir());
    let path = temp_prompt_file(text)?;
    let result = run_editor(&argv, &path, cwd, text);
    let _ = std::fs::remove_file(&path);
    result
}

#[tauri::command]
pub async fn composer_edit_text(
    text: String,
    editor: Option<String>,
    cwd: Option<String>,
) -> Result<EditResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        edit_text(&text, editor.as_deref(), cwd.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_shell() -> &'static str {
        if cfg!(windows) {
            "powershell.exe"
        } else {
            "/bin/sh"
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let mut bytes = [0u8; 6];
        getrandom::fill(&mut bytes).unwrap();
        let name: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("helm-composer-{tag}-{name}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn shell_kind_follows_the_executable_name() {
        assert_eq!(shell_kind("pwsh.exe"), ShellKind::PowerShell);
        assert_eq!(
            shell_kind(r"C:\Windows\System32\WindowsPowerShell\v1.0\PowerShell.EXE"),
            ShellKind::PowerShell
        );
        assert_eq!(shell_kind("cmd.exe"), ShellKind::Cmd);
        assert_eq!(shell_kind("/bin/zsh"), ShellKind::Posix);
        assert_eq!(shell_kind("bash"), ShellKind::Posix);
    }

    #[test]
    fn powershell_command_is_encoded_and_wrapped() {
        let invocation = shell_invocation("pwsh", "echo \"hi\"");
        assert_eq!(
            &invocation.args[..4],
            [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-EncodedCommand"
            ]
        );
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&invocation.args[4])
            .unwrap();
        let units: Vec<u16> = bytes
            .chunks(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let script = String::from_utf16(&units).unwrap();
        assert!(script.starts_with(PS_PRELUDE));
        assert!(script.contains("\necho \"hi\"\n"));
        assert!(script.ends_with(PS_EPILOGUE));
        assert_eq!(shell_invocation("/bin/sh", "ls -la").args, ["-c", "ls -la"]);
        assert_eq!(
            shell_invocation("cmd.exe", "dir").raw.as_deref(),
            Some("/d /s /c \"dir\"")
        );
    }

    #[test]
    fn shared_budget_never_overdraws() {
        let budget = AtomicUsize::new(10);
        assert_eq!(reserve(&budget, 4), 4);
        assert_eq!(reserve(&budget, 8), 6);
        assert_eq!(reserve(&budget, 1), 0);
    }

    #[test]
    fn shell_runs_in_cwd_and_reports_exit_code() {
        let dir = temp_dir("shell");
        std::fs::write(dir.join("marker.txt"), "x").unwrap();
        let listing = if cfg!(windows) {
            "Get-ChildItem -Name; [Console]::Error.WriteLine('oops'); exit 3"
        } else {
            "ls; echo oops >&2; exit 3"
        };
        let result = run_shell(
            dir.to_str().unwrap(),
            Some(test_shell()),
            listing,
            Duration::from_secs(30),
        )
        .unwrap();
        assert!(result.stdout.contains("marker.txt"), "{result:?}");
        assert!(result.stderr.contains("oops"), "{result:?}");
        assert_eq!(result.exit_code, Some(3));
        assert!(!result.timed_out);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn shell_output_is_utf8() {
        let dir = temp_dir("utf8");
        let result = run_shell(
            dir.to_str().unwrap(),
            Some(test_shell()),
            "echo 中文輸出",
            Duration::from_secs(30),
        )
        .unwrap();
        assert!(result.stdout.contains("中文輸出"), "{result:?}");
        assert_eq!(result.exit_code, Some(0));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn shell_output_is_capped() {
        let dir = temp_dir("cap");
        let flood = if cfg!(windows) {
            "'x' * 200000"
        } else {
            "head -c 200000 /dev/zero | tr '\\0' x"
        };
        let result = run_shell(
            dir.to_str().unwrap(),
            Some(test_shell()),
            flood,
            Duration::from_secs(30),
        )
        .unwrap();
        assert!(result.truncated);
        assert!(result.stdout.len() + result.stderr.len() <= SHELL_OUTPUT_CAP);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn shell_times_out() {
        let dir = temp_dir("timeout");
        let sleep = if cfg!(windows) {
            "Start-Sleep -Seconds 20"
        } else {
            "sleep 20"
        };
        let started = Instant::now();
        let result = run_shell(
            dir.to_str().unwrap(),
            Some(test_shell()),
            sleep,
            Duration::from_millis(1500),
        )
        .unwrap();
        assert!(result.timed_out);
        assert_eq!(result.exit_code, None);
        assert!(started.elapsed() < Duration::from_secs(15));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn shell_rejects_bad_input() {
        assert!(run_shell(".", Some(test_shell()), "  ", SHELL_TIMEOUT).is_err());
        assert!(run_shell(
            "/definitely/not/a/dir",
            Some(test_shell()),
            "echo",
            SHELL_TIMEOUT
        )
        .is_err());
        let long = "x".repeat(SHELL_COMMAND_CAP + 1);
        assert!(run_shell(".", Some(test_shell()), &long, SHELL_TIMEOUT).is_err());
    }

    #[test]
    fn nul_list_is_limited() {
        assert_eq!(
            parse_nul_list(b"a\0b/c\0\0", 10),
            (vec!["a".to_string(), "b/c".to_string()], false)
        );
        assert!(parse_nul_list(b"a\0b\0c\0", 2).1);
    }

    #[test]
    fn walk_skips_heavy_directories_and_respects_limits() {
        let dir = temp_dir("walk");
        std::fs::create_dir_all(dir.join("src/deep")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join("README.md"), "").unwrap();
        std::fs::write(dir.join("src/main.rs"), "").unwrap();
        std::fs::write(dir.join("src/deep/x.ts"), "").unwrap();
        std::fs::write(dir.join("node_modules/pkg/index.js"), "").unwrap();
        std::fs::write(dir.join(".git/HEAD"), "").unwrap();
        let (files, truncated) = walk_files(&dir, 100, 1000);
        assert_eq!(files, ["README.md", "src/main.rs", "src/deep/x.ts"]);
        assert!(!truncated);
        let (files, truncated) = walk_files(&dir, 2, 1000);
        assert_eq!(files.len(), 2);
        assert!(truncated);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn line_ranges_stay_inside_cwd() {
        let dir = temp_dir("lines");
        std::fs::create_dir_all(dir.join("inner")).unwrap();
        let body: String = (1..=50).map(|n| format!("line {n}\n")).collect();
        std::fs::write(dir.join("inner/a.txt"), &body).unwrap();
        std::fs::write(dir.join("outside.txt"), "secret\n").unwrap();
        let cwd = dir.join("inner");
        let cwd = cwd.to_str().unwrap();

        let range = read_lines(cwd, "a.txt", 20, 22).unwrap();
        assert_eq!(range.text, "line 20\nline 21\nline 22\n");
        assert_eq!((range.start, range.end, range.truncated), (20, 22, false));
        assert!(Path::new(&range.path).is_absolute());

        let tail = read_lines(cwd, "a.txt", 49, 80).unwrap();
        assert_eq!(tail.end, 50);
        assert!(read_lines(cwd, "a.txt", 60, 70).is_err());
        assert!(read_lines(cwd, "a.txt", 5, 4).is_err());
        assert!(read_lines(cwd, "a.txt", 0, 4).is_err());
        assert!(read_lines(cwd, "../outside.txt", 1, 1).is_err());
        assert!(read_lines(cwd, dir.join("outside.txt").to_str().unwrap(), 1, 1).is_err());
        assert!(read_lines(cwd, "missing.txt", 1, 1).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn line_ranges_reject_binary_files() {
        let dir = temp_dir("binary");
        std::fs::write(dir.join("bin.dat"), b"a\0b\n").unwrap();
        assert!(read_lines(dir.to_str().unwrap(), "bin.dat", 1, 1).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn editor_command_line_is_split_with_quotes() {
        assert_eq!(split_command_line("code --wait"), ["code", "--wait"]);
        assert_eq!(
            split_command_line(r#""C:\Program Files\Editor\ed.exe" -w  'a b'"#),
            [r"C:\Program Files\Editor\ed.exe", "-w", "a b"]
        );
        assert_eq!(split_command_line("   "), Vec::<String>::new());
        assert_eq!(split_command_line("\"\""), [""]);
    }

    #[test]
    fn editor_resolution_order() {
        let pick = |s, v, e, w| editor_command(s, v, e, w).map(|argv| argv.join(" "));
        assert_eq!(
            pick(Some("code --wait"), Some("vim"), Some("nano"), true).as_deref(),
            Some("code --wait")
        );
        assert_eq!(
            pick(Some("  "), Some("subl -w"), Some("nano"), false).as_deref(),
            Some("subl -w")
        );
        assert_eq!(
            pick(None, None, Some("nano"), false).as_deref(),
            Some("nano")
        );
        assert_eq!(pick(None, None, None, true).as_deref(), Some("notepad.exe"));
        assert_eq!(pick(None, None, None, false), None);
    }
}
