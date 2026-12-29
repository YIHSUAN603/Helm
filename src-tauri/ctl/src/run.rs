//! 執行一個解析好的指令：組請求、送出、`wait` 長輪詢、輸出結果、決定 exit code。

use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use crate::args::{
    parse_args, syntax_of, ChildrenMode, Command, Invocation, PromptSource, SendText, WaitCond,
    SYNTAX,
};
use crate::http::{post_ctl, HttpResponse};
use crate::output::{
    exit_code_for, format_children_state, format_error_text, format_session_detail,
    format_session_table, format_wait_errors, format_wait_state, format_workspace_table,
    to_ascii_json,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// §11.2 的請求 body 上限。超過時 CLI 自己先擋下，訊息比 server 回的 `bad_request` 清楚。
pub const MAX_BODY_BYTES: usize = 64 * 1024;
/// 單次長輪詢的上限（§11.6）。server 允許到 60 秒，CLI 刻意用一半，
/// 讓中間的代理或防毒軟體比較不會把閒置連線切斷。
pub const MAX_POLL_MS: u64 = 30_000;
/// `wait` 與 `send` 以外的讀取期限：server 等前端最多 5 秒，多留 10 秒餘裕。
pub const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(15);
/// `send` 的讀取期限：server 等前端最多 30 秒（要等終端機讀完文字才按 Enter）。
pub const SEND_READ_TIMEOUT: Duration = Duration::from_secs(40);
/// `wait` 的讀取期限 = pollMs + 這段餘裕（server 自己是 pollMs + 5 秒）。
pub const WAIT_READ_MARGIN: Duration = Duration::from_secs(10);
/// `new --prompt` 沒給 `--timeout` 時，前端等 agent 就緒的期限（與前端缺省值一致）。
pub const DEFAULT_PROMPT_TIMEOUT_MS: u64 = 120_000;
/// 等第一句送出時，CLI 的整體期限比前端的期限多這麼多：前端到期會自己回報
/// expired，CLI 不該比它先放棄。
const PROMPT_WAIT_MARGIN_MS: u64 = 10_000;
/// server 若立刻回 `matched:false`（理論上不該發生），至少間隔這麼久才再問，避免空轉。
const MIN_POLL_INTERVAL: Duration = Duration::from_millis(250);

/// `new --prompt` 開好 session、但第一句沒送出時印到 stderr 的提醒。
pub const FIRST_MESSAGE_NOT_SENT: &str =
    "helm-ctl: warning: the first message was not sent; check whether the agent is ready to accept input\n";

/// 不在 Helm 終端機裡時的訊息。給人看的輸出一律英文（理由見 `output::human_error_message`）。
pub const NOT_IN_HELM: &str = "must be run inside a Helm terminal";

/// 指令失敗的原因。`code` 是 server 回的錯誤碼，或 CLI 自己的
/// （`unavailable`：連不上；`timeout`：wait 逾時；`bad_response`：回應格式不對；
/// `bad_request`：送出前就知道不合法）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub code: String,
    pub message: String,
}

impl Failure {
    pub fn new(code: &str, message: impl Into<String>) -> Failure {
        Failure {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn exit_code(&self) -> i32 {
        exit_code_for(&self.code)
    }

    fn to_json(&self) -> Value {
        json!({ "code": self.code, "message": self.message })
    }
}

/// 與 Helm 溝通的方式。正式程式用 HTTP；單元測試可以換成假的實作。
pub trait Transport {
    /// 送出一個指令，成功時回傳 `result`。
    fn call(&mut self, cmd: &str, args: Value, read_timeout: Duration) -> Result<Value, Failure>;
}

/// 連線資訊，取自 PTY 環境變數（§11.1）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connection {
    pub port: u16,
    pub token: String,
}

/// 兩個環境變數任一個缺少、空白或格式不對都視為「不在 Helm 終端機裡」。
pub fn connection_from_env(port: Option<String>, token: Option<String>) -> Option<Connection> {
    let port: u16 = port?.trim().parse().ok().filter(|p| *p != 0)?;
    let token = token?.trim().to_string();
    if token.is_empty() {
        return None;
    }
    Some(Connection { port, token })
}

pub struct HttpTransport {
    pub conn: Connection,
}

/// 把 HTTP 回應轉成 `result` 或 `Failure`（§11.2：只看 body 的 `ok`／`error.code`）。
pub fn interpret_response(resp: &HttpResponse) -> Result<Value, Failure> {
    let parsed: Option<Value> = serde_json::from_slice(&resp.body).ok();
    let Some(Value::Object(body)) = parsed else {
        // body 不是 JSON 物件時才退回看狀態碼，例如 server 在讀 body 之前就拒絕。
        return Err(match resp.status {
            401 => Failure::new("unauthorized", "Helm rejected the token"),
            503 => Failure::new("unavailable", "Helm cannot handle the request right now"),
            status => Failure::new(
                "bad_response",
                format!("cannot parse Helm's response (HTTP {status})"),
            ),
        });
    };
    match body.get("ok") {
        Some(Value::Bool(true)) => Ok(body.get("result").cloned().unwrap_or_else(|| json!({}))),
        Some(Value::Bool(false)) => {
            let error = body.get("error");
            let code = error
                .and_then(|e| e.get("code"))
                .and_then(Value::as_str)
                .unwrap_or("bad_response");
            let message = error
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("");
            Err(Failure::new(code, message))
        }
        _ => Err(Failure::new(
            "bad_response",
            "Helm's response has no ok field",
        )),
    }
}

impl Transport for HttpTransport {
    fn call(&mut self, cmd: &str, args: Value, read_timeout: Duration) -> Result<Value, Failure> {
        let body = to_ascii_json(&json!({ "v": 1, "cmd": cmd, "args": args }));
        if body.len() > MAX_BODY_BYTES {
            return Err(Failure::new(
                "bad_request",
                format!(
                    "request body exceeds the {} KB limit",
                    MAX_BODY_BYTES / 1024
                ),
            ));
        }
        let resp = post_ctl(
            self.conn.port,
            &self.conn.token,
            body.as_bytes(),
            read_timeout,
        )
        .map_err(|e| Failure::new("unavailable", e.0))?;
        interpret_response(&resp)
    }
}

/// 只在值存在時放進 args：選填欄位缺省就是「沒給」，交給前端套預設值。
fn put_opt(map: &mut Map<String, Value>, key: &str, value: &Option<String>) {
    if let Some(v) = value {
        map.insert(key.into(), Value::String(v.clone()));
    }
}

fn put_opt_u64(map: &mut Map<String, Value>, key: &str, value: Option<u64>) {
    if let Some(v) = value {
        map.insert(key.into(), json!(v));
    }
}

/// 非 `wait`／`send` 指令的 (cmd, args)，對應 §11.4。
pub fn simple_request(command: &Command) -> Option<(&'static str, Value)> {
    let mut m = Map::new();
    let cmd = match command {
        Command::List {
            workspace,
            children,
        } => {
            put_opt(&mut m, "workspace", workspace);
            m.insert("children".into(), json!(children));
            "list"
        }
        Command::Get { target } => {
            m.insert("target".into(), json!(target));
            "get"
        }
        Command::Workspaces => "workspaces",
        Command::New {
            workspace,
            cwd,
            launcher,
            title,
            name,
            command,
            prompt,
            timeout_ms,
            shared,
            recipe,
            focus,
        } => {
            put_opt(&mut m, "workspace", workspace);
            put_opt(&mut m, "cwd", cwd);
            put_opt(&mut m, "launcher", launcher);
            put_opt(&mut m, "title", title);
            put_opt(&mut m, "name", name);
            put_opt(&mut m, "command", command);
            // prompt 是檔案時這裡還沒讀：perform 會先把它換成 Literal 再呼叫。
            if let Some(PromptSource::Literal(text)) = prompt {
                m.insert("prompt".into(), json!(text));
                m.insert(
                    "promptTimeoutMs".into(),
                    json!(timeout_ms.unwrap_or(DEFAULT_PROMPT_TIMEOUT_MS)),
                );
            }
            // 布林值一律明確送出：前端的缺省值哪天改了，腳本的行為也不會跟著變。
            m.insert("shared".into(), json!(shared));
            m.insert("recipe".into(), json!(recipe));
            m.insert("focus".into(), json!(focus));
            "new"
        }
        Command::Split {
            target,
            dir,
            launcher,
            name,
            focus,
        } => {
            m.insert("target".into(), json!(target));
            m.insert("dir".into(), json!(dir.as_str()));
            put_opt(&mut m, "launcher", launcher);
            put_opt(&mut m, "name", name);
            m.insert("focus".into(), json!(focus));
            "split"
        }
        Command::Keys { target, keys } => {
            m.insert("target".into(), json!(target));
            m.insert("keys".into(), json!(keys));
            "keys"
        }
        Command::Read { target, lines } => {
            m.insert("target".into(), json!(target));
            put_opt_u64(&mut m, "lines", *lines);
            "read"
        }
        Command::Rename { target, title } => {
            m.insert("target".into(), json!(target));
            m.insert("title".into(), json!(title));
            "rename"
        }
        Command::Focus { target } => {
            m.insert("target".into(), json!(target));
            "focus"
        }
        Command::Close { target, tree } => {
            m.insert("target".into(), json!(target));
            m.insert("tree".into(), json!(tree));
            "close"
        }
        Command::Approve { target, seq } | Command::Reject { target, seq } => {
            m.insert("target".into(), json!(target));
            put_opt_u64(&mut m, "seq", *seq);
            if matches!(command, Command::Approve { .. }) {
                "approve"
            } else {
                "reject"
            }
        }
        Command::Wait { .. }
        | Command::WaitOutput { .. }
        | Command::WaitChildren { .. }
        | Command::Send { .. } => return None,
    };
    Some((cmd, Value::Object(m)))
}

/// `wait` 單次長輪詢的 args。
pub fn wait_args(target: &str, until: &[WaitCond], after: Option<u64>, poll_ms: u64) -> Value {
    let mut m = Map::new();
    m.insert("target".into(), json!(target));
    m.insert("until".into(), json!(WaitCond::join(until)));
    put_opt_u64(&mut m, "after", after);
    m.insert("pollMs".into(), json!(poll_ms));
    Value::Object(m)
}

/// 這一輪的 pollMs：有整體期限時取「剩餘時間」與 30 秒的較小值，沒有就固定 30 秒。
pub fn next_poll_ms(remaining: Option<Duration>) -> u64 {
    match remaining {
        Some(r) => (r.as_millis().min(MAX_POLL_MS as u128)) as u64,
        None => MAX_POLL_MS,
    }
}

/// 長輪詢直到條件成立或整體逾時（§4.2、§11.6）。
///
/// `matched:false` 不是錯誤，帶同一個 `after` 再問一次；整體期限到了才回 `timeout`。
/// 期限為 0 時仍會問一次（pollMs 為 0），可以拿來做「現在成立嗎」的即時檢查。
pub fn wait_loop(
    transport: &mut dyn Transport,
    target: &str,
    until: &[WaitCond],
    after: Option<u64>,
    timeout_ms: Option<u64>,
) -> Result<Value, Failure> {
    long_poll(
        transport,
        &WaitCond::join(until),
        timeout_ms,
        |poll_ms, _| wait_args(target, until, after, poll_ms),
    )
}

/// `wait --output` 的長輪詢（§12.4 ④）。沒給 `--since` 時，第一次輪詢由前端定出起點
/// （回應的 `outputCursor`），之後每次帶回，兩次輪詢之間的輸出才不會漏掉。
pub fn wait_output_loop(
    transport: &mut dyn Transport,
    target: &str,
    output: &str,
    since: Option<u64>,
    timeout_ms: Option<u64>,
) -> Result<Value, Failure> {
    long_poll(transport, "output", timeout_ms, |poll_ms, previous| {
        let since = previous
            .and_then(|r| r.get("outputCursor"))
            .and_then(Value::as_u64)
            .or(since);
        let mut m = Map::new();
        m.insert("target".into(), json!(target));
        m.insert("output".into(), json!(output));
        put_opt_u64(&mut m, "since", since);
        m.insert("pollMs".into(), json!(poll_ms));
        Value::Object(m)
    })
}

/// `wait --children` 單次長輪詢的 args。`after` 是上一次回應的 `stateSeqs`。
pub fn wait_children_args(
    mode: ChildrenMode,
    until: &[WaitCond],
    since: Option<u64>,
    after: Option<&Value>,
    poll_ms: u64,
) -> Value {
    let mut m = Map::new();
    m.insert("children".into(), json!(mode.as_str()));
    m.insert("until".into(), json!(WaitCond::join(until)));
    put_opt_u64(&mut m, "since", since);
    if let Some(after) = after {
        m.insert("after".into(), after.clone());
    }
    m.insert("pollMs".into(), json!(poll_ms));
    Value::Object(m)
}

/// `wait --children` 的長輪詢（§12.3 ③）。第一次不帶 after，前端以呼叫者此刻的
/// 子 session 為範圍並回傳各自的 `stateSeqs`；之後每次都把它原樣帶回，範圍與
/// 基準就固定在第一次輪詢的那一刻。有 `since` 時基準就是它，每次原樣送出（前端不會回
/// `stateSeqs`）。
pub fn wait_children_loop(
    transport: &mut dyn Transport,
    mode: ChildrenMode,
    until: &[WaitCond],
    since: Option<u64>,
    timeout_ms: Option<u64>,
) -> Result<Value, Failure> {
    long_poll(
        transport,
        &WaitCond::join(until),
        timeout_ms,
        |poll_ms, previous| {
            let after = previous
                .and_then(|r| r.get("stateSeqs"))
                .filter(|v| v.is_object());
            wait_children_args(mode, until, since, after, poll_ms)
        },
    )
}

/// 長輪詢骨架：`args_for(pollMs, 上一次的回應)` 產生每一輪的 args。
fn long_poll(
    transport: &mut dyn Transport,
    waiting_for: &str,
    timeout_ms: Option<u64>,
    mut args_for: impl FnMut(u64, Option<&Value>) -> Value,
) -> Result<Value, Failure> {
    let deadline = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
    let mut previous: Option<Value> = None;
    loop {
        let started = Instant::now();
        let poll_ms = next_poll_ms(deadline.map(|d| d.saturating_duration_since(started)));
        let result = transport.call(
            "wait",
            args_for(poll_ms, previous.as_ref()),
            Duration::from_millis(poll_ms) + WAIT_READ_MARGIN,
        )?;
        match result.get("matched") {
            Some(Value::Bool(true)) => return Ok(result),
            Some(Value::Bool(false)) => previous = Some(result),
            _ => {
                return Err(Failure::new(
                    "bad_response",
                    "wait response has no matched field",
                ))
            }
        }
        if let Some(d) = deadline {
            if Instant::now() >= d {
                return Err(Failure::new(
                    "timeout",
                    format!("timed out waiting for {waiting_for}"),
                ));
            }
        }
        let elapsed = started.elapsed();
        if elapsed < MIN_POLL_INTERVAL {
            let mut pause = MIN_POLL_INTERVAL - elapsed;
            if let Some(d) = deadline {
                pause = pause.min(d.saturating_duration_since(Instant::now()));
            }
            std::thread::sleep(pause);
        }
    }
}

/// 讀取 `send -` 的 stdin。PowerShell 導管有時會在開頭加 UTF-8 BOM，要去掉，
/// 否則 BOM 會被當成文字送進 agent。
pub fn read_stdin_text(stdin: &mut dyn Read) -> Result<String, Failure> {
    let mut bytes = Vec::new();
    stdin
        .read_to_end(&mut bytes)
        .map_err(|e| Failure::new("bad_request", format!("failed to read stdin: {e}")))?;
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    String::from_utf8(bytes.to_vec())
        .map_err(|_| Failure::new("bad_request", "stdin is not valid UTF-8 text"))
}

/// `--prompt-file` 的內容：UTF-8、去掉開頭的 BOM（Windows 記事本會加）。
fn read_prompt_file(path: &str) -> Result<String, Failure> {
    let bytes = std::fs::read(path).map_err(|e| {
        Failure::new(
            "bad_request",
            format!("cannot read --prompt-file {path}: {e}"),
        )
    })?;
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    let text = String::from_utf8(bytes.to_vec())
        .map_err(|_| Failure::new("bad_request", format!("{path} is not valid UTF-8 text")))?;
    if text.is_empty() {
        return Err(Failure::new("bad_request", format!("{path} is empty")));
    }
    Ok(text)
}

/// `new`：補成絕對路徑的 cwd、讀進來的 prompt 檔，送出後若有第一句就等它塵埃落定，
/// 回傳 `{ id, name, firstMessageSent }`（沒有 prompt 時 firstMessageSent 為 null）。
fn perform_new(
    command: &Command,
    transport: &mut dyn Transport,
    base: impl FnOnce() -> Result<std::path::PathBuf, Failure>,
) -> Result<Value, Failure> {
    let mut resolved = command.clone();
    let Command::New {
        cwd,
        prompt,
        timeout_ms,
        ..
    } = &mut resolved
    else {
        unreachable!("perform_new only handles new");
    };
    if let Some(c) = cwd.as_deref().filter(|c| !Path::new(c).is_absolute()) {
        *cwd = Some(absolutize_cwd(c, &base()?));
    }
    if let Some(PromptSource::File(path)) = prompt {
        *prompt = Some(PromptSource::Literal(read_prompt_file(path)?));
    }
    let has_prompt = prompt.is_some();
    let wait_ms = timeout_ms.unwrap_or(DEFAULT_PROMPT_TIMEOUT_MS) + PROMPT_WAIT_MARGIN_MS;
    let (cmd, args) = simple_request(&resolved).expect("new always maps to a request");
    let mut result = transport.call(cmd, args, DEFAULT_READ_TIMEOUT)?;
    if !has_prompt {
        return Ok(result);
    }
    let id = result
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| Failure::new("bad_response", "new response has no id field"))?
        .to_string();
    let sent = match wait_loop(transport, &id, &[WaitCond::Prompted], None, Some(wait_ms)) {
        Ok(waited) => {
            waited
                .get("session")
                .and_then(|s| s.get("firstMessage"))
                .and_then(Value::as_str)
                == Some("sent")
        }
        // 第一句送出前 session 就關了（例如 worker 跑完自動關閉）：session 確實開過，
        // 算沒送出而不是失敗（§12.3 ②）。
        Err(f) if f.code == "gone" => false,
        Err(f) => return Err(f),
    };
    if let Value::Object(m) = &mut result {
        m.remove("firstMessage");
        m.insert("firstMessageSent".into(), json!(sent));
    }
    Ok(result)
}

/// `new --cwd` 的相對路徑以呼叫者的目前目錄為基準轉成絕對路徑。
///
/// 為什麼由 CLI 做：Helm 不知道腳本當下的工作目錄，前端只接受絕對路徑
/// （收到相對路徑回 `bad_request`）。不做 canonicalize：目錄存不存在由前端檢查，
/// 而且 canonicalize 在 Windows 會加上 `\\?\` 前綴，讓同一個資料夾比對不到 workspace。
pub fn absolutize_cwd(cwd: &str, base: &Path) -> String {
    let path = Path::new(cwd);
    if path.is_absolute() {
        cwd.to_string()
    } else {
        base.join(path).to_string_lossy().into_owned()
    }
}

/// `send --wait` 要等的 session：優先用 send 回傳的 `id`（前端解析後的完整 session id）。
///
/// 為什麼不直接沿用 target：`@active` 之類的別名在 wait 階段會重新解析，使用者中途
/// 切換 session，等到的就是另一個 session。舊版前端的回應沒有 `id`（或不是非空字串）
/// 時才退回原本的 target。
pub fn send_wait_target(send_result: &Value, target: &str) -> String {
    send_result
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or(target)
        .to_string()
}

/// 把指令送出並取得要輸出的結果。`send --wait` 回傳的是 wait 的結果。
fn perform(
    command: &Command,
    transport: &mut dyn Transport,
    stdin: &mut dyn Read,
) -> Result<Value, Failure> {
    match command {
        Command::Wait {
            target,
            until,
            after,
            timeout_ms,
        } => wait_loop(transport, target, until, *after, *timeout_ms),
        Command::WaitOutput {
            target,
            output,
            since,
            timeout_ms,
        } => wait_output_loop(transport, target, output, *since, *timeout_ms),
        Command::WaitChildren {
            mode,
            until,
            since,
            timeout_ms,
        } => wait_children_loop(transport, *mode, until, *since, *timeout_ms),
        Command::Send {
            target,
            text,
            enter,
            paste,
            wait,
            timeout_ms,
        } => {
            let text = match text {
                SendText::Literal(s) => s.clone(),
                SendText::Stdin => read_stdin_text(stdin)?,
            };
            let args = json!({ "target": target, "text": text, "enter": enter, "paste": paste });
            let result = transport.call("send", args, SEND_READ_TIMEOUT)?;
            let Some(until) = wait else {
                return Ok(result);
            };
            // send 回的是寫入「前」的 stateSeq，拿它當 after，
            // 才不會被上一輪殘留的 done 立刻滿足（§4.2 的競態）。
            let after = result
                .get("stateSeq")
                .and_then(Value::as_u64)
                .ok_or_else(|| {
                    Failure::new("bad_response", "send response has no stateSeq field")
                })?;
            let wait_target = send_wait_target(&result, target);
            wait_loop(transport, &wait_target, until, Some(after), *timeout_ms)
        }
        Command::New { .. } => perform_new(command, transport, || {
            std::env::current_dir().map_err(|e| {
                Failure::new(
                    "bad_request",
                    format!("cannot read the current directory to resolve --cwd: {e}"),
                )
            })
        }),
        other => {
            let (cmd, args) = simple_request(other).expect("wait/send are handled above");
            transport.call(cmd, args, DEFAULT_READ_TIMEOUT)
        }
    }
}

/// 成功時給人看的輸出（沒有 `--json` 時）。回傳空字串表示不印任何東西。
pub fn format_success_text(command: &Command, result: &Value) -> String {
    match command {
        Command::List { .. } => format_session_table(result),
        Command::Workspaces => format_workspace_table(result),
        Command::Get { .. } => format_session_detail(result.get("session").unwrap_or(&Value::Null)),
        Command::New { .. } | Command::Split { .. } => {
            match result.get("id").and_then(Value::as_str) {
                Some(id) => format!("{id}\n"),
                None => String::new(),
            }
        }
        Command::Wait { .. } => format_wait_state(result),
        Command::WaitChildren { .. } => format_children_state(result),
        Command::Read { .. } => match result.get("text").and_then(Value::as_str) {
            Some(text) if !text.is_empty() => format!("{text}\n"),
            _ => String::new(),
        },
        Command::Send { wait: Some(_), .. } => format_wait_state(result),
        _ => String::new(),
    }
}

fn report_failure(failure: &Failure, json: bool, err: &mut dyn Write) {
    let text = if json {
        format!("{}\n", to_ascii_json(&failure.to_json()))
    } else {
        format_error_text(&failure.code, &failure.message)
    };
    let _ = err.write_all(text.as_bytes());
}

/// 執行已解析的指令，回傳 exit code。transport 由呼叫端提供，測試因此能換成本地 server。
pub fn execute(
    command: &Command,
    json: bool,
    transport: &mut dyn Transport,
    stdin: &mut dyn Read,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> i32 {
    match perform(command, transport, stdin) {
        Ok(result) => {
            let text = if json {
                format!("{}\n", to_ascii_json(&result))
            } else {
                format_success_text(command, &result)
            };
            let _ = out.write_all(text.as_bytes());
            let _ = out.flush();
            // stdout 只放 id（腳本會 `id=$(helm-ctl new ...)`），沒送出的提醒放 stderr。
            // --json 時腳本自己看 firstMessageSent。exit code 仍是 0：session 確實開好了，
            // 要不要當成失敗由腳本決定（§12.3 ②）。
            if !json && result.get("firstMessageSent") == Some(&Value::Bool(false)) {
                let _ = err.write_all(FIRST_MESSAGE_NOT_SENT.as_bytes());
            }
            let waited = matches!(
                command,
                Command::Wait { .. }
                    | Command::WaitChildren { .. }
                    | Command::Send { wait: Some(_), .. }
            );
            if !json && waited {
                let _ = err.write_all(format_wait_errors(&result).as_bytes());
            }
            0
        }
        Err(failure) => {
            report_failure(&failure, json, err);
            failure.exit_code()
        }
    }
}

pub fn help_text() -> String {
    let mut s = String::from("helm-ctl: control Helm from inside a Helm terminal\n\nUsage:\n");
    for (_, line) in SYNTAX {
        s.push_str("  ");
        s.push_str(line);
        s.push('\n');
    }
    s.push_str(
        "  helm-ctl --help | --version\n\
         \n\
         <target>  full session id, a name given with --name, a unique id prefix of\n\
         \x20         at least 4 characters, @self (this session) or @active (the session on screen)\n\
         --name    stable name for new/split: ASCII letters, digits, . _ -; unique among open sessions\n\
         --children  list/wait: only sessions this session created with new/split;\n\
         \x20           wait --children snapshots them at the first poll (--any: one matches,\n\
         \x20           --all: every one has matched; a closed child counts only for finished/exit)\n\
         --since   wait --children --any: only what changed after the \"cursor\" of an earlier\n\
         \x20         --json result; children created later count, an ended child counts once.\n\
         \x20         wait --output: start from an \"outputCursor\" of new, send, keys or wait\n\
         \x20         (default: now; 0: everything still in the scrollback)\n\
         --output  wait until TEXT appears on one line (plain text, not a full-screen program);\n\
         \x20         fails (exit 1) as soon as the session exits without it\n\
         <key>     enter | esc | tab | up | down | left | right | ctrl+<letter> | one character;\n\
         \x20         esc must be the last key\n\
         read      print the last N lines (default 100, at most 2000)\n\
         --shared  let every session read the new session; otherwise read and wait --output\n\
         \x20         work only on sessions the caller created, directly or indirectly\n\
         --tree    close the session and everything it created, leaves first, the caller last\n\
         --command run CMD instead of a launcher\n\
         --prompt  send TEXT when the agent is ready (OSC 7501 in a terminal, or\n\
         \x20         session/new for ACP). new --json reports firstMessageSent\n\
         <cond>    done | error | finished | waiting | idle | exit | prompted\n\
         \x20         done fails (exit 1) with the reason once the agent errors or exits;\n\
         \x20         finished also accepts those; separate with commas to wait for any of them\n\
         --json    print stable JSON output; scripts should use this (every command accepts it)\n\
         send -    read the text to send from stdin; put text starting with - after --\n\
         send --wait  waits on the session the text was sent to, even if @active changes\n\
         \n\
         Exit codes:\n\
         \x20 0 success   1 other error   2 usage error   3 session not found\n\
         \x20 4 refused   5 wait timed out   6 cannot reach Helm\n",
    );
    s
}

fn usage_text(error: &crate::args::UsageError) -> String {
    let mut s = format!("helm-ctl: {}\n", error.message);
    match error.command.and_then(syntax_of) {
        Some(line) => s.push_str(&format!("Usage: {line}\n")),
        None => {
            s.push_str("Usage:\n");
            for (_, line) in SYNTAX {
                s.push_str(&format!("  {line}\n"));
            }
        }
    }
    s.push_str("Run helm-ctl --help for full usage\n");
    s
}

/// 整支程式的進入點（main.rs 只負責接上真正的環境）。
pub fn main_with(
    args: &[String],
    env_port: Option<String>,
    env_token: Option<String>,
    stdin: &mut dyn Read,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> i32 {
    // 先解析參數再檢查環境：--help／--version 在 Helm 外面也要能用，
    // 用法錯誤也應該優先回報成 exit 2。
    let invocation = match parse_args(args) {
        Ok(inv) => inv,
        Err(e) => {
            let _ = err.write_all(usage_text(&e).as_bytes());
            return 2;
        }
    };
    let (command, json) = match invocation {
        Invocation::Help => {
            let _ = out.write_all(help_text().as_bytes());
            return 0;
        }
        Invocation::Version => {
            let _ = out.write_all(format!("helm-ctl {VERSION}\n").as_bytes());
            return 0;
        }
        Invocation::Run { command, json } => (command, json),
    };
    let Some(conn) = connection_from_env(env_port, env_token) else {
        let failure = Failure::new("unavailable", NOT_IN_HELM);
        if json {
            report_failure(&failure, true, err);
        } else {
            let _ = err.write_all(format!("helm-ctl: {NOT_IN_HELM}\n").as_bytes());
        }
        return 6;
    };
    let mut transport = HttpTransport { conn };
    execute(&command, json, &mut transport, stdin, out, err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::args::SplitDir;
    use std::collections::VecDeque;

    /// 依序回放預先準備的回覆，並記下每一次呼叫。
    struct Script {
        replies: VecDeque<Result<Value, Failure>>,
        calls: Vec<(String, Value, Duration)>,
    }

    impl Script {
        fn new(replies: Vec<Result<Value, Failure>>) -> Script {
            Script {
                replies: replies.into(),
                calls: Vec::new(),
            }
        }
    }

    impl Transport for Script {
        fn call(&mut self, cmd: &str, args: Value, timeout: Duration) -> Result<Value, Failure> {
            self.calls.push((cmd.into(), args, timeout));
            self.replies.pop_front().expect("多出預期外的呼叫")
        }
    }

    fn new_cmd() -> Command {
        Command::New {
            workspace: None,
            cwd: None,
            launcher: None,
            title: None,
            name: Some("w1".into()),
            command: Some("claude".into()),
            prompt: Some(PromptSource::Literal("fix the tests".into())),
            timeout_ms: Some(5_000),
            shared: false,
            recipe: true,
            focus: false,
        }
    }

    #[test]
    fn new_with_prompt_waits_until_prompted() {
        let mut s = Script::new(vec![
            Ok(json!({ "id": "abcd-1", "name": "w1", "firstMessage": "pending" })),
            Ok(json!({ "matched": true, "stateSeq": 1,
                "session": { "id": "abcd-1", "firstMessage": "sent" } })),
        ]);
        let (code, out, err) = exec(&new_cmd(), true, &mut s, "");
        assert_eq!((code, err.as_str()), (0, ""));
        assert_eq!(
            serde_json::from_str::<Value>(out.trim()).unwrap(),
            json!({ "id": "abcd-1", "name": "w1", "firstMessageSent": true })
        );
        assert_eq!(s.calls[0].0, "new");
        assert_eq!(
            s.calls[0].1,
            json!({ "name": "w1", "command": "claude", "prompt": "fix the tests",
                "promptTimeoutMs": 5000, "shared": false, "recipe": true, "focus": false })
        );
        // 以 new 回的 id 等 prompted，不帶 after。
        assert_eq!(s.calls[1].0, "wait");
        assert_eq!(s.calls[1].1["target"], "abcd-1");
        assert_eq!(s.calls[1].1["until"], "prompted");
        assert!(s.calls[1].1.get("after").is_none());
    }

    #[test]
    fn new_with_expired_prompt_warns_on_stderr() {
        let mut s = Script::new(vec![
            Ok(json!({ "id": "abcd-1", "name": null, "firstMessage": "pending" })),
            Ok(json!({ "matched": true, "stateSeq": 0,
                "session": { "id": "abcd-1", "firstMessage": "expired" } })),
        ]);
        let (code, out, err) = exec(&new_cmd(), false, &mut s, "");
        assert_eq!(code, 0);
        assert_eq!(out, "abcd-1\n");
        assert_eq!(err, FIRST_MESSAGE_NOT_SENT);
    }

    #[test]
    fn new_with_prompt_treats_gone_session_as_not_sent() {
        let mut s = Script::new(vec![
            Ok(json!({ "id": "abcd-1", "name": null, "firstMessage": "pending" })),
            Err(Failure::new("gone", "Session abcd-1 has been closed")),
        ]);
        let (code, out, err) = exec(&new_cmd(), false, &mut s, "");
        assert_eq!((code, out.as_str()), (0, "abcd-1\n"));
        assert_eq!(err, FIRST_MESSAGE_NOT_SENT);
    }

    #[test]
    fn new_without_prompt_does_not_wait() {
        let plain = Command::New {
            workspace: None,
            cwd: None,
            launcher: None,
            title: None,
            name: None,
            command: None,
            prompt: None,
            timeout_ms: None,
            shared: false,
            recipe: true,
            focus: false,
        };
        let mut s = Script::new(vec![Ok(
            json!({ "id": "x", "name": null, "firstMessage": null }),
        )]);
        let (code, out, _) = exec(&plain, false, &mut s, "");
        assert_eq!((code, out.as_str()), (0, "x\n"));
        assert_eq!(s.calls.len(), 1);
        assert!(s.calls[0].1.get("prompt").is_none());
    }

    #[test]
    fn wait_children_carries_first_state_seqs() {
        let seqs = json!({ "c1": 3, "c2": 5 });
        let mut s = Script::new(vec![
            Ok(json!({ "matched": false, "changed": [], "gone": [], "stateSeqs": seqs })),
            Ok(json!({ "matched": false, "changed": [], "gone": [], "stateSeqs": seqs })),
            Ok(json!({ "matched": true, "gone": ["c2"], "stateSeqs": seqs,
                "changed": [{ "id": "c1", "name": "w1", "state": "done" }] })),
        ]);
        let cmd = Command::WaitChildren {
            mode: ChildrenMode::All,
            until: vec![WaitCond::Finished],
            since: None,
            timeout_ms: None,
        };
        let (code, out, err) = exec(&cmd, false, &mut s, "");
        assert_eq!((code, err.as_str()), (0, ""));
        assert_eq!(out, "c1 w1 done\nc2 - exit\n");
        assert_eq!(
            s.calls[0].1,
            json!({ "children": "all", "until": "finished", "pollMs": 30000 })
        );
        assert_eq!(s.calls[1].1["after"], seqs);
        assert_eq!(s.calls[2].1["after"], seqs);
        assert!(s.calls[1].1.get("target").is_none());
    }

    #[test]
    fn wait_children_since_resends_the_cursor() {
        let mut s = Script::new(vec![
            Ok(json!({ "matched": false, "changed": [], "gone": [], "cursor": 12 })),
            Ok(json!({ "matched": true, "gone": [], "cursor": 15,
                "changed": [{ "id": "c1", "name": "w1", "state": "waiting" }] })),
        ]);
        let cmd = Command::WaitChildren {
            mode: ChildrenMode::Any,
            until: vec![WaitCond::Finished, WaitCond::Waiting],
            since: Some(9),
            timeout_ms: None,
        };
        let (code, out, _) = exec(&cmd, false, &mut s, "");
        assert_eq!((code, out.as_str()), (0, "c1 w1 waiting\n"));
        for call in &s.calls {
            assert_eq!(
                call.1,
                json!({ "children": "any", "until": "finished,waiting", "since": 9, "pollMs": 30000 })
            );
        }
    }

    #[test]
    fn wait_output_carries_the_first_cursor() {
        let mut s = Script::new(vec![
            Ok(json!({ "matched": false, "session": { "state": null }, "outputCursor": 4 })),
            Ok(json!({ "matched": true, "session": { "state": null }, "outputCursor": 8 })),
        ]);
        let cmd = Command::WaitOutput {
            target: "dev".into(),
            output: "ready".into(),
            since: None,
            timeout_ms: None,
        };
        let (code, out, err) = exec(&cmd, false, &mut s, "");
        assert_eq!((code, out.as_str(), err.as_str()), (0, "", ""));
        assert_eq!(
            s.calls[0].1,
            json!({ "target": "dev", "output": "ready", "pollMs": 30000 })
        );
        assert_eq!(s.calls[1].1["since"], 4);
    }

    #[test]
    fn read_prints_text_and_keys_prints_nothing() {
        let read = Command::Read {
            target: "dev".into(),
            lines: Some(2),
        };
        let mut s = Script::new(vec![Ok(json!({ "id": "x", "text": "a\n後端 PID" }))]);
        assert_eq!(exec(&read, false, &mut s, "").1, "a\n後端 PID\n");
        assert_eq!(s.calls[0].1, json!({ "target": "dev", "lines": 2 }));
        let keys = Command::Keys {
            target: "dev".into(),
            keys: vec!["q".into()],
        };
        let mut s = Script::new(vec![Ok(
            json!({ "id": "x", "stateSeq": 0, "outputCursor": 3 }),
        )]);
        assert_eq!(exec(&keys, false, &mut s, "").1, "");
        assert_eq!(s.calls[0].0, "keys");
        assert_eq!(s.calls[0].1, json!({ "target": "dev", "keys": ["q"] }));
    }

    #[test]
    fn wait_children_times_out() {
        let mut s = Script::new(vec![Ok(
            json!({ "matched": false, "changed": [], "gone": [],
            "stateSeqs": { "c1": 0 } }),
        )]);
        let cmd = Command::WaitChildren {
            mode: ChildrenMode::Any,
            until: vec![WaitCond::Done],
            since: None,
            timeout_ms: Some(0),
        };
        let (code, _, err) = exec(&cmd, false, &mut s, "");
        assert_eq!(code, 5);
        assert!(err.contains("timeout"));
    }

    fn exec(
        command: &Command,
        json: bool,
        script: &mut Script,
        stdin: &str,
    ) -> (i32, String, String) {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = execute(
            command,
            json,
            script,
            &mut stdin.as_bytes(),
            &mut out,
            &mut err,
        );
        (
            code,
            String::from_utf8(out).unwrap(),
            String::from_utf8(err).unwrap(),
        )
    }

    #[test]
    fn connection_requires_both_env_vars() {
        let some = |s: &str| Some(s.to_string());
        assert_eq!(
            connection_from_env(some("4567"), some("abc")),
            Some(Connection {
                port: 4567,
                token: "abc".into()
            })
        );
        assert_eq!(connection_from_env(None, some("abc")), None);
        assert_eq!(connection_from_env(some("4567"), None), None);
        assert_eq!(connection_from_env(some("4567"), some("  ")), None);
        assert_eq!(connection_from_env(some("x"), some("abc")), None);
        assert_eq!(connection_from_env(some("0"), some("abc")), None);
        assert_eq!(connection_from_env(some("70000"), some("abc")), None);
    }

    #[test]
    fn requests_match_contract() {
        let req = |c: Command| simple_request(&c).unwrap();
        assert_eq!(
            req(Command::List {
                workspace: None,
                children: false
            }),
            ("list", json!({ "children": false }))
        );
        assert_eq!(
            req(Command::List {
                workspace: Some("api".into()),
                children: true,
            }),
            ("list", json!({ "workspace": "api", "children": true }))
        );
        assert_eq!(req(Command::Workspaces), ("workspaces", json!({})));
        assert_eq!(
            req(Command::New {
                workspace: None,
                cwd: Some("/r".into()),
                launcher: None,
                title: Some("t".into()),
                name: None,
                command: None,
                prompt: None,
                timeout_ms: None,
                shared: false,
                recipe: false,
                focus: true
            }),
            (
                "new",
                json!({ "cwd": "/r", "title": "t", "shared": false, "recipe": false, "focus": true })
            )
        );
        assert_eq!(
            req(Command::Split {
                target: "a".into(),
                dir: SplitDir::Down,
                launcher: Some("codex".into()),
                name: None,
                focus: false
            }),
            (
                "split",
                json!({ "target": "a", "dir": "down", "launcher": "codex", "focus": false })
            )
        );
        assert_eq!(
            req(Command::Rename {
                target: "a".into(),
                title: "t".into()
            }),
            ("rename", json!({ "target": "a", "title": "t" }))
        );
        assert_eq!(
            req(Command::Focus { target: "a".into() }),
            ("focus", json!({ "target": "a" }))
        );
        assert_eq!(
            req(Command::Close {
                target: "a".into(),
                tree: true,
            }),
            ("close", json!({ "target": "a", "tree": true }))
        );
        assert_eq!(
            req(Command::Approve {
                target: "a".into(),
                seq: Some(7)
            }),
            ("approve", json!({ "target": "a", "seq": 7 }))
        );
        assert_eq!(
            req(Command::Reject {
                target: "a".into(),
                seq: None
            }),
            ("reject", json!({ "target": "a" }))
        );
        assert_eq!(
            wait_args("a", &[WaitCond::Finished], Some(3), 1000),
            json!({ "target": "a", "until": "finished", "after": 3, "pollMs": 1000 })
        );
        assert_eq!(
            wait_args("a", &[WaitCond::Done], None, 30000),
            json!({ "target": "a", "until": "done", "pollMs": 30000 })
        );
    }

    #[test]
    fn relative_cwd_is_joined_onto_base() {
        #[cfg(windows)]
        let (base, abs) = (Path::new(r"C:\work\repo"), r"D:\other");
        #[cfg(not(windows))]
        let (base, abs) = (Path::new("/work/repo"), "/other");
        // 已經是絕對路徑就原樣保留。
        assert_eq!(absolutize_cwd(abs, base), abs);
        // 相對路徑（含 . 與 ..）以 base 為基準 join，不做正規化，交給前端檢查。
        assert_eq!(
            Path::new(&absolutize_cwd("api", base)),
            base.join("api").as_path()
        );
        assert_eq!(
            Path::new(&absolutize_cwd("../lib", base)),
            base.join("../lib").as_path()
        );
        assert_eq!(
            Path::new(&absolutize_cwd(".", base)),
            base.join(".").as_path()
        );
        assert!(Path::new(&absolutize_cwd("sub/dir", base)).is_absolute());
    }

    #[test]
    fn new_sends_absolute_cwd() {
        let mut s = Script::new(vec![Ok(json!({ "id": "x" }))]);
        let new = Command::New {
            workspace: None,
            cwd: Some("sub".into()),
            launcher: None,
            title: None,
            name: None,
            command: None,
            prompt: None,
            timeout_ms: None,
            shared: false,
            recipe: true,
            focus: false,
        };
        assert_eq!(exec(&new, false, &mut s, "").0, 0);
        let sent = s.calls[0].1["cwd"].as_str().unwrap().to_string();
        let expected = std::env::current_dir().unwrap().join("sub");
        assert_eq!(Path::new(&sent), expected.as_path());
        assert!(Path::new(&sent).is_absolute());
    }

    #[test]
    fn poll_ms_is_capped() {
        assert_eq!(next_poll_ms(None), 30_000);
        assert_eq!(next_poll_ms(Some(Duration::from_secs(90))), 30_000);
        assert_eq!(next_poll_ms(Some(Duration::from_millis(1234))), 1234);
        assert_eq!(next_poll_ms(Some(Duration::ZERO)), 0);
    }

    #[test]
    fn interprets_response_bodies() {
        let resp = |status: u16, body: &str| HttpResponse {
            status,
            body: body.as_bytes().to_vec(),
        };
        assert_eq!(
            interpret_response(&resp(200, r#"{"ok":true,"result":{"id":"x"}}"#)),
            Ok(json!({ "id": "x" }))
        );
        assert_eq!(
            interpret_response(&resp(200, r#"{"ok":true}"#)),
            Ok(json!({}))
        );
        // HTTP 狀態碼只供參考：body 說了算。
        assert_eq!(
            interpret_response(&resp(
                200,
                r#"{"ok":false,"error":{"code":"stale","message":"m"}}"#
            )),
            Err(Failure::new("stale", "m"))
        );
        assert_eq!(
            interpret_response(&resp(
                401,
                r#"{"ok":false,"error":{"code":"unauthorized","message":"no"}}"#
            ))
            .unwrap_err()
            .exit_code(),
            6
        );
        assert_eq!(
            interpret_response(&resp(401, "")).unwrap_err().code,
            "unauthorized"
        );
        assert_eq!(
            interpret_response(&resp(503, "")).unwrap_err().code,
            "unavailable"
        );
        assert_eq!(
            interpret_response(&resp(200, "not json")).unwrap_err().code,
            "bad_response"
        );
        assert_eq!(
            interpret_response(&resp(200, r#"{"result":{}}"#))
                .unwrap_err()
                .code,
            "bad_response"
        );
        assert_eq!(
            interpret_response(&resp(200, r#"{"ok":false}"#))
                .unwrap_err()
                .code,
            "bad_response"
        );
    }

    #[test]
    fn list_outputs_table_or_json() {
        let result = json!({ "sessions": [{ "id": "1234567890", "title": "t", "state": "done",
            "workspace": { "id": "w", "name": "W" }, "agent": null }] });
        let mut s = Script::new(vec![Ok(result.clone())]);
        let (code, out, err) = exec(
            &Command::List {
                workspace: None,
                children: false,
            },
            false,
            &mut s,
            "",
        );
        assert_eq!((code, err.as_str()), (0, ""));
        assert_eq!(
            out.lines()
                .nth(1)
                .unwrap()
                .split_whitespace()
                .take(3)
                .collect::<Vec<_>>(),
            ["12345678", "-", "done"]
        );
        assert_eq!(s.calls[0].2, DEFAULT_READ_TIMEOUT);

        let mut s = Script::new(vec![Ok(result.clone())]);
        let (code, out, _) = exec(
            &Command::List {
                workspace: None,
                children: false,
            },
            true,
            &mut s,
            "",
        );
        assert_eq!(code, 0);
        assert_eq!(serde_json::from_str::<Value>(out.trim()).unwrap(), result);
    }

    #[test]
    fn new_prints_id_and_silent_commands_print_nothing() {
        let new = Command::New {
            workspace: None,
            cwd: None,
            launcher: None,
            title: None,
            name: None,
            command: None,
            prompt: None,
            timeout_ms: None,
            shared: false,
            recipe: true,
            focus: false,
        };
        let mut s = Script::new(vec![Ok(json!({ "id": "abc-123" }))]);
        assert_eq!(
            exec(&new, false, &mut s, ""),
            (0, "abc-123\n".into(), String::new())
        );

        let mut s = Script::new(vec![Ok(json!({}))]);
        let focus = Command::Focus { target: "a".into() };
        assert_eq!(
            exec(&focus, false, &mut s, ""),
            (0, String::new(), String::new())
        );
        let mut s = Script::new(vec![Ok(json!({}))]);
        assert_eq!(
            exec(&focus, true, &mut s, ""),
            (0, "{}\n".into(), String::new())
        );
    }

    #[test]
    fn errors_map_to_exit_codes_and_stderr() {
        let get = Command::Get {
            target: "zzzz".into(),
        };
        let mut s = Script::new(vec![Err(Failure::new(
            "not_found",
            "no session matches zzzz",
        ))]);
        let (code, out, err) = exec(&get, false, &mut s, "");
        assert_eq!(code, 3);
        assert_eq!(out, "");
        assert_eq!(err, "helm-ctl: no session matches zzzz (not_found)\n");

        // 舊版前端回中文訊息：給人看的輸出改用錯誤碼對應的英文，維持純 ASCII。
        let mut s = Script::new(vec![Err(Failure::new(
            "not_found",
            "沒有符合 zzzz 的 session",
        ))]);
        let (code, _, err) = exec(&get, false, &mut s, "");
        assert_eq!(code, 3);
        assert_eq!(err, "helm-ctl: no matching session (not_found)\n");

        let mut s = Script::new(vec![Err(Failure::new("self_influence", "不能核准自己"))]);
        let approve = Command::Approve {
            target: "@self".into(),
            seq: None,
        };
        let (code, out, err) = exec(&approve, true, &mut s, "");
        assert_eq!((code, out.as_str()), (4, ""));
        let e: Value = serde_json::from_str(err.trim()).unwrap();
        assert_eq!(
            e,
            json!({ "code": "self_influence", "message": "不能核准自己" })
        );
        assert!(err.is_ascii());
    }

    #[test]
    fn send_reads_stdin_and_waits_after_returned_seq() {
        let send = Command::Send {
            target: "abcd".into(),
            text: SendText::Stdin,
            enter: true,
            paste: true,
            wait: Some(vec![WaitCond::Done]),
            timeout_ms: None,
        };
        let done = json!({ "matched": true, "session": { "state": "done" }, "stateSeq": 12 });
        // 舊版前端的 send 回應沒有 id：wait 退回原本的 target。
        let mut s = Script::new(vec![
            Ok(json!({ "stateSeq": 10 })),
            Ok(json!({ "matched": false, "session": { "state": "thinking" }, "stateSeq": 11 })),
            Ok(done.clone()),
        ]);
        let (code, out, err) = exec(&send, false, &mut s, "\u{feff}第一行\n第二行");
        assert_eq!((code, out.as_str(), err.as_str()), (0, "done\n", ""));
        assert_eq!(
            s.calls[0].1,
            json!({ "target": "abcd", "text": "第一行\n第二行", "enter": true, "paste": true })
        );
        for call in &s.calls[1..] {
            assert_eq!(call.0, "wait");
            assert_eq!(
                call.1,
                json!({ "target": "abcd", "until": "done", "after": 10, "pollMs": 30000 })
            );
            assert_eq!(call.2, Duration::from_millis(30_000) + WAIT_READ_MARGIN);
        }

        // 沒有 --wait 時只送一次，什麼都不印。
        let plain = Command::Send {
            target: "abcd".into(),
            text: SendText::Literal("ls".into()),
            enter: false,
            paste: false,
            wait: None,
            timeout_ms: None,
        };
        let mut s = Script::new(vec![Ok(json!({ "stateSeq": 3 }))]);
        assert_eq!(
            exec(&plain, false, &mut s, ""),
            (0, String::new(), String::new())
        );
        assert_eq!(s.calls.len(), 1);
    }

    #[test]
    fn send_rejects_invalid_stdin() {
        let send = Command::Send {
            target: "abcd".into(),
            text: SendText::Stdin,
            enter: false,
            paste: false,
            wait: None,
            timeout_ms: None,
        };
        let mut s = Script::new(vec![]);
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = execute(
            &send,
            false,
            &mut s,
            &mut &b"\xff\xfe"[..],
            &mut out,
            &mut err,
        );
        assert_eq!(code, 1);
        assert!(s.calls.is_empty());
        assert!(String::from_utf8(err).unwrap().contains("UTF-8"));
    }

    #[test]
    fn send_wait_target_prefers_resolved_id() {
        assert_eq!(
            send_wait_target(&json!({ "id": "3f2a-full-id", "stateSeq": 1 }), "@active"),
            "3f2a-full-id"
        );
        // 舊版前端沒有 id，或 id 不是非空字串：退回原本的 target。
        assert_eq!(
            send_wait_target(&json!({ "stateSeq": 1 }), "@active"),
            "@active"
        );
        assert_eq!(send_wait_target(&json!({ "id": "" }), "abcd"), "abcd");
        assert_eq!(send_wait_target(&json!({ "id": 7 }), "abcd"), "abcd");
        assert_eq!(send_wait_target(&json!({ "id": null }), "abcd"), "abcd");
    }

    #[test]
    fn send_wait_locks_onto_resolved_session() {
        // @active 在 wait 階段可能已經指向別的 session，所以 wait 要帶 send 解析出的 id。
        let send = Command::Send {
            target: "@active".into(),
            text: SendText::Literal("go".into()),
            enter: true,
            paste: false,
            wait: Some(vec![WaitCond::Done]),
            timeout_ms: None,
        };
        let mut s = Script::new(vec![
            Ok(json!({ "id": "3f2a9b7c-full", "stateSeq": 4 })),
            Ok(json!({ "matched": false, "session": { "state": "thinking" }, "stateSeq": 5 })),
            Ok(json!({ "matched": true, "session": { "state": "done" }, "stateSeq": 6 })),
        ]);
        let (code, out, err) = exec(&send, false, &mut s, "");
        assert_eq!((code, out.as_str(), err.as_str()), (0, "done\n", ""));
        assert_eq!(s.calls[0].1["target"], "@active");
        for call in &s.calls[1..] {
            assert_eq!(call.0, "wait");
            assert_eq!(call.1["target"], "3f2a9b7c-full");
            assert_eq!(call.1["after"], 4);
        }

        // 沒有 --wait 時，--json 原樣印出 send 的 result（含 id）。
        let plain = Command::Send {
            target: "@active".into(),
            text: SendText::Literal("go".into()),
            enter: false,
            paste: false,
            wait: None,
            timeout_ms: None,
        };
        let result = json!({ "id": "3f2a9b7c-full", "stateSeq": 4 });
        let mut s = Script::new(vec![Ok(result.clone())]);
        let (code, out, _) = exec(&plain, true, &mut s, "");
        assert_eq!(code, 0);
        assert_eq!(serde_json::from_str::<Value>(out.trim()).unwrap(), result);
    }

    #[test]
    fn send_wait_without_state_seq_is_bad_response() {
        let send = Command::Send {
            target: "abcd".into(),
            text: SendText::Literal("x".into()),
            enter: false,
            paste: false,
            wait: Some(vec![WaitCond::Idle]),
            timeout_ms: None,
        };
        let mut s = Script::new(vec![Ok(json!({}))]);
        let (code, _, err) = exec(&send, false, &mut s, "");
        assert_eq!(code, 1);
        assert!(err.contains("stateSeq"));
    }

    #[test]
    fn wait_times_out_with_exit_5() {
        let wait = Command::Wait {
            target: "abcd".into(),
            until: vec![WaitCond::Done],
            after: Some(5),
            timeout_ms: Some(0),
        };
        let mut s = Script::new(vec![Ok(
            json!({ "matched": false, "session": null, "stateSeq": 5 }),
        )]);
        let (code, out, err) = exec(&wait, true, &mut s, "");
        assert_eq!((code, out.as_str()), (5, ""));
        assert_eq!(
            serde_json::from_str::<Value>(err.trim()).unwrap()["code"],
            "timeout"
        );
        // 期限為 0 仍然會問一次，pollMs 為 0。
        assert_eq!(s.calls.len(), 1);
        assert_eq!(s.calls[0].1["pollMs"], 0);
    }

    #[test]
    fn wait_gone_session_and_missing_matched() {
        let wait = Command::Wait {
            target: "abcd".into(),
            until: vec![WaitCond::Exit],
            after: None,
            timeout_ms: None,
        };
        let mut s = Script::new(vec![Ok(
            json!({ "matched": true, "session": null, "stateSeq": 9 }),
        )]);
        assert_eq!(
            exec(&wait, false, &mut s, ""),
            (0, "exit\n".into(), String::new())
        );

        let mut s = Script::new(vec![Err(Failure::new("gone", "session 已經關閉"))]);
        assert_eq!(exec(&wait, false, &mut s, "").0, 3);

        let mut s = Script::new(vec![Ok(json!({ "session": null }))]);
        assert_eq!(exec(&wait, false, &mut s, "").0, 1);
    }

    fn main_capture(
        args: &[&str],
        port: Option<&str>,
        token: Option<&str>,
    ) -> (i32, String, String) {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let mut out = Vec::new();
        let mut err = Vec::new();
        let code = main_with(
            &args,
            port.map(String::from),
            token.map(String::from),
            &mut &b""[..],
            &mut out,
            &mut err,
        );
        (
            code,
            String::from_utf8(out).unwrap(),
            String::from_utf8(err).unwrap(),
        )
    }

    #[test]
    fn main_outside_helm_exits_6() {
        let (code, out, err) = main_capture(&["list"], None, None);
        assert_eq!((code, out.as_str()), (6, ""));
        assert_eq!(err, "helm-ctl: must be run inside a Helm terminal\n");
        assert!(err.is_ascii());
        let (code, _, err) = main_capture(&["list", "--json"], Some("123"), None);
        assert_eq!(code, 6);
        let e: Value = serde_json::from_str(err.trim()).unwrap();
        assert_eq!(e["code"], "unavailable");
        assert_eq!(e["message"], NOT_IN_HELM);
    }

    #[test]
    fn main_help_version_and_usage_work_outside_helm() {
        let (code, out, _) = main_capture(&["--help"], None, None);
        assert_eq!(code, 0);
        // 給人看的輸出一律英文（PowerShell 擷取時 cp950 會把中文解碼成亂碼）。
        assert!(out.is_ascii(), "{out}");
        for (_, line) in SYNTAX {
            assert!(out.contains(line));
        }
        let (code, out, _) = main_capture(&["--version"], None, None);
        assert_eq!((code, out), (0, format!("helm-ctl {VERSION}\n")));
        // 用法錯誤優先於「不在 Helm 裡」。
        let (code, out, err) = main_capture(&["wait", "abcd"], None, None);
        assert_eq!((code, out.as_str()), (2, ""));
        assert!(err.contains("--until"));
        assert!(err.contains("Usage: helm-ctl wait <target>"));
        assert!(err.is_ascii(), "{err}");
        let (code, _, err) = main_capture(&[], None, None);
        assert_eq!(code, 2);
        assert!(err.contains("helm-ctl approve"));
    }

    #[test]
    fn version_matches_main_app() {
        // helm-ctl 和 Helm 一起發佈，版號必須跟主程式的 Cargo.toml 一致。
        let manifest = include_str!("../../Cargo.toml");
        let line = manifest
            .lines()
            .find(|l| l.starts_with("version = "))
            .expect("主程式 Cargo.toml 的 version");
        assert_eq!(line, format!("version = \"{VERSION}\""));
    }
}
