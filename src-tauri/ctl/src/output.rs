//! 輸出格式與 exit code 對應（純函式，見 docs/scripting-design.md §6、§11.5）。

use serde_json::Value;

/// 錯誤碼 → exit code（§11.5）。CLI 只看 `error.code`，不看 HTTP 狀態碼。
/// 未列出的 code 一律是 1，讓前端日後新增錯誤碼時不會被誤判成其他類別。
pub fn exit_code_for(code: &str) -> i32 {
    match code {
        "not_found" | "ambiguous" | "gone" => 3,
        "disabled" | "self_influence" | "not_descendant" | "not_approval" | "no_approval"
        | "stale" | "invalid_state" => 4,
        "timeout" => 5,
        "unauthorized" | "busy" | "unavailable" => 6,
        _ => 1,
    }
}

/// 把 JSON 序列化成單行，而且所有非 ASCII 字元都寫成 `\uXXXX`。
///
/// 為什麼要跳脫：Windows 的 PowerShell 以 `[Console]::OutputEncoding`（台灣通常是 cp950）
/// 解碼外部程式的 stdout，UTF-8 的中文標題經過 `helm-ctl list --json | ConvertFrom-Json`
/// 會變成亂碼。純 ASCII 的 JSON 在任何 code page 下都一樣，解析後內容完全相同。
/// serde_json 的輸出中，非 ASCII 字元只可能出現在字串裡，所以逐字元替換一定還是合法 JSON。
pub fn to_ascii_json(value: &Value) -> String {
    let raw = serde_json::to_string(value).unwrap_or_else(|_| "null".into());
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii() {
            out.push(ch);
        } else {
            let mut units = [0u16; 2];
            for unit in ch.encode_utf16(&mut units) {
                out.push_str(&format!("\\u{unit:04x}"));
            }
        }
    }
    out
}

/// 標題等欄位可能由終端機裡的程式自己設定（OSC 0/2），裡面若有控制字元，
/// 直接印到終端機等於讓它注入跳脫序列，所以給人看的輸出一律換成空白。
fn sanitize(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// 終端機上的顯示寬度：全形字（中日韓文字、全形符號、多數 emoji）佔兩格。
/// 只需要讓表格大致對齊，不追求完整的 Unicode East Asian Width 表。
fn display_width(text: &str) -> usize {
    text.chars()
        .map(|c| {
            let cp = c as u32;
            let wide = matches!(cp,
                0x1100..=0x115F
                | 0x2E80..=0x303E
                | 0x3041..=0x33FF
                | 0x3400..=0x4DBF
                | 0x4E00..=0x9FFF
                | 0xA000..=0xA4CF
                | 0xAC00..=0xD7A3
                | 0xF900..=0xFAFF
                | 0xFE30..=0xFE4F
                | 0xFF00..=0xFF60
                | 0xFFE0..=0xFFE6
                | 0x1F300..=0x1F64F
                | 0x1F900..=0x1F9FF
                | 0x20000..=0x3FFFD);
            if wide {
                2
            } else {
                1
            }
        })
        .sum()
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// 給人看的純量：null／缺欄位印成 `-`，字串去掉控制字元。
fn scalar(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "-".into(),
        Some(Value::String(s)) => sanitize(s),
        Some(other) => other.to_string(),
    }
}

/// 依顯示寬度對齊的表格；最後一欄不補空白，免得每行尾端拖著一串空白。
fn render_table(header: &[&str], rows: &[Vec<String>]) -> String {
    let columns = header.len();
    let mut widths: Vec<usize> = header.iter().map(|h| display_width(h)).collect();
    for row in rows {
        for (i, cell) in row.iter().enumerate().take(columns) {
            widths[i] = widths[i].max(display_width(cell));
        }
    }
    let mut out = String::new();
    let all = std::iter::once(header.iter().map(|h| h.to_string()).collect::<Vec<_>>())
        .chain(rows.iter().cloned());
    for row in all {
        let mut line = String::new();
        for (i, cell) in row.iter().enumerate().take(columns) {
            line.push_str(cell);
            if i + 1 < columns {
                let pad = widths[i] - display_width(cell) + 2;
                line.push_str(&" ".repeat(pad));
            }
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out
}

/// `list` 的表格：ID 前 8 碼、NAME、STATE、TITLE、WORKSPACE、AGENT。
pub fn format_session_table(result: &Value) -> String {
    let empty = Vec::new();
    let sessions = result
        .get("sessions")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let rows: Vec<Vec<String>> = sessions
        .iter()
        .map(|s| {
            let id: String = str_field(s, "id").unwrap_or("-").chars().take(8).collect();
            let workspace = s.get("workspace").and_then(|w| w.get("name"));
            let agent = s.get("agent").and_then(|a| a.get("label"));
            vec![
                sanitize(&id),
                scalar(s.get("name")),
                scalar(s.get("state")),
                scalar(s.get("title")),
                scalar(workspace),
                scalar(agent),
            ]
        })
        .collect();
    render_table(
        &["ID", "NAME", "STATE", "TITLE", "WORKSPACE", "AGENT"],
        &rows,
    )
}

/// `workspaces` 的表格。workspace id 印完整值，因為 `--workspace` 只接受完整 id 或名稱。
pub fn format_workspace_table(result: &Value) -> String {
    let empty = Vec::new();
    let workspaces = result
        .get("workspaces")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    let rows: Vec<Vec<String>> = workspaces
        .iter()
        .map(|w| {
            vec![
                scalar(w.get("id")),
                scalar(w.get("name")),
                scalar(w.get("folder")),
            ]
        })
        .collect();
    render_table(&["ID", "NAME", "FOLDER"], &rows)
}

/// `get` 的 key: value 格式。key 沿用 JSON 欄位名稱，看到的和 `--json` 對得起來。
pub fn format_session_detail(session: &Value) -> String {
    let named = |obj: Option<&Value>, label_key: &str| -> String {
        match obj {
            Some(o @ Value::Object(_)) => {
                let label = scalar(o.get(label_key));
                let id = scalar(o.get("id"));
                format!("{label} ({id})")
            }
            _ => "-".into(),
        }
    };
    let prompt = match session.get("prompt") {
        Some(p @ Value::Object(_)) => format!(
            "[{} #{}] {}",
            scalar(p.get("kind")),
            scalar(p.get("seq")),
            scalar(p.get("text"))
        ),
        _ => "-".into(),
    };
    let usage = session.get("usage");
    let usage_field = |key: &str| scalar(usage.and_then(|u| u.get(key)));
    let lines: Vec<(&str, String)> = vec![
        ("id", scalar(session.get("id"))),
        ("name", scalar(session.get("name"))),
        ("spawnedBy", scalar(session.get("spawnedBy"))),
        ("title", scalar(session.get("title"))),
        ("workspace", named(session.get("workspace"), "name")),
        ("cwd", scalar(session.get("cwd"))),
        ("agent", named(session.get("agent"), "label")),
        ("state", scalar(session.get("state"))),
        ("stateSince", scalar(session.get("stateSince"))),
        ("stateSeq", scalar(session.get("stateSeq"))),
        ("stalled", scalar(session.get("stalled"))),
        ("error", scalar(session.get("error"))),
        ("active", scalar(session.get("active"))),
        ("restored", scalar(session.get("restored"))),
        ("shared", scalar(session.get("shared"))),
        ("exited", scalar(session.get("exited"))),
        ("exitCode", scalar(session.get("exitCode"))),
        ("prompt", prompt),
        ("cost", usage_field("cost")),
        ("tokensIn", usage_field("tokensIn")),
        ("tokensOut", usage_field("tokensOut")),
        ("contextLeftPercent", usage_field("contextLeftPercent")),
    ];
    lines
        .into_iter()
        .map(|(k, v)| format!("{k}: {v}\n"))
        .collect()
}

/// `wait` 等到之後印出的狀態：session 已經不存在（`exit`／`finished` 成立）時印 `exit`，
/// 還沒偵測到 agent（state 為 null）時印 `-`。
pub fn format_wait_state(result: &Value) -> String {
    match result.get("session") {
        None | Some(Value::Null) => "exit\n".into(),
        Some(session) => format!("{}\n", scalar(session.get("state"))),
    }
}

/// `wait` 等到的 session 裡，以錯誤結束的原因（印到 stderr，stdout 的狀態格式不變）。
/// 非 ASCII 字元換成 `?`（理由同 `human_error_message`）；完整文字在 `--json` 的 `error`。
pub fn format_wait_errors(result: &Value) -> String {
    let changed = result.get("changed").and_then(Value::as_array);
    result
        .get("session")
        .into_iter()
        .chain(changed.into_iter().flatten())
        .filter_map(|s| Some((s, str_field(s, "error")?)))
        .map(|(s, error)| {
            let error: String = sanitize(error)
                .chars()
                .map(|c| if c.is_ascii() { c } else { '?' })
                .collect();
            format!("helm-ctl: {}: {error}\n", scalar(s.get("id")))
        })
        .collect()
}

/// `wait --children` 等到之後印出的狀態：每個符合的子 session 一行
/// `<id> <name> <state>`，已關閉的印 `<id> - exit`。印完整 id，方便腳本接著用。
pub fn format_children_state(result: &Value) -> String {
    let empty = Vec::new();
    let mut out = String::new();
    for s in result
        .get("changed")
        .and_then(Value::as_array)
        .unwrap_or(&empty)
    {
        out.push_str(&format!(
            "{} {} {}\n",
            scalar(s.get("id")),
            scalar(s.get("name")),
            scalar(s.get("state"))
        ));
    }
    for id in result
        .get("gone")
        .and_then(Value::as_array)
        .unwrap_or(&empty)
    {
        out.push_str(&format!("{} - exit\n", scalar(Some(id))));
    }
    out
}

/// 依錯誤碼對應的英文訊息，給 `human_error_message` 在 server 訊息不能用時替補。
/// 未列出的 code 回通用訊息，前端日後新增錯誤碼時仍有可讀的輸出（code 也會一起印出）。
pub fn fallback_error_message(code: &str) -> &'static str {
    match code {
        "not_found" => "no matching session",
        "ambiguous" => "more than one session matches",
        "gone" => "the session is gone",
        "failed" => "the session stopped before it was done",
        "disabled" => "this action is disabled in Helm settings",
        "self_influence" => "a session cannot control itself or a session that controls it",
        "not_descendant" => "the caller did not create this session",
        "not_approval" => "the pending prompt is not an approval",
        "no_approval" => "the session is not waiting for approval",
        "stale" => "the prompt or the output cursor is out of date",
        "invalid_state" => "the session cannot do that right now",
        "bad_name" => "invalid session name",
        "name_taken" => "another session already has that name",
        "timeout" => "timed out",
        "unauthorized" => "Helm rejected the token",
        "busy" => "Helm is busy, try again later",
        "unavailable" => "Helm is unavailable",
        "bad_request" => "invalid request",
        "bad_response" => "Helm sent an invalid response",
        _ => "request failed",
    }
}

/// 給人看的錯誤訊息一律是英文：Windows PowerShell 擷取外部程式的 stderr
/// （`2>&1`、`>`）時以 `[Console]::OutputEncoding`（台灣通常是 cp950）解碼，
/// UTF-8 的中文會變成亂碼。server 的訊息含非 ASCII 字元（例如舊版前端回中文）時，
/// 改用依錯誤碼對應的英文訊息；空訊息維持空，交給 `format_error_text` 只印 code。
pub fn human_error_message(code: &str, message: &str) -> String {
    let message = sanitize(message);
    if message.is_ascii() {
        message
    } else {
        fallback_error_message(code).to_string()
    }
}

/// 失敗時給人看的訊息，格式為 `helm-ctl: <message> (<code>)`。
pub fn format_error_text(code: &str, message: &str) -> String {
    let message = human_error_message(code, message);
    if message.is_empty() {
        format!("helm-ctl: {code}\n")
    } else {
        format!("helm-ctl: {message} ({code})\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wait_errors_list_only_failed_sessions() {
        let error = "You've hit your limit \u{b7} resets 3pm\nretry";
        let one =
            json!({ "matched": true, "session": { "id": "a", "state": "error", "error": error } });
        assert_eq!(
            format_wait_errors(&one),
            "helm-ctl: a: You've hit your limit ? resets 3pm retry\n"
        );
        let many = json!({ "changed": [
            { "id": "a", "state": "done", "error": null },
            { "id": "b", "state": "error", "error": "boom" },
        ] });
        assert_eq!(format_wait_errors(&many), "helm-ctl: b: boom\n");
        assert_eq!(format_wait_errors(&json!({ "session": null })), "");
        assert_eq!(exit_code_for("failed"), 1);
    }

    #[test]
    fn exit_codes_follow_contract() {
        for code in ["not_found", "ambiguous", "gone"] {
            assert_eq!(exit_code_for(code), 3, "{code}");
        }
        for code in [
            "disabled",
            "self_influence",
            "not_approval",
            "no_approval",
            "stale",
            "invalid_state",
        ] {
            assert_eq!(exit_code_for(code), 4, "{code}");
        }
        assert_eq!(exit_code_for("timeout"), 5);
        for code in ["unauthorized", "busy", "unavailable"] {
            assert_eq!(exit_code_for(code), 6, "{code}");
        }
        for code in [
            "bad_request",
            "bad_response",
            "internal",
            "something_new",
            "",
        ] {
            assert_eq!(exit_code_for(code), 1, "{code}");
        }
    }

    #[test]
    fn ascii_json_escapes_non_ascii_and_round_trips() {
        let value = json!({ "title": "測試 🚀", "n": 1, "q": "a\"b" });
        let text = to_ascii_json(&value);
        assert!(text.is_ascii(), "{text}");
        assert!(text.contains("\\u6e2c\\u8a66"));
        // emoji 要拆成 surrogate pair，JSON 才能正確還原。
        assert!(text.contains("\\ud83d\\ude80"));
        assert!(!text.contains('\n'));
        let back: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(back, value);
    }

    fn sample_session() -> Value {
        json!({
            "id": "3f2a9b7c-1111-2222-3333-444455556666",
            "title": "api 服務",
            "active": false,
            "restored": true, "shared": true, "exited": true, "exitCode": 3,
            "workspace": { "id": "ws-1", "name": "後端" },
            "cwd": "C:\\repo\\api",
            "agent": { "id": "claude-code", "label": "Claude Code" },
            "state": "waiting",
            "stateSince": 1734400000000u64,
            "stateSeq": 42,
            "stalled": false,
            "prompt": { "kind": "approval", "text": "Bash: npm test", "seq": 7 },
            "usage": { "cost": 0.42, "tokensIn": 1200, "tokensOut": null, "contextLeftPercent": 61 }
        })
    }

    #[test]
    fn session_table() {
        let other = json!({
            "id": "abc", "title": "x\u{1b}]0;evil\u{7}", "state": null,
            "workspace": { "id": "default", "name": "Default" }, "agent": null
        });
        let table = format_session_table(&json!({ "sessions": [sample_session(), other] }));
        let lines: Vec<&str> = table.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].starts_with("ID"));
        assert!(
            lines[0].contains("NAME") && lines[0].contains("STATE") && lines[0].ends_with("AGENT")
        );
        assert!(lines[1].starts_with("3f2a9b7c  "));
        assert!(!lines[1].contains("3f2a9b7c-"));
        assert!(lines[1].contains("waiting") && lines[1].contains("api 服務"));
        assert!(lines[1].ends_with("Claude Code"));
        // 控制字元不能原樣印到終端機。
        assert!(!table.contains('\u{1b}') && !table.contains('\u{7}'));
        assert!(lines[2].starts_with("abc "));
        assert!(lines[2].ends_with('-'));
        // 全形字佔兩格：WORKSPACE 欄在每一行的顯示位置相同。
        let col = |line: &str| {
            let idx = line
                .find(if line.starts_with("ID") {
                    "WORKSPACE"
                } else if line.contains("後端") {
                    "後端"
                } else {
                    "Default"
                })
                .unwrap();
            display_width(&line[..idx])
        };
        assert_eq!(col(lines[0]), col(lines[1]));
        assert_eq!(col(lines[0]), col(lines[2]));
        // 沒有 session 時只印表頭。
        assert_eq!(
            format_session_table(&json!({ "sessions": [] }))
                .lines()
                .count(),
            1
        );
    }

    #[test]
    fn workspace_table() {
        let table = format_workspace_table(&json!({ "workspaces": [
            { "id": "default", "name": "Default", "folder": null },
            { "id": "ws-1", "name": "api", "folder": "C:\\repo\\api" }
        ]}));
        let lines: Vec<&str> = table.lines().collect();
        assert_eq!(
            lines[0].split_whitespace().collect::<Vec<_>>(),
            ["ID", "NAME", "FOLDER"]
        );
        assert!(lines[1].starts_with("default") && lines[1].ends_with('-'));
        assert!(lines[2].ends_with("C:\\repo\\api"));
    }

    #[test]
    fn session_detail() {
        let text = format_session_detail(&sample_session());
        let expect = [
            "id: 3f2a9b7c-1111-2222-3333-444455556666",
            "name: -",
            "spawnedBy: -",
            "title: api 服務",
            "workspace: 後端 (ws-1)",
            "cwd: C:\\repo\\api",
            "agent: Claude Code (claude-code)",
            "state: waiting",
            "stateSince: 1734400000000",
            "stateSeq: 42",
            "stalled: false",
            "error: -",
            "active: false",
            "restored: true",
            "shared: true",
            "exited: true",
            "exitCode: 3",
            "prompt: [approval #7] Bash: npm test",
            "cost: 0.42",
            "tokensIn: 1200",
            "tokensOut: -",
            "contextLeftPercent: 61",
        ];
        assert_eq!(text.lines().collect::<Vec<_>>(), expect);

        let bare = format_session_detail(
            &json!({ "id": "x", "agent": null, "prompt": null, "state": null }),
        );
        assert!(bare.contains("agent: -\n"));
        assert!(bare.contains("prompt: -\n"));
        assert!(bare.contains("state: -\n"));
        assert!(bare.contains("cost: -\n"));
    }

    #[test]
    fn wait_state() {
        assert_eq!(
            format_wait_state(
                &json!({ "matched": true, "session": sample_session(), "stateSeq": 42 })
            ),
            "waiting\n"
        );
        assert_eq!(
            format_wait_state(&json!({ "matched": true, "session": null, "stateSeq": 0 })),
            "exit\n"
        );
        assert_eq!(
            format_wait_state(&json!({ "matched": true, "session": { "state": null } })),
            "-\n"
        );
    }

    #[test]
    fn error_text() {
        assert_eq!(
            format_error_text("not_found", "no session matches 3f2a"),
            "helm-ctl: no session matches 3f2a (not_found)\n"
        );
        // server 回中文訊息時改用錯誤碼對應的英文，輸出維持純 ASCII。
        let text = format_error_text("not_found", "沒有符合 3f2a 的 session");
        assert_eq!(text, "helm-ctl: no matching session (not_found)\n");
        assert!(text.is_ascii());
        assert_eq!(format_error_text("busy", ""), "helm-ctl: busy\n");
        assert!(!format_error_text("x", "a\u{1b}[2Jb").contains('\u{1b}'));
    }

    #[test]
    fn human_error_message_falls_back_on_non_ascii() {
        assert_eq!(human_error_message("stale", "seq mismatch"), "seq mismatch");
        assert_eq!(
            human_error_message("self_influence", "不能核准自己"),
            fallback_error_message("self_influence")
        );
        assert_eq!(
            human_error_message("brand_new_code", "新錯誤"),
            "request failed"
        );
        assert_eq!(human_error_message("busy", ""), "");
        // 控制字元先換成空白，不會因此觸發替補。
        assert_eq!(human_error_message("x", "a\u{7}b"), "a b");
    }

    #[test]
    fn fallback_messages_cover_every_contract_code_in_english() {
        for code in [
            "not_found",
            "ambiguous",
            "gone",
            "disabled",
            "self_influence",
            "not_approval",
            "no_approval",
            "stale",
            "invalid_state",
            "timeout",
            "unauthorized",
            "busy",
            "unavailable",
            "bad_request",
            "bad_response",
        ] {
            let message = fallback_error_message(code);
            assert!(message.is_ascii() && !message.is_empty(), "{code}");
            assert_ne!(message, fallback_error_message("unknown"), "{code}");
        }
        assert_eq!(fallback_error_message(""), "request failed");
    }
}
