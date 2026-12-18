//! 整合測試：開一個本地 TcpListener 假裝成 Helm，實際跑 HTTP client 與 wait 迴圈。
//!
//! 刻意不去執行 target/debug/helm-ctl(.exe)：那個檔案會被 tauri-build 的 externalBin
//! 複製覆寫（見 src-tauri/build.rs），測試結果會取決於建置順序。改成呼叫 lib 的
//! `main_with`，走的是和執行檔完全相同的程式路徑（main.rs 只負責接上 argv 與 env）。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

/// server 收到的一個請求。
#[derive(Debug)]
struct Received {
    request_line: String,
    headers: Vec<(String, String)>,
    body: Value,
}

impl Received {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// 回應的框法，三種都要驗證。
#[derive(Clone, Copy)]
enum Framing {
    ContentLength,
    Chunked,
    Eof,
}

fn read_request(stream: &mut TcpStream) -> Received {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut request_line = String::new();
    reader.read_line(&mut request_line).unwrap();
    let mut headers = Vec::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        let (n, v) = line.split_once(':').unwrap();
        headers.push((n.trim().to_string(), v.trim().to_string()));
    }
    let len: usize = headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case("content-length"))
        .map(|(_, v)| v.parse().unwrap())
        .unwrap_or(0);
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).unwrap();
    Received {
        request_line: request_line.trim_end().to_string(),
        headers,
        body: serde_json::from_slice(&body).unwrap(),
    }
}

fn write_response(stream: &mut TcpStream, status: u16, body: &str, framing: Framing) {
    let mut raw = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\n");
    match framing {
        Framing::ContentLength => {
            raw.push_str(&format!("Content-Length: {}\r\n\r\n{body}", body.len()));
        }
        Framing::Chunked => {
            raw.push_str("Transfer-Encoding: chunked\r\n\r\n");
            // 拆成兩個 chunk，確認 client 會把它們接起來。
            let mid = body.len() / 2;
            let (a, b) = body.split_at(mid);
            for part in [a, b] {
                if !part.is_empty() {
                    raw.push_str(&format!("{:x}\r\n{part}\r\n", part.len()));
                }
            }
            raw.push_str("0\r\n\r\n");
        }
        Framing::Eof => {
            raw.push_str("Connection: close\r\n\r\n");
            raw.push_str(body);
        }
    }
    // 分兩次寫、中間停一下，讓 client 必須處理「資料分批到達」。
    let bytes = raw.as_bytes();
    let split = bytes.len() / 2;
    stream.write_all(&bytes[..split]).unwrap();
    stream.flush().unwrap();
    thread::sleep(Duration::from_millis(5));
    stream.write_all(&bytes[split..]).unwrap();
    stream.flush().unwrap();
}

/// 啟動假的 Helm：每個連線依序回放一個 (status, body, framing)，回放完就結束。
/// 收到的請求透過 channel 交回測試檢查。
fn spawn_server(replies: Vec<(u16, Value, Framing)>) -> (u16, mpsc::Receiver<Received>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        for (status, body, framing) in replies {
            let (mut stream, _) = listener.accept().unwrap();
            let received = read_request(&mut stream);
            tx.send(received).unwrap();
            write_response(&mut stream, status, &body.to_string(), framing);
            // 離開作用域就關閉連線；Eof 框法靠這個結束 body。
        }
    });
    (port, rx)
}

fn run_cli(args: &[&str], port: u16, stdin: &[u8]) -> (i32, String, String) {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let mut out = Vec::new();
    let mut err = Vec::new();
    let code = helm_ctl::main_with(
        &args,
        Some(port.to_string()),
        Some("tok-123".into()),
        &mut &stdin[..],
        &mut out,
        &mut err,
    );
    (
        code,
        String::from_utf8(out).unwrap(),
        String::from_utf8(err).unwrap(),
    )
}

fn session(state: &str) -> Value {
    json!({
        "id": "3f2a9b7c-0000-0000-0000-000000000000", "title": "worker", "active": false,
        "restored": false, "workspace": { "id": "default", "name": "Default" }, "cwd": null,
        "agent": { "id": "claude-code", "label": "Claude Code" }, "state": state,
        "stateSince": 1, "stateSeq": 3, "stalled": false, "prompt": null,
        "usage": { "cost": null, "tokensIn": null, "tokensOut": null, "contextLeftPercent": null }
    })
}

#[test]
fn list_over_each_framing() {
    for framing in [Framing::ContentLength, Framing::Chunked, Framing::Eof] {
        let result = json!({ "sessions": [session("done")] });
        let (port, rx) = spawn_server(vec![(
            200,
            json!({ "ok": true, "result": result }),
            framing,
        )]);
        let (code, out, err) = run_cli(&["list", "--json", "--workspace", "工作區"], port, b"");
        assert_eq!((code, err.as_str()), (0, ""));
        assert_eq!(serde_json::from_str::<Value>(out.trim()).unwrap(), result);

        let req = rx.recv().unwrap();
        assert_eq!(req.request_line, "POST /ctl HTTP/1.1");
        assert_eq!(req.header("X-Helm-Ctl-Token"), Some("tok-123"));
        assert_eq!(req.header("Content-Type"), Some("application/json"));
        assert_eq!(req.header("Connection"), Some("close"));
        assert_eq!(
            req.body,
            json!({ "v": 1, "cmd": "list", "args": { "workspace": "工作區", "children": false } })
        );
    }
}

#[test]
fn error_response_maps_to_exit_code() {
    let (port, _rx) = spawn_server(vec![(
        200,
        json!({ "ok": false, "error": { "code": "ambiguous", "message": "more than one session matches 3f2a" } }),
        Framing::ContentLength,
    )]);
    let (code, out, err) = run_cli(&["get", "3f2a"], port, b"");
    assert_eq!((code, out.as_str()), (3, ""));
    assert_eq!(
        err,
        "helm-ctl: more than one session matches 3f2a (ambiguous)\n"
    );
}

#[test]
fn non_ascii_error_message_falls_back_to_english() {
    // 舊版前端回中文訊息：給人看的 stderr 改用錯誤碼對應的英文（PowerShell 以 cp950
    // 擷取時才不會變亂碼）；--json 則保留原訊息，以 \uXXXX 跳脫。
    let body = json!({ "ok": false, "error": { "code": "ambiguous", "message": "有多個 session 符合 3f2a" } });
    let (port, _rx) = spawn_server(vec![
        (200, body.clone(), Framing::ContentLength),
        (200, body, Framing::ContentLength),
    ]);
    let (code, _, err) = run_cli(&["get", "3f2a"], port, b"");
    assert_eq!(code, 3);
    assert_eq!(err, "helm-ctl: more than one session matches (ambiguous)\n");

    let (code, _, err) = run_cli(&["get", "3f2a", "--json"], port, b"");
    assert_eq!(code, 3);
    assert!(err.is_ascii(), "{err}");
    let e: Value = serde_json::from_str(err.trim()).unwrap();
    assert_eq!(e["message"], "有多個 session 符合 3f2a");
}

#[test]
fn unauthorized_status_maps_to_exit_6() {
    let (port, _rx) = spawn_server(vec![(
        401,
        json!({ "ok": false, "error": { "code": "unauthorized", "message": "token 不符" } }),
        Framing::ContentLength,
    )]);
    let (code, _, err) = run_cli(&["workspaces", "--json"], port, b"");
    assert_eq!(code, 6);
    assert_eq!(
        serde_json::from_str::<Value>(err.trim()).unwrap()["code"],
        "unauthorized"
    );
}

#[test]
fn wait_keeps_polling_on_matched_false() {
    let not_yet = json!({ "ok": true, "result": { "matched": false, "session": session("thinking"), "stateSeq": 4 } });
    let done = json!({ "ok": true, "result": { "matched": true, "session": session("done"), "stateSeq": 5 } });
    let (port, rx) = spawn_server(vec![
        (200, not_yet.clone(), Framing::Chunked),
        (200, not_yet, Framing::Eof),
        (200, done, Framing::ContentLength),
    ]);
    let (code, out, err) = run_cli(
        &[
            "wait",
            "3f2a",
            "--until",
            "done",
            "--after",
            "3",
            "--timeout",
            "60",
        ],
        port,
        b"",
    );
    assert_eq!((code, out.as_str(), err.as_str()), (0, "done\n", ""));
    let polls: Vec<Received> = rx.try_iter().collect();
    assert_eq!(polls.len(), 3);
    for poll in &polls {
        let args = &poll.body["args"];
        assert_eq!(poll.body["cmd"], "wait");
        assert_eq!(args["target"], "3f2a");
        assert_eq!(args["until"], "done");
        // 續等時帶同一個 after，不能換成回應裡的 stateSeq。
        assert_eq!(args["after"], 3);
        let poll_ms = args["pollMs"].as_u64().unwrap();
        assert!(poll_ms <= 30_000 && poll_ms > 0, "pollMs={poll_ms}");
    }
}

#[test]
fn wait_times_out_with_exit_5() {
    let not_yet = json!({ "ok": true, "result": { "matched": false, "session": session("thinking"), "stateSeq": 4 } });
    // 假 server 每次都立刻回 matched:false；client 要自己控制節奏並在期限到時以 5 結束。
    let replies = (0..64)
        .map(|_| (200, not_yet.clone(), Framing::ContentLength))
        .collect();
    let (port, rx) = spawn_server(replies);
    let started = Instant::now();
    let (code, out, err) = run_cli(
        &[
            "wait",
            "3f2a",
            "--until",
            "idle",
            "--timeout",
            "1",
            "--json",
        ],
        port,
        b"",
    );
    let elapsed = started.elapsed();
    assert_eq!((code, out.as_str()), (5, ""));
    assert_eq!(
        serde_json::from_str::<Value>(err.trim()).unwrap()["code"],
        "timeout"
    );
    assert!(elapsed >= Duration::from_millis(900), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
    let polls: Vec<Received> = rx.try_iter().collect();
    // 有節流：一秒內不會把 server 打爆，但至少問了不只一次。
    assert!(
        polls.len() >= 2 && polls.len() <= 8,
        "polls={}",
        polls.len()
    );
    // pollMs 不超過剩餘時間。
    assert!(polls
        .iter()
        .all(|p| p.body["args"]["pollMs"].as_u64().unwrap() <= 1000));
    assert!(polls[0].body["args"].get("after").is_none());
}

#[test]
fn send_with_wait_uses_returned_state_seq() {
    let (port, rx) = spawn_server(vec![
        (
            200,
            json!({ "ok": true, "result": { "stateSeq": 41 } }),
            Framing::ContentLength,
        ),
        (
            200,
            json!({ "ok": true, "result": { "matched": true, "session": null, "stateSeq": 0 } }),
            Framing::Chunked,
        ),
    ]);
    let (code, out, err) = run_cli(
        &["send", "@self", "-", "--enter", "--wait", "finished"],
        port,
        "跑測試\n".as_bytes(),
    );
    assert_eq!((code, out.as_str(), err.as_str()), (0, "exit\n", ""));
    let send = rx.recv().unwrap();
    assert_eq!(
        send.body,
        json!({ "v": 1, "cmd": "send", "args": { "target": "@self", "text": "跑測試\n", "enter": true, "paste": false } })
    );
    let wait = rx.recv().unwrap();
    // 舊版前端的 send 回應沒有 id：退回原本的 target。
    assert_eq!(wait.body["args"]["target"], "@self");
    assert_eq!(wait.body["args"]["after"], 41);
    assert_eq!(wait.body["args"]["until"], "finished");
}

#[test]
fn send_with_wait_targets_resolved_session_id() {
    // send @active 之後使用者可能切換 session；wait 必須帶 send 回傳的完整 id，
    // 不能再讓前端重新解析 @active。
    let id = "3f2a9b7c-0000-0000-0000-000000000000";
    let (port, rx) = spawn_server(vec![
        (
            200,
            json!({ "ok": true, "result": { "id": id, "stateSeq": 7 } }),
            Framing::ContentLength,
        ),
        (
            200,
            json!({ "ok": true, "result": { "matched": false, "session": session("thinking"), "stateSeq": 8 } }),
            Framing::Chunked,
        ),
        (
            200,
            json!({ "ok": true, "result": { "matched": true, "session": session("done"), "stateSeq": 9 } }),
            Framing::Eof,
        ),
    ]);
    let (code, out, err) = run_cli(
        &["send", "@active", "run tests", "--enter", "--wait", "done"],
        port,
        b"",
    );
    assert_eq!((code, out.as_str(), err.as_str()), (0, "done\n", ""));
    let send = rx.recv().unwrap();
    assert_eq!(send.body["cmd"], "send");
    assert_eq!(send.body["args"]["target"], "@active");
    let waits: Vec<Received> = rx.try_iter().collect();
    assert_eq!(waits.len(), 2);
    for wait in &waits {
        assert_eq!(wait.body["cmd"], "wait");
        assert_eq!(wait.body["args"]["target"], id);
        assert_eq!(wait.body["args"]["after"], 7);
        assert_eq!(wait.body["args"]["until"], "done");
    }
}

#[test]
fn oversized_body_is_rejected_before_sending() {
    let (port, rx) = spawn_server(vec![]);
    let text = "x".repeat(70 * 1024);
    let (code, _, err) = run_cli(&["send", "abcd", &text], port, b"");
    assert_eq!(code, 1);
    assert!(err.contains("64 KB"));
    assert!(rx.try_recv().is_err());
}

#[test]
fn connection_refused_exits_6() {
    // 綁一個 port 再放掉，接下來連過去幾乎必定被拒絕。
    let port = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let (code, out, err) = run_cli(&["list"], port, b"");
    assert_eq!((code, out.as_str()), (6, ""));
    assert!(err.contains("unavailable"), "{err}");
}

#[test]
fn server_closing_early_exits_6() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let _ = read_request(&mut stream);
        // 只送一半的回應就關閉。
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{\"ok\":");
    });
    let (code, _, err) = run_cli(&["list", "--json"], port, b"");
    assert_eq!(code, 6);
    assert_eq!(
        serde_json::from_str::<Value>(err.trim()).unwrap()["code"],
        "unavailable"
    );
}
