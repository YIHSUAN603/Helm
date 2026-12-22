// Hook 事件接收器：CLI agent（Claude Code / Codex）的 hook 程序繼承 PTY 的
// HELM_SESSION_ID / HELM_EVENT_PORT 環境變數，把 hook stdin 的 JSON POST 回
// 這裡（POST /hook?session=<id>&source=<cli>），轉成 `agent://hook` 事件給前端。
// 只綁 127.0.0.1、隨機 port；任何請求一律回 200——hook 程序絕不能因 Helm 而失敗。
//
// 光靠 127.0.0.1 + 隨機 port 擋不住偽造：本機任何程序掃得到 port，瀏覽器裡的
// 網頁也能對 127.0.0.1 發 text/plain 的 POST（不觸發 CORS 預檢）。偽造一個
// PermissionRequest 就能讓 Helm 跳出假的審批提示與桌面通知。所以每條 PTY 各產
// 一組隨機 token，經 HELM_EVENT_TOKEN 注入，hook 程序以 X-Helm-Token header 帶回；
// 不符者丟棄。用 header 而非 query：網頁要帶自訂 header 必須先過 CORS 預檢
// （OPTIONS），而這裡只收 POST，預檢必然失敗。
//
// 事件屬於哪個 session 由 token 反查（session_tokens.rs），不看 query 自稱的
// `session=`：全域共用一組 token 時，任何一個 PTY 裡的程式都能替別的 session
// 偽造審批提示。query 的 session 仍可帶（舊的轉發腳本都會帶），但與 token 反查
// 的結果不符時整筆丟棄。
//
// 同一個 listener 也服務 helm-ctl 的 POST /ctl（見 ctl.rs）。兩者規則刻意不同：
// /hook 一律回 200 空內容、在 listener 上同步處理；/ctl 要等前端回覆，所以驗完
// token 就交給另一條執行緒，絕不能讓一個等待中的 helm-ctl 請求卡住 hook 事件。
//
// 要被丟棄的請求也不能卡住 listener：tiny_http 的 Request 在 drop 時，會把
// Content-Length 宣稱、但還沒讀的 body 讀完丟掉（EqualReader 的 Drop），而且 socket
// 沒有讀取逾時。在 listener 上回應一個「宣稱 1MB、一個 byte 都不送」的未授權請求，
// listener 就永遠停在那次 drop 裡，之後所有 hook 事件都進不來。所以凡是 body 沒讀完
// 的請求，回應與 drop 都交給固定數量的 DrainPool 執行緒（見下）。
use std::io::Read;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::ctl::{self, CtlState, EmitFn};
use crate::session_tokens::SessionTokens;

/// 單次 POST body 上限：hook payload（tool_input / statusline JSON）遠小於此，
/// 上限只是擋本機惡意/失控程序灌爆記憶體。
const MAX_BODY_BYTES: u64 = 256 * 1024;

/// hook 程序帶回 token 用的 header 名稱（與 scripts/ 下的轉發腳本一致）。
const TOKEN_HEADER: &str = "X-Helm-Token";

/// DrainPool 的執行緒數。數量固定，所以掛著不送 body 的連線再多也只會佔住這幾條，
/// 不會無限開執行緒；全部被佔住時後續工作在佇列裡排隊，listener 照樣不受影響。
const DRAIN_WORKERS: usize = 4;

type DrainJob = Box<dyn FnOnce() + Send>;

/// 專門「回應並 drop 可能 body 還沒讀完的請求」的固定執行緒池。
///
/// 進來的工作都是要被丟棄（或已處理完、只剩回應）的請求，晚一點回應無妨；重點是
/// drop 時可能無限期阻塞的那一步不能發生在 listener 上。佇列本身不設上限：每筆
/// 工作背後都是對方真的開著的一條 TCP 連線（tiny_http 也已為它佔了一條連線執行緒），
/// 佇列只多佔一個 Request 的記憶體，不會比連線本身更貴。合法 hook 請求的 body 一定
/// 讀完，在 listener 上直接回應，不經過這裡，所以不會排在被卡住的工作後面。
#[derive(Clone)]
pub(crate) struct DrainPool {
    tx: mpsc::Sender<DrainJob>,
}

impl DrainPool {
    pub(crate) fn new(workers: usize) -> Self {
        let (tx, rx) = mpsc::channel::<DrainJob>();
        let rx = Arc::new(Mutex::new(rx));
        for _ in 0..workers {
            let rx = Arc::clone(&rx);
            std::thread::spawn(move || loop {
                // 鎖只包住 recv：工作本身在鎖外執行，一條卡住不影響其他條取下一筆。
                let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                match job {
                    Ok(job) => job(),
                    Err(_) => break, // 所有 Sender 都已 drop（server 結束）
                }
            });
        }
        Self { tx }
    }

    pub(crate) fn run(&self, job: impl FnOnce() + Send + 'static) {
        let _ = self.tx.send(Box::new(job));
    }
}

/// drop 這個請求時是否可能被迫讀完一段還沒送來的 body。Content-Length 為 0 或沒有
/// （chunked 的 Decoder 沒有 drop 時讀完的行為）都不會；body 已讀到底的也不會。
pub(crate) fn may_block_on_drop(request: &tiny_http::Request, body_consumed: bool) -> bool {
    !body_consumed && request.body_length().is_some_and(|n| n > 0)
}

/// Managed state：已綁定的 port（0 = 未啟動，PTY spawn 時不注入）與每條 PTY 的
/// hook token 表（pty_spawn 登記、PTY 結束時註銷）。
#[derive(Default)]
pub struct HookServer {
    port: AtomicU16,
    tokens: SessionTokens,
}

impl HookServer {
    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }

    /// session id → HELM_EVENT_TOKEN 的對應表。
    pub fn tokens(&self) -> &SessionTokens {
        &self.tokens
    }
}

/// 32 bytes 的作業系統亂數，hex 編碼。helm-ctl 的 per-session token 也用這個產生。
pub(crate) fn generate_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("random token failed: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// 比對時間不隨「前幾個字元相同」而變的字串比較。本機攻擊面很小，但這是零成本。
pub(crate) fn token_matches(given: &str, expected: &str) -> bool {
    given.len() == expected.len()
        && given
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0
}

/// 發給前端的事件內容；payload 原樣轉交（正規化在前端純函式做，可單元測試）。
#[derive(Serialize, Clone)]
struct HookEvent {
    #[serde(rename = "sessionId")]
    session_id: String,
    source: String,
    payload: serde_json::Value,
}

/// 啟動 listener 執行緒並記下綁定的 port。失敗只回 Err 讓呼叫端記 log——
/// 沒有 hook server 時 app 仍正常運作（agent 偵測退回 viewport 掃描）。
/// `ctl` 是 helm-ctl 的 token／等待表，/ctl 請求在這個 listener 上分流過去。
pub fn start(app: AppHandle, state: &HookServer, ctl: CtlState) -> Result<(), String> {
    let server = tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("bind failed: {e}"))?;
    let port = server.server_addr().to_ip().ok_or("no ip addr")?.port();
    state.port.store(port, Ordering::Relaxed);
    // token 由 pty_spawn 逐條產生；拿不到亂數的那條 PTY 不注入 token，它的 hook
    // 轉發會被丟棄——絕不退回成不驗證的接收器。
    let tokens = state.tokens.clone();

    let ctl_app = app.clone();
    let emit_ctl: EmitFn = std::sync::Arc::new(move |event| {
        ctl_app
            .emit(ctl::REQUEST_EVENT, event)
            .map_err(|e| e.to_string())
    });
    let drain = DrainPool::new(DRAIN_WORKERS);
    std::thread::spawn(move || {
        serve(server, &tokens, &ctl, &emit_ctl, &drain, |event| {
            let _ = app.emit("agent://hook", event);
        });
    });
    Ok(())
}

/// listener 迴圈：/ctl 交給 ctl.rs（它會另開執行緒），其餘走 hook 流程——先轉發
/// 事件再回 200 空內容。body 沒讀完的請求（未授權、路徑不對、缺 session…）改由
/// DrainPool 回應，對外一樣是 200 空內容，只是 drop 時的阻塞不會落在 listener 上。
fn serve(
    server: tiny_http::Server,
    tokens: &SessionTokens,
    ctl: &CtlState,
    emit_ctl: &EmitFn,
    drain: &DrainPool,
    emit_hook: impl Fn(HookEvent),
) {
    for mut request in server.incoming_requests() {
        if request_path(request.url()) == ctl::CTL_PATH {
            ctl::accept(request, ctl, emit_ctl, drain);
            continue;
        }
        let (event, body_consumed) = parse_hook(&mut request, tokens);
        if let Some(event) = event {
            emit_hook(event);
        }
        if may_block_on_drop(&request, body_consumed) {
            drain.run(move || {
                let _ = request.respond(tiny_http::Response::empty(200));
            });
        } else {
            let _ = request.respond(tiny_http::Response::empty(200));
        }
    }
}

/// URL 去掉 query 之後的路徑。
fn request_path(url: &str) -> &str {
    url.split_once('?').map_or(url, |(path, _)| path)
}

/// 驗證並解析請求；非 POST /hook、token 不符、query 的 session 與 token 不符、
/// 壞 JSON 都回 None（丟棄）。
#[cfg(test)]
fn parse_request(request: &mut tiny_http::Request, tokens: &SessionTokens) -> Option<HookEvent> {
    parse_hook(request, tokens).0
}

/// 同 parse_request，另回傳 body 是否已讀到底（決定能不能在 listener 上回應）。
fn parse_hook(
    request: &mut tiny_http::Request,
    tokens: &SessionTokens,
) -> (Option<HookEvent>, bool) {
    if *request.method() != tiny_http::Method::Post {
        return (None, false);
    }
    // 先驗 token 再讀 body：偽造的請求連 256KB 的讀取額度都不給。這也是單執行緒
    // listener 不被拖住的關鍵——header 由 tiny_http 自己的執行緒解析，body 才在
    // 這條執行緒上讀；不帶正確 token 的慢速連線根本走不到讀 body 這一步。
    // 事件屬於哪個 session 只由 token 決定（見檔頭）。
    let Some(session_id) = request
        .headers()
        .iter()
        .filter(|h| h.field.equiv(TOKEN_HEADER))
        .find_map(|h| tokens.session_for(h.value.as_str()))
    else {
        return (None, false);
    };
    let url = request.url().to_string();
    let (path, query) = url.split_once('?').unwrap_or((url.as_str(), ""));
    if path != "/hook" {
        return (None, false);
    }
    let mut claimed_session = None;
    let mut source = None;
    for pair in query.split('&') {
        match pair.split_once('=') {
            Some(("session", v)) if !v.is_empty() => claimed_session = Some(v),
            Some(("source", v)) if !v.is_empty() => source = Some(v.to_string()),
            _ => {}
        }
    }
    // query 自稱的 session 與 token 不符：拿別人的 session 名義送事件，整筆丟棄。
    // 在讀 body 之前判斷，理由同上方的 token 驗證。
    if claimed_session.is_some_and(|claimed| claimed != session_id) {
        return (None, false);
    }

    // 讀成 bytes 再轉 UTF-8：read_to_string 遇到非 UTF-8 會中途停下，留下沒讀完的
    // body；read_to_end 一定讀到上限或 EOF，才能正確判斷 body 是否已讀完。
    let mut bytes = Vec::new();
    let read_ok = request
        .as_reader()
        .take(MAX_BODY_BYTES)
        .read_to_end(&mut bytes)
        .is_ok();
    // 超過上限的 body 只讀了前段，剩下的仍會在 drop 時被讀完。
    let consumed = read_ok
        && request
            .body_length()
            .is_none_or(|n| n as u64 <= MAX_BODY_BYTES);
    if !read_ok {
        return (None, consumed);
    }
    // Windows PowerShell 5.1 的 pipe 有時會在 body 前加 UTF-8 BOM（見測試
    // accepts_powershell_51_bom_body），serde_json 不認 BOM，會整筆丟棄。
    let event = std::str::from_utf8(&bytes)
        .ok()
        .and_then(|body| serde_json::from_str(body.trim_start_matches('\u{feff}')).ok())
        .map(|payload| HookEvent {
            session_id,
            source: source.unwrap_or_default(),
            payload,
        });
    (event, consumed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpStream;

    const TOKEN: &str = "0123456789abcdef";
    /// 測試用 token 登記給的 session。
    const SESSION: &str = "abc";

    fn test_tokens() -> SessionTokens {
        let tokens = SessionTokens::default();
        tokens.register_token(SESSION, TOKEN);
        tokens
    }

    // 對綁在隨機 port 的 tiny_http server 發真實 HTTP 請求，回傳 parse 結果。
    fn roundtrip(request_text: impl Fn(u16) -> String) -> Option<HookEvent> {
        roundtrip_with(test_tokens(), request_text)
    }

    fn roundtrip_with(
        tokens: SessionTokens,
        request_text: impl Fn(u16) -> String,
    ) -> Option<HookEvent> {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let handle = std::thread::spawn(move || {
            let mut req = server.recv().unwrap();
            let ev = parse_request(&mut req, &tokens);
            let _ = req.respond(tiny_http::Response::empty(200));
            ev
        });
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.write_all(request_text(port).as_bytes()).unwrap();
        let mut buf = [0u8; 128];
        let _ = stream.read(&mut buf); // 等到 200 回應，確保 server 端已處理完
        handle.join().unwrap()
    }

    fn post_with_headers(path_query: &str, headers: &str, body: &str) -> String {
        format!(
            "POST {path_query} HTTP/1.1\r\nHost: helm\r\n{headers}Content-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    // 帶正確 token 的請求（轉發腳本的正常形態）。
    fn post(path_query: &str, body: &str) -> String {
        post_with_headers(path_query, &format!("X-Helm-Token: {TOKEN}\r\n"), body)
    }

    // 合法 POST：session/source 與 JSON body 都被解析。
    #[test]
    fn parses_valid_hook_post() {
        let ev = roundtrip(|_| {
            post(
                "/hook?session=abc&source=claude-code",
                r#"{"hook_event_name":"Stop"}"#,
            )
        })
        .unwrap();
        assert_eq!(ev.session_id, "abc");
        assert_eq!(ev.source, "claude-code");
        assert_eq!(ev.payload["hook_event_name"], "Stop");
    }

    // 壞 JSON、錯誤路徑都丟棄（server 仍回 200，hook 不因 Helm 失敗）。
    #[test]
    fn drops_bad_requests() {
        assert!(roundtrip(|_| post("/hook?session=abc", "not json")).is_none());
        assert!(roundtrip(|_| post("/other?session=abc", "{}")).is_none());
    }

    // 沒帶 session：由 token 反查。
    #[test]
    fn session_comes_from_the_token_when_the_query_has_none() {
        let ev =
            roundtrip(|_| post("/hook?source=codex", r#"{"hook_event_name":"Stop"}"#)).unwrap();
        assert_eq!(ev.session_id, SESSION);
        assert_eq!(ev.source, "codex");
    }

    // 拿自己的 token 以別的 session 名義送：丟棄。這是全域 token 時代可以偽造
    // 別人審批提示的那條路。
    #[test]
    fn drops_events_claiming_another_session() {
        let tokens = test_tokens();
        tokens.register_token("other", "fedcba9876543210");
        let body = r#"{"hook_event_name":"PermissionRequest"}"#;
        assert!(roundtrip_with(tokens.clone(), |_| post("/hook?session=other", body)).is_none());
        // 對方用自己的 token 送自己的 session 照常收。
        let ev = roundtrip_with(tokens, |_| {
            post_with_headers(
                "/hook?session=other",
                "X-Helm-Token: fedcba9876543210\r\n",
                body,
            )
        })
        .unwrap();
        assert_eq!(ev.session_id, "other");
    }

    // PTY 結束、token 註銷之後，同一組 token 不再被接受。
    #[test]
    fn unregistered_tokens_are_rejected() {
        let tokens = test_tokens();
        tokens.unregister_if(SESSION, TOKEN);
        assert!(roundtrip_with(tokens, |_| post("/hook?session=abc", "{}")).is_none());
    }

    // 缺 token、token 錯、只差一個字元、長度不同都丟棄；header 名稱不分大小寫。
    #[test]
    fn requires_matching_token_header() {
        let body = r#"{"hook_event_name":"PermissionRequest"}"#;
        let q = "/hook?session=abc&source=codex";
        assert!(roundtrip(|_| post_with_headers(q, "", body)).is_none());
        assert!(roundtrip(|_| post_with_headers(q, "X-Helm-Token: nope\r\n", body)).is_none());
        assert!(roundtrip(|_| {
            post_with_headers(q, "X-Helm-Token: 0123456789abcdeF\r\n", body)
        })
        .is_none());
        assert!(roundtrip(|_| {
            post_with_headers(q, "X-Helm-Token: 0123456789abcdef0\r\n", body)
        })
        .is_none());
        // 放在 query 裡不算：token 只認 header（見檔頭的 CORS 說明）。
        assert!(
            roundtrip(|_| { post_with_headers(&format!("{q}&token={TOKEN}"), "", body) }).is_none()
        );
        let ev = roundtrip(|_| post_with_headers(q, &format!("x-helm-token: {TOKEN}\r\n"), body))
            .unwrap();
        assert_eq!(ev.source, "codex");
    }

    // Windows PowerShell 5.1 把字串 pipe 給 curl.exe 時，在某些啟動情境下即使
    // $OutputEncoding 設成無 BOM 的 UTF-8，仍會在 body 前加 BOM、尾端加 CRLF
    // （實測：由另一個程序以 pipe 直接啟動 helm-hook.ps1 時會；由 Codex 0.163
    // 啟動時不會；pwsh 7 都不會）。觸發條件沒有釐清，所以 server 端一律容忍。
    #[test]
    fn accepts_powershell_51_bom_body() {
        let ev = roundtrip(|_| {
            post(
                "/hook?session=abc&source=codex",
                "\u{feff}{\"hook_event_name\":\"Stop\"}\r\n",
            )
        })
        .unwrap();
        assert_eq!(ev.payload["hook_event_name"], "Stop");
    }

    // 同一個 listener 上：/hook 照舊回 200 空內容並轉發事件；/ctl 分流到 ctl.rs，
    // 回 JSON；/ctl 帶 hook token 不算數。
    #[test]
    fn serve_routes_ctl_and_keeps_hook_behavior() {
        use std::sync::mpsc;
        use std::sync::Arc;
        use std::time::Duration;

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let ctl_state = CtlState::default();
        let ctl_token = ctl_state.register("session-a").unwrap();
        let replier = ctl_state.clone();
        let emit_ctl: EmitFn = Arc::new(move |ev| {
            replier.reply(
                &ev.req_id,
                serde_json::json!({"ok": true, "result": {"caller": ev.caller}}),
            );
            Ok(())
        });
        let (hook_tx, hook_rx) = mpsc::channel();
        std::thread::spawn(move || {
            serve(
                server,
                &test_tokens(),
                &ctl_state,
                &emit_ctl,
                &DrainPool::new(2),
                move |ev| {
                    let _ = hook_tx.send(ev);
                },
            );
        });

        let exchange = |raw: String| -> String {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            stream.write_all(raw.as_bytes()).unwrap();
            let mut out = Vec::new();
            let mut buf = [0u8; 1024];
            // 讀到 header 結束且 body 長度齊全為止（keep-alive 連線不會給 EOF）。
            loop {
                let n = stream.read(&mut buf).unwrap();
                assert!(n > 0);
                out.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&out).to_string();
                if let Some((head, body)) = text.split_once("\r\n\r\n") {
                    let len: usize = head
                        .to_ascii_lowercase()
                        .lines()
                        .find_map(|l| {
                            l.strip_prefix("content-length: ")
                                .map(|v| v.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    if body.len() >= len {
                        return text;
                    }
                }
            }
        };

        let hook = exchange(post(
            "/hook?session=abc&source=codex",
            r#"{"hook_event_name":"Stop"}"#,
        ));
        assert!(hook.starts_with("HTTP/1.1 200"), "{hook}");
        assert!(
            hook.to_ascii_lowercase().contains("content-length: 0"),
            "{hook}"
        );
        let ev = hook_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(ev.session_id, "abc");

        let ctl_body = r#"{"v":1,"cmd":"list"}"#;
        let ok = exchange(post_with_headers(
            "/ctl",
            &format!("X-Helm-Ctl-Token: {ctl_token}\r\n"),
            ctl_body,
        ));
        assert!(ok.starts_with("HTTP/1.1 200"), "{ok}");
        assert!(
            ok.ends_with(r#"{"ok":true,"result":{"caller":"session-a"}}"#),
            "{ok}"
        );

        // hook token 打 /ctl：401，也不會被當成 hook 事件轉發。
        let denied = exchange(post("/ctl", ctl_body));
        assert!(denied.starts_with("HTTP/1.1 401"), "{denied}");
        assert!(denied.contains("unauthorized"), "{denied}");
        assert!(hook_rx.recv_timeout(Duration::from_millis(200)).is_err());
    }

    // DrainPool 的兩條執行緒都在等 body、另有一筆等待處理時，合法 hook 仍須 emit。
    #[test]
    fn hung_discarded_requests_do_not_block_valid_hooks() {
        use std::sync::mpsc;
        use std::time::Duration;

        const TEST_DRAIN_WORKERS: usize = 2;
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let ctl_state = CtlState::default();
        let emit_ctl: EmitFn = Arc::new(|_| Ok(()));
        let (hook_tx, hook_rx) = mpsc::channel();
        std::thread::spawn(move || {
            serve(
                server,
                &test_tokens(),
                &ctl_state,
                &emit_ctl,
                &DrainPool::new(TEST_DRAIN_WORKERS),
                move |ev| {
                    let _ = hook_tx.send(ev);
                },
            );
        });

        let hung_heads = [
            // 未授權
            "POST /hook?session=x HTTP/1.1\r\nHost: helm\r\nContent-Length: 1048576\r\n\r\n".to_string(),
            // 授權但 session 與 token 不符（body 同樣沒讀）
            format!("POST /hook?session=other HTTP/1.1\r\nHost: helm\r\nX-Helm-Token: {TOKEN}\r\nContent-Length: 1048576\r\n\r\n"),
            // /ctl 未授權
            "POST /ctl HTTP/1.1\r\nHost: helm\r\nContent-Length: 1048576\r\n\r\n".to_string(),
        ];
        // Including the valid hook, stay within tiny_http's four initial connection workers.
        let mut hung = Vec::new();
        for (index, head) in hung_heads.iter().enumerate() {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.write_all(head.as_bytes()).unwrap();
            if index < TEST_DRAIN_WORKERS {
                // Confirm each drain worker has responded before leaving it waiting for the body.
                s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut status = [0; b"HTTP/1.1 200".len()];
                s.read_exact(&mut status).unwrap();
                assert_eq!(&status, b"HTTP/1.1 200");
            }
            hung.push(s); // 保持連線不關，body 永遠不送
        }

        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(
                post(
                    "/hook?session=abc&source=codex",
                    r#"{"hook_event_name":"Stop"}"#,
                )
                .as_bytes(),
            )
            .unwrap();
        let ev = hook_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("listener must not be blocked by hung requests");
        assert_eq!(ev.session_id, SESSION);
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut buf = [0u8; 64];
        let n = stream.read(&mut buf).unwrap();
        assert!(String::from_utf8_lossy(&buf[..n]).starts_with("HTTP/1.1 200"));
        drop(hung);
    }

    // body 是否讀完的判斷：沒有 Content-Length 或為 0 都不會在 drop 時阻塞。
    #[test]
    fn parse_hook_reports_body_consumption() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let handle = std::thread::spawn(move || {
            let tokens = test_tokens();
            let mut results = Vec::new();
            for _ in 0..3 {
                let mut req = server.recv().unwrap();
                let (ev, consumed) = parse_hook(&mut req, &tokens);
                results.push((ev.is_some(), consumed, may_block_on_drop(&req, consumed)));
                let _ = req.respond(tiny_http::Response::empty(200));
            }
            results
        });
        for raw in [
            post("/hook?session=abc", r#"{"a":1}"#),
            post_with_headers("/hook?session=abc", "", r#"{"a":1}"#),
            post("/hook?session=abc", "not json"),
        ] {
            let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
            s.write_all(raw.as_bytes()).unwrap();
            let mut buf = [0u8; 64];
            let _ = s.read(&mut buf);
        }
        assert_eq!(
            handle.join().unwrap(),
            [
                (true, true, false),  // 合法：讀完
                (false, false, true), // 未授權：沒讀，交給 DrainPool
                (false, true, false), // 壞 JSON：讀完了才發現，listener 上回應即可
            ]
        );
    }

    #[test]
    fn generated_tokens_are_long_and_distinct() {
        let a = generate_token().unwrap();
        let b = generate_token().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}
