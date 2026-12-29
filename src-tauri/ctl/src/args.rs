//! 命令列參數解析（純函式，見 docs/scripting-design.md §11.6）。
//!
//! 刻意手寫而不用 clap：helm-ctl 是隨 Helm 打包的 sidecar，依賴越少越好，
//! 而語法只有十幾個子指令，手寫的解析反而比較好用測試鎖住每一條規則。

use std::fmt;

/// `wait --until` 和 `send --wait` 可用的條件（§11.4）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitCond {
    Done,
    Error,
    Finished,
    Waiting,
    Idle,
    Exit,
    /// `new --prompt` 的第一句已送出或已放棄（§12.3 ②）。
    Prompted,
}

impl WaitCond {
    pub fn as_str(self) -> &'static str {
        match self {
            WaitCond::Done => "done",
            WaitCond::Error => "error",
            WaitCond::Finished => "finished",
            WaitCond::Waiting => "waiting",
            WaitCond::Idle => "idle",
            WaitCond::Exit => "exit",
            WaitCond::Prompted => "prompted",
        }
    }

    /// 多個條件以逗號相接，和命令列與協定的寫法相同。
    pub fn join(conds: &[WaitCond]) -> String {
        let names: Vec<&str> = conds.iter().map(|c| c.as_str()).collect();
        names.join(",")
    }

    fn parse(value: &str) -> Option<WaitCond> {
        Some(match value {
            "done" => WaitCond::Done,
            "error" => WaitCond::Error,
            "finished" => WaitCond::Finished,
            "waiting" => WaitCond::Waiting,
            "idle" => WaitCond::Idle,
            "exit" => WaitCond::Exit,
            "prompted" => WaitCond::Prompted,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SplitDir {
    Right,
    Down,
}

impl SplitDir {
    pub fn as_str(self) -> &'static str {
        match self {
            SplitDir::Right => "right",
            SplitDir::Down => "down",
        }
    }
}

/// `wait --children` 的模式（§12.3 ③）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChildrenMode {
    Any,
    All,
}

impl ChildrenMode {
    pub fn as_str(self) -> &'static str {
        match self {
            ChildrenMode::Any => "any",
            ChildrenMode::All => "all",
        }
    }
}

/// `new` 的第一句任務：命令列上的字串，或檔案路徑（執行階段才讀）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PromptSource {
    Literal(String),
    File(String),
}

/// `send` 要送的文字：命令列上的字串，或 `-`（從 stdin 讀入）。
/// 解析階段不讀 stdin，維持純函式；真正讀取在執行階段（而且要先確認身在 Helm 裡）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendText {
    Literal(String),
    Stdin,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    List {
        workspace: Option<String>,
        /// 只列呼叫者開出來的子 session（§12.3 ③）。
        children: bool,
    },
    Get {
        target: String,
    },
    Workspaces,
    Wait {
        target: String,
        /// 任一成立就返回。
        until: Vec<WaitCond>,
        after: Option<u64>,
        /// 整體逾時（毫秒）；`None` 表示不限時。
        timeout_ms: Option<u64>,
    },
    /// `wait <target> --output`：等終端機出現文字（§12.4 ④）。
    WaitOutput {
        target: String,
        output: String,
        /// 上一次回傳的 `outputCursor`。
        since: Option<u64>,
        timeout_ms: Option<u64>,
    },
    /// `wait --children`：等呼叫者開出來的子 session（§12.3 ③）。
    WaitChildren {
        mode: ChildrenMode,
        until: Vec<WaitCond>,
        /// 上一次回傳的 `cursor`；只看它之後的變化。
        since: Option<u64>,
        timeout_ms: Option<u64>,
    },
    New {
        workspace: Option<String>,
        cwd: Option<String>,
        launcher: Option<String>,
        title: Option<String>,
        /// 穩定名稱（§12.3 ①）；格式由前端檢查（bad_name）。
        name: Option<String>,
        /// 臨時 launcher 的指令（§12.3 ②），與 `launcher` 互斥。
        command: Option<String>,
        prompt: Option<PromptSource>,
        /// 等第一句送出的期限（毫秒）；只在有 `prompt` 時允許。
        timeout_ms: Option<u64>,
        /// 讓其他 session 也能讀它的輸出（§12.4 ⑥）。
        shared: bool,
        recipe: bool,
        focus: bool,
    },
    Split {
        target: String,
        dir: SplitDir,
        launcher: Option<String>,
        name: Option<String>,
        focus: bool,
    },
    Send {
        target: String,
        text: SendText,
        enter: bool,
        paste: bool,
        wait: Option<Vec<WaitCond>>,
        timeout_ms: Option<u64>,
    },
    /// 具名按鍵（§12.4 ⑤）；鍵名由前端檢查。
    Keys {
        target: String,
        keys: Vec<String>,
    },
    Read {
        target: String,
        lines: Option<u64>,
    },
    Rename {
        target: String,
        title: String,
    },
    Focus {
        target: String,
    },
    Close {
        target: String,
        /// 連同子孫一起關（§12.3 ③）。
        tree: bool,
    },
    Approve {
        target: String,
        seq: Option<u64>,
    },
    Reject {
        target: String,
        seq: Option<u64>,
    },
}

// 每個行程只解析一次、用完即丟，variant 大小差距沒有成本；Box 起來只會讓
// 每個測試的比對多一層。
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Clone, PartialEq)]
pub enum Invocation {
    Help,
    Version,
    Run { command: Command, json: bool },
}

/// 用法錯誤（exit 2）。`command` 用來只印出那一個子指令的語法，而不是整份說明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageError {
    pub message: String,
    pub command: Option<&'static str>,
}

impl fmt::Display for UsageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

/// 每個子指令的語法行，與 §11.6 逐字對應；用法錯誤時只印出出錯的那一行。
pub const SYNTAX: &[(&str, &str)] = &[
    ("list", "helm-ctl list [--workspace W] [--children] [--json]"),
    ("get", "helm-ctl get <target> [--json]"),
    ("workspaces", "helm-ctl workspaces [--json]"),
    (
        "wait",
        "helm-ctl wait <target> --until <cond>[,<cond>...] [--after N] [--timeout SEC] [--json]\n  helm-ctl wait <target> --output TEXT [--since CURSOR] [--timeout SEC] [--json]\n  helm-ctl wait --children (--any [--since CURSOR] | --all) --until <cond>[,<cond>...] [--timeout SEC] [--json]",
    ),
    (
        "new",
        "helm-ctl new [--workspace W] [--cwd DIR] [--launcher ID | --command CMD] [--title T] [--name N] [--prompt TEXT | --prompt-file F] [--timeout SEC] [--shared] [--no-recipe] [--focus] [--json]",
    ),
    (
        "split",
        "helm-ctl split <target> (--right | --down) [--launcher ID] [--name N] [--focus] [--json]",
    ),
    (
        "send",
        "helm-ctl send <target> (<text> | -) [--enter] [--paste] [--wait <cond>[,<cond>...]] [--timeout SEC] [--json]",
    ),
    ("keys", "helm-ctl keys <target> <key>... [--json]"),
    ("read", "helm-ctl read <target> [--lines N] [--json]"),
    ("rename", "helm-ctl rename <target> <title>"),
    ("focus", "helm-ctl focus <target>"),
    ("close", "helm-ctl close <target> [--tree] [--json]"),
    ("approve", "helm-ctl approve <target> [--seq N]"),
    ("reject", "helm-ctl reject <target> [--seq N]"),
];

pub fn syntax_of(command: &str) -> Option<&'static str> {
    SYNTAX
        .iter()
        .find(|(name, _)| *name == command)
        .map(|(_, line)| *line)
}

/// 選項的種類：旗標（不帶值）或要帶一個值。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Arity {
    Flag,
    Value,
}

/// 每個子指令接受的選項。`--json` 所有指令都接受（§4.1「所有指令都支援 `--json`」），
/// 所以不列在這裡、另外處理。
fn allowed_options(command: &str) -> &'static [(&'static str, Arity)] {
    use Arity::*;
    match command {
        "list" => &[("--workspace", Value), ("--children", Flag)],
        "wait" => &[
            ("--until", Value),
            ("--output", Value),
            ("--since", Value),
            ("--after", Value),
            ("--timeout", Value),
            ("--children", Flag),
            ("--any", Flag),
            ("--all", Flag),
        ],
        "new" => &[
            ("--workspace", Value),
            ("--cwd", Value),
            ("--launcher", Value),
            ("--title", Value),
            ("--name", Value),
            ("--command", Value),
            ("--prompt", Value),
            ("--prompt-file", Value),
            ("--timeout", Value),
            ("--shared", Flag),
            ("--no-recipe", Flag),
            ("--focus", Flag),
        ],
        "split" => &[
            ("--right", Flag),
            ("--down", Flag),
            ("--launcher", Value),
            ("--name", Value),
            ("--focus", Flag),
        ],
        "send" => &[
            ("--enter", Flag),
            ("--paste", Flag),
            ("--wait", Value),
            ("--timeout", Value),
        ],
        "read" => &[("--lines", Value)],
        "close" => &[("--tree", Flag)],
        "approve" | "reject" => &[("--seq", Value)],
        _ => &[],
    }
}

/// 拆好的參數：位置參數依序保留，選項以「最後一次出現的值」為準。
struct Parsed {
    positionals: Vec<String>,
    options: Vec<(&'static str, Option<String>)>,
    json: bool,
}

impl Parsed {
    fn flag(&self, name: &str) -> bool {
        self.options.iter().any(|(n, _)| *n == name)
    }

    fn value(&self, name: &str) -> Option<String> {
        self.options
            .iter()
            .rev()
            .find(|(n, _)| *n == name)
            .and_then(|(_, v)| v.clone())
    }
}

fn usage(command: &'static str, message: impl Into<String>) -> UsageError {
    UsageError {
        message: message.into(),
        command: Some(command),
    }
}

/// 拆解子指令後面的參數。
///
/// - 選項可以出現在位置參數之間，也可以寫成 `--opt=value`。
/// - `--` 之後一律視為位置參數，讓 `send` 能送出以 `-` 開頭的文字。
/// - 單獨的 `-` 是位置參數（`send` 的「從 stdin 讀入」）。
fn split_args(command: &'static str, rest: &[String]) -> Result<Parsed, UsageError> {
    let allowed = allowed_options(command);
    let mut parsed = Parsed {
        positionals: Vec::new(),
        options: Vec::new(),
        json: false,
    };
    let mut i = 0;
    let mut only_positionals = false;
    while i < rest.len() {
        let arg = &rest[i];
        i += 1;
        if only_positionals || arg == "-" || !arg.starts_with('-') {
            parsed.positionals.push(arg.clone());
            continue;
        }
        if arg == "--" {
            only_positionals = true;
            continue;
        }
        let (name, inline) = match arg.split_once('=') {
            Some((n, v)) if n.starts_with("--") => (n, Some(v.to_string())),
            _ => (arg.as_str(), None),
        };
        if name == "--json" {
            if inline.is_some() {
                return Err(usage(command, "--json does not take a value"));
            }
            parsed.json = true;
            continue;
        }
        let Some(&(static_name, arity)) = allowed.iter().find(|(n, _)| *n == name) else {
            return Err(usage(
                command,
                format!("unknown option for {command}: {name}"),
            ));
        };
        match arity {
            Arity::Flag => {
                if inline.is_some() {
                    return Err(usage(
                        command,
                        format!("{static_name} does not take a value"),
                    ));
                }
                parsed.options.push((static_name, None));
            }
            Arity::Value => {
                let value = match inline {
                    Some(v) => v,
                    None => {
                        // 值本身不能是另一個選項：`--title --focus` 多半是漏打了標題，
                        // 默默把 "--focus" 當成標題只會讓錯誤更難發現。
                        match rest.get(i) {
                            Some(v) if !(v.starts_with("--") && v.len() > 2) => {
                                i += 1;
                                v.clone()
                            }
                            _ => {
                                return Err(usage(
                                    command,
                                    format!("{static_name} requires a value"),
                                ))
                            }
                        }
                    }
                };
                parsed.options.push((static_name, Some(value)));
            }
        }
    }
    Ok(parsed)
}

fn expect_positionals<'a>(
    command: &'static str,
    parsed: &'a Parsed,
    names: &[&str],
) -> Result<&'a [String], UsageError> {
    let got = parsed.positionals.len();
    if got < names.len() {
        return Err(usage(command, format!("missing <{}>", names[got])));
    }
    if got > names.len() {
        return Err(usage(
            command,
            format!(
                "unexpected argument: {} (quote text that contains spaces)",
                parsed.positionals[names.len()]
            ),
        ));
    }
    Ok(&parsed.positionals)
}

fn parse_u64(command: &'static str, name: &str, value: &str) -> Result<u64, UsageError> {
    value.parse::<u64>().map_err(|_| {
        usage(
            command,
            format!("{name} must be a non-negative integer, got {value}"),
        )
    })
}

/// `--timeout SEC`：接受小數（例如 0.5），換算成毫秒。0 也合法，表示只檢查一次。
fn parse_timeout(command: &'static str, value: &str) -> Result<u64, UsageError> {
    let secs: f64 = value.parse().map_err(|_| {
        usage(
            command,
            format!("--timeout must be a number of seconds, got {value}"),
        )
    })?;
    if !secs.is_finite() || secs < 0.0 {
        return Err(usage(
            command,
            format!("--timeout must be a non-negative number of seconds, got {value}"),
        ));
    }
    // 上限約 3 萬年，只是避免 f64 → u64 溢位；實際上等同不限時。
    Ok((secs * 1000.0).min(1e15).round() as u64)
}

/// 一個條件，或以逗號分隔的多個條件。
fn parse_conds(
    command: &'static str,
    name: &str,
    value: &str,
) -> Result<Vec<WaitCond>, UsageError> {
    let conds: Option<Vec<WaitCond>> = value.split(',').map(WaitCond::parse).collect();
    conds.ok_or_else(|| {
        usage(
            command,
            format!(
                "{name} must be done, error, finished, waiting, idle, exit or prompted (comma-separated for any of them); got {value}"
            ),
        )
    })
}

fn non_empty(command: &'static str, what: &str, value: String) -> Result<String, UsageError> {
    if value.is_empty() {
        Err(usage(command, format!("{what} must not be empty")))
    } else {
        Ok(value)
    }
}

/// 解析 `helm-ctl` 後面的所有參數（不含程式名稱）。
pub fn parse_args(args: &[String]) -> Result<Invocation, UsageError> {
    let Some(first) = args.first() else {
        return Err(UsageError {
            message: "missing subcommand".into(),
            command: None,
        });
    };
    match first.as_str() {
        "-h" | "--help" | "help" => return Ok(Invocation::Help),
        "-V" | "--version" => return Ok(Invocation::Version),
        _ => {}
    }
    let Some(&(command, _)) = SYNTAX.iter().find(|(name, _)| *name == first) else {
        return Err(UsageError {
            message: format!("unknown subcommand: {first}"),
            command: None,
        });
    };
    let rest = &args[1..];
    // `helm-ctl send --help`：在 `--` 之前出現 help 就印說明，不去抱怨其他參數。
    if rest
        .iter()
        .take_while(|a| *a != "--")
        .any(|a| a == "-h" || a == "--help")
    {
        return Ok(Invocation::Help);
    }
    let parsed = split_args(command, rest)?;
    let json = parsed.json;
    let target = |p: &[String]| non_empty(command, "<target>", p[0].clone());

    let cmd = match command {
        "list" => {
            expect_positionals(command, &parsed, &[])?;
            Command::List {
                workspace: parsed.value("--workspace"),
                children: parsed.flag("--children"),
            }
        }
        "get" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            Command::Get { target: target(p)? }
        }
        "workspaces" => {
            expect_positionals(command, &parsed, &[])?;
            Command::Workspaces
        }
        "wait" if parsed.flag("--children") => {
            expect_positionals(command, &parsed, &[])
                .map_err(|_| usage(command, "wait --children does not take a <target>"))?;
            if parsed.value("--after").is_some() {
                return Err(usage(command, "--after cannot be used with --children"));
            }
            let mode = match (parsed.flag("--any"), parsed.flag("--all")) {
                (true, false) => ChildrenMode::Any,
                (false, true) => ChildrenMode::All,
                (true, true) => {
                    return Err(usage(command, "--any and --all are mutually exclusive"))
                }
                (false, false) => {
                    return Err(usage(command, "wait --children requires --any or --all"))
                }
            };
            if parsed.value("--output").is_some() {
                return Err(usage(command, "--output cannot be used with --children"));
            }
            let until = parsed
                .value("--until")
                .ok_or_else(|| usage(command, "wait requires --until <cond>"))?;
            let until = parse_conds(command, "--until", &until)?;
            let since = parsed
                .value("--since")
                .map(|v| parse_u64(command, "--since", &v))
                .transpose()?;
            if since.is_some() && mode == ChildrenMode::All {
                return Err(usage(command, "--since requires --any"));
            }
            if since.is_some() && until.contains(&WaitCond::Prompted) {
                return Err(usage(command, "--since cannot be used with prompted"));
            }
            Command::WaitChildren {
                mode,
                until,
                since,
                timeout_ms: parsed
                    .value("--timeout")
                    .map(|v| parse_timeout(command, &v))
                    .transpose()?,
            }
        }
        "wait" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            if parsed.flag("--any") || parsed.flag("--all") {
                return Err(usage(command, "--any and --all require --children"));
            }
            let since = parsed
                .value("--since")
                .map(|v| parse_u64(command, "--since", &v))
                .transpose()?;
            if let Some(output) = parsed.value("--output") {
                if parsed.value("--until").is_some() || parsed.value("--after").is_some() {
                    return Err(usage(
                        command,
                        "--output cannot be used with --until or --after",
                    ));
                }
                let command = Command::WaitOutput {
                    target: target(p)?,
                    output: non_empty(command, "--output", output)?,
                    since,
                    timeout_ms: parsed
                        .value("--timeout")
                        .map(|v| parse_timeout(command, &v))
                        .transpose()?,
                };
                return Ok(Invocation::Run { command, json });
            }
            if since.is_some() {
                return Err(usage(command, "--since requires --output or --children"));
            }
            let until = parsed
                .value("--until")
                .ok_or_else(|| usage(command, "wait requires --until <cond> or --output TEXT"))?;
            Command::Wait {
                target: target(p)?,
                until: parse_conds(command, "--until", &until)?,
                after: parsed
                    .value("--after")
                    .map(|v| parse_u64(command, "--after", &v))
                    .transpose()?,
                timeout_ms: parsed
                    .value("--timeout")
                    .map(|v| parse_timeout(command, &v))
                    .transpose()?,
            }
        }
        "new" => {
            expect_positionals(command, &parsed, &[])?;
            if parsed.value("--launcher").is_some() && parsed.value("--command").is_some() {
                return Err(usage(
                    command,
                    "--launcher and --command are mutually exclusive",
                ));
            }
            let prompt = match (parsed.value("--prompt"), parsed.value("--prompt-file")) {
                (Some(_), Some(_)) => {
                    return Err(usage(
                        command,
                        "--prompt and --prompt-file are mutually exclusive",
                    ))
                }
                (Some(text), None) => {
                    Some(PromptSource::Literal(non_empty(command, "--prompt", text)?))
                }
                (None, Some(path)) => Some(PromptSource::File(non_empty(
                    command,
                    "--prompt-file",
                    path,
                )?)),
                (None, None) => None,
            };
            let timeout_ms = parsed
                .value("--timeout")
                .map(|v| parse_timeout(command, &v))
                .transpose()?;
            // --timeout 只限制「等第一句送出」；沒有 --prompt 時沒有任何作用，多半是寫錯了。
            if timeout_ms.is_some() && prompt.is_none() {
                return Err(usage(
                    command,
                    "--timeout requires --prompt or --prompt-file",
                ));
            }
            Command::New {
                workspace: parsed.value("--workspace"),
                cwd: parsed.value("--cwd"),
                launcher: parsed.value("--launcher"),
                title: parsed.value("--title"),
                name: parsed.value("--name"),
                command: parsed
                    .value("--command")
                    .map(|c| non_empty(command, "--command", c))
                    .transpose()?,
                prompt,
                timeout_ms,
                shared: parsed.flag("--shared"),
                recipe: !parsed.flag("--no-recipe"),
                focus: parsed.flag("--focus"),
            }
        }
        "split" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            let dir = match (parsed.flag("--right"), parsed.flag("--down")) {
                (true, false) => SplitDir::Right,
                (false, true) => SplitDir::Down,
                (true, true) => {
                    return Err(usage(command, "--right and --down are mutually exclusive"))
                }
                (false, false) => return Err(usage(command, "split requires --right or --down")),
            };
            Command::Split {
                target: target(p)?,
                dir,
                launcher: parsed.value("--launcher"),
                name: parsed.value("--name"),
                focus: parsed.flag("--focus"),
            }
        }
        "send" => {
            let p = expect_positionals(command, &parsed, &["target", "text"])?;
            let text = if p[1] == "-" {
                SendText::Stdin
            } else {
                SendText::Literal(p[1].clone())
            };
            let wait = parsed
                .value("--wait")
                .map(|v| parse_conds(command, "--wait", &v))
                .transpose()?;
            let timeout_ms = parsed
                .value("--timeout")
                .map(|v| parse_timeout(command, &v))
                .transpose()?;
            // --timeout 只限制 --wait 的等待；單獨出現時沒有任何作用，多半是寫錯了。
            if timeout_ms.is_some() && wait.is_none() {
                return Err(usage(command, "--timeout requires --wait"));
            }
            Command::Send {
                target: target(p)?,
                text,
                enter: parsed.flag("--enter"),
                paste: parsed.flag("--paste"),
                wait,
                timeout_ms,
            }
        }
        "keys" => {
            let Some((first, keys)) = parsed.positionals.split_first() else {
                return Err(usage(command, "missing <target>"));
            };
            if keys.is_empty() {
                return Err(usage(command, "missing <key>"));
            }
            Command::Keys {
                target: non_empty(command, "<target>", first.clone())?,
                keys: keys.to_vec(),
            }
        }
        "read" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            Command::Read {
                target: target(p)?,
                lines: parsed
                    .value("--lines")
                    .map(|v| parse_u64(command, "--lines", &v))
                    .transpose()?,
            }
        }
        "rename" => {
            let p = expect_positionals(command, &parsed, &["target", "title"])?;
            Command::Rename {
                target: target(p)?,
                title: p[1].clone(),
            }
        }
        "focus" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            Command::Focus { target: target(p)? }
        }
        "close" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            Command::Close {
                target: target(p)?,
                tree: parsed.flag("--tree"),
            }
        }
        "approve" | "reject" => {
            let p = expect_positionals(command, &parsed, &["target"])?;
            let target = target(p)?;
            let seq = parsed
                .value("--seq")
                .map(|v| parse_u64(command, "--seq", &v))
                .transpose()?;
            if command == "approve" {
                Command::Approve { target, seq }
            } else {
                Command::Reject { target, seq }
            }
        }
        _ => unreachable!("SYNTAX and this match must list the same subcommands"),
    };
    Ok(Invocation::Run { command: cmd, json })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &[&str]) -> Result<Invocation, UsageError> {
        let args: Vec<String> = line.iter().map(|s| s.to_string()).collect();
        parse_args(&args)
    }

    fn run(line: &[&str]) -> (Command, bool) {
        match parse(line) {
            Ok(Invocation::Run { command, json }) => (command, json),
            other => panic!("預期可執行的指令，得到 {other:?}"),
        }
    }

    fn cmd(line: &[&str]) -> Command {
        run(line).0
    }

    fn usage_err(line: &[&str]) -> UsageError {
        match parse(line) {
            Err(e) => e,
            Ok(other) => panic!("預期用法錯誤，得到 {other:?}"),
        }
    }

    #[test]
    fn help_and_version() {
        assert_eq!(parse(&["--help"]), Ok(Invocation::Help));
        assert_eq!(parse(&["-h"]), Ok(Invocation::Help));
        assert_eq!(parse(&["help"]), Ok(Invocation::Help));
        assert_eq!(parse(&["--version"]), Ok(Invocation::Version));
        assert_eq!(parse(&["-V"]), Ok(Invocation::Version));
        // 子指令後面的 --help 也印說明，即使其他參數不完整。
        assert_eq!(parse(&["split", "--help"]), Ok(Invocation::Help));
        // 但 `--` 之後的 --help 是要送出的文字。
        assert_eq!(
            cmd(&["send", "abcd", "--", "--help"]),
            Command::Send {
                target: "abcd".into(),
                text: SendText::Literal("--help".into()),
                enter: false,
                paste: false,
                wait: None,
                timeout_ms: None,
            }
        );
    }

    #[test]
    fn missing_or_unknown_subcommand() {
        let e = usage_err(&[]);
        assert_eq!(e.command, None);
        let e = usage_err(&["frobnicate"]);
        assert!(e.message.contains("frobnicate"));
        assert_eq!(e.command, None);
    }

    #[test]
    fn wait_for_several_conditions() {
        let both = vec![WaitCond::Finished, WaitCond::Waiting];
        assert_eq!(
            cmd(&["wait", "x", "--until", "finished,waiting"]),
            Command::Wait {
                target: "x".into(),
                until: both.clone(),
                after: None,
                timeout_ms: None,
            }
        );
        assert_eq!(
            cmd(&[
                "wait",
                "--children",
                "--any",
                "--since",
                "7",
                "--until",
                "finished,waiting"
            ]),
            Command::WaitChildren {
                mode: ChildrenMode::Any,
                until: both,
                since: Some(7),
                timeout_ms: None,
            }
        );
        for bad in [
            &["wait", "x", "--until", "finished,"][..],
            &["wait", "x", "--until", "done", "--since", "7"],
            &[
                "wait",
                "--children",
                "--all",
                "--until",
                "done",
                "--since",
                "7",
            ],
            &[
                "wait",
                "--children",
                "--any",
                "--until",
                "prompted",
                "--since",
                "7",
            ],
        ] {
            assert_eq!(usage_err(bad).command, Some("wait"), "{bad:?}");
        }
    }

    #[test]
    fn wait_output_keys_and_read() {
        assert_eq!(
            cmd(&["wait", "dev", "--output", "h - 顯示此說明", "--since", "3"]),
            Command::WaitOutput {
                target: "dev".into(),
                output: "h - 顯示此說明".into(),
                since: Some(3),
                timeout_ms: None,
            }
        );
        assert_eq!(
            cmd(&["keys", "dev", "ctrl+c", "-"]),
            Command::Keys {
                target: "dev".into(),
                keys: vec!["ctrl+c".into(), "-".into()],
            }
        );
        assert_eq!(
            cmd(&["read", "dev", "--lines", "60"]),
            Command::Read {
                target: "dev".into(),
                lines: Some(60),
            }
        );
        for bad in [
            &["wait", "dev", "--output", ""][..],
            &["wait", "dev", "--output", "x", "--until", "done"],
            &["wait", "--children", "--any", "--output", "x"],
            &["keys", "dev"],
            &["keys"],
            &["read"],
        ] {
            usage_err(bad);
        }
    }

    #[test]
    fn wait_children() {
        assert_eq!(
            cmd(&[
                "wait",
                "--children",
                "--any",
                "--until",
                "done",
                "--timeout",
                "60"
            ]),
            Command::WaitChildren {
                mode: ChildrenMode::Any,
                until: vec![WaitCond::Done],
                since: None,
                timeout_ms: Some(60_000),
            }
        );
        assert_eq!(
            cmd(&["wait", "--children", "--all", "--until", "finished"]),
            Command::WaitChildren {
                mode: ChildrenMode::All,
                until: vec![WaitCond::Finished],
                since: None,
                timeout_ms: None,
            }
        );
        for bad in [
            &["wait", "--children", "--until", "done"][..],
            &["wait", "--children", "--any", "--all", "--until", "done"],
            &["wait", "--children", "--any", "abcd", "--until", "done"],
            &[
                "wait",
                "--children",
                "--any",
                "--after",
                "3",
                "--until",
                "done",
            ],
            &["wait", "abcd", "--any", "--until", "done"],
        ] {
            assert!(parse(bad).is_err(), "應該拒絕 {bad:?}");
        }
        assert_eq!(
            cmd(&["wait", "abcd", "--until", "prompted"]),
            Command::Wait {
                target: "abcd".into(),
                until: vec![WaitCond::Prompted],
                after: None,
                timeout_ms: None,
            }
        );
    }

    #[test]
    fn close_tree() {
        assert_eq!(
            cmd(&["close", "w1", "--tree"]),
            Command::Close {
                target: "w1".into(),
                tree: true,
            }
        );
    }

    #[test]
    fn new_command_and_prompt() {
        match cmd(&[
            "new",
            "--command",
            "claude --model opus",
            "--prompt",
            "fix it",
            "--timeout",
            "90",
        ]) {
            Command::New {
                command,
                prompt,
                timeout_ms,
                ..
            } => {
                assert_eq!(command.as_deref(), Some("claude --model opus"));
                assert_eq!(prompt, Some(PromptSource::Literal("fix it".into())));
                assert_eq!(timeout_ms, Some(90_000));
            }
            other => panic!("預期 new，得到 {other:?}"),
        }
        match cmd(&["new", "--prompt-file", "task.md"]) {
            Command::New { prompt, .. } => {
                assert_eq!(prompt, Some(PromptSource::File("task.md".into())))
            }
            other => panic!("預期 new，得到 {other:?}"),
        }
        for bad in [
            &["new", "--command", "x", "--launcher", "claude-code"][..],
            &["new", "--prompt", "a", "--prompt-file", "f"],
            &["new", "--timeout", "10"],
            &["new", "--prompt", ""],
            &["new", "--command", ""],
        ] {
            assert!(parse(bad).is_err(), "應該拒絕 {bad:?}");
        }
    }

    #[test]
    fn names_and_children() {
        assert_eq!(
            cmd(&["list", "--children"]),
            Command::List {
                workspace: None,
                children: true,
            }
        );
        match cmd(&["new", "--name", "worker-1"]) {
            Command::New { name, .. } => assert_eq!(name.as_deref(), Some("worker-1")),
            other => panic!("預期 new，得到 {other:?}"),
        }
        match cmd(&["split", "@self", "--down", "--name=review"]) {
            Command::Split { name, .. } => assert_eq!(name.as_deref(), Some("review")),
            other => panic!("預期 split，得到 {other:?}"),
        }
        assert!(parse(&["new", "--name"]).is_err());
        assert!(parse(&["list", "--children=yes"]).is_err());
    }

    #[test]
    fn list() {
        assert_eq!(
            run(&["list"]),
            (
                Command::List {
                    workspace: None,
                    children: false
                },
                false
            )
        );
        assert_eq!(
            run(&["list", "--workspace", "api", "--json"]),
            (
                Command::List {
                    workspace: Some("api".into()),
                    children: false,
                },
                true
            )
        );
        assert_eq!(
            cmd(&["list", "--workspace=my ws"]),
            Command::List {
                workspace: Some("my ws".into()),
                children: false,
            }
        );
        assert_eq!(usage_err(&["list", "extra"]).command, Some("list"));
        assert!(usage_err(&["list", "--workspace"])
            .message
            .contains("--workspace"));
        assert!(usage_err(&["list", "--focus"]).message.contains("--focus"));
    }

    #[test]
    fn get_and_workspaces() {
        assert_eq!(
            run(&["get", "@self", "--json"]),
            (
                Command::Get {
                    target: "@self".into()
                },
                true
            )
        );
        assert!(usage_err(&["get"]).message.contains("<target>"));
        assert!(usage_err(&["get", ""])
            .message
            .contains("must not be empty"));
        assert_eq!(cmd(&["workspaces"]), Command::Workspaces);
        assert!(run(&["workspaces", "--json"]).1);
        assert!(parse(&["workspaces", "x"]).is_err());
    }

    #[test]
    fn wait() {
        assert_eq!(
            cmd(&["wait", "3f2a", "--until", "done"]),
            Command::Wait {
                target: "3f2a".into(),
                until: vec![WaitCond::Done],
                after: None,
                timeout_ms: None,
            }
        );
        assert_eq!(
            cmd(&[
                "wait",
                "--after",
                "42",
                "3f2a",
                "--until=idle",
                "--timeout",
                "1.5"
            ]),
            Command::Wait {
                target: "3f2a".into(),
                until: vec![WaitCond::Idle],
                after: Some(42),
                timeout_ms: Some(1500),
            }
        );
        for (word, cond) in [
            ("done", WaitCond::Done),
            ("error", WaitCond::Error),
            ("finished", WaitCond::Finished),
            ("waiting", WaitCond::Waiting),
            ("idle", WaitCond::Idle),
            ("exit", WaitCond::Exit),
        ] {
            match cmd(&["wait", "x", "--until", word]) {
                Command::Wait { until, .. } => assert_eq!(until, vec![cond]),
                other => panic!("{other:?}"),
            }
            assert_eq!(cond.as_str(), word);
        }
        assert_eq!(
            cmd(&["wait", "x", "--until", "done", "--timeout", "0"]),
            Command::Wait {
                target: "x".into(),
                until: vec![WaitCond::Done],
                after: None,
                timeout_ms: Some(0),
            }
        );
        assert!(usage_err(&["wait", "x"]).message.contains("--until"));
        assert!(usage_err(&["wait", "x", "--until", "thinking"])
            .message
            .contains("thinking"));
        assert!(
            usage_err(&["wait", "x", "--until", "done", "--after", "-1"])
                .message
                .contains("--after")
        );
        assert!(
            usage_err(&["wait", "x", "--until", "done", "--after", "abc"])
                .message
                .contains("--after")
        );
        assert!(
            usage_err(&["wait", "x", "--until", "done", "--timeout", "-3"])
                .message
                .contains("--timeout")
        );
        assert!(
            usage_err(&["wait", "x", "--until", "done", "--timeout", "soon"])
                .message
                .contains("--timeout")
        );
        assert!(
            usage_err(&["wait", "x", "--until", "done", "--timeout", "inf"])
                .message
                .contains("--timeout")
        );
        assert!(usage_err(&["wait", "--until", "done"])
            .message
            .contains("<target>"));
    }

    #[test]
    fn new() {
        assert_eq!(
            cmd(&["new"]),
            Command::New {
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
            }
        );
        assert_eq!(
            run(&[
                "new",
                "--workspace",
                "api",
                "--cwd",
                "C:\\repo\\api",
                "--launcher",
                "claude-code",
                "--title",
                "worker 1",
                "--no-recipe",
                "--focus",
                "--json",
            ]),
            (
                Command::New {
                    workspace: Some("api".into()),
                    cwd: Some("C:\\repo\\api".into()),
                    launcher: Some("claude-code".into()),
                    title: Some("worker 1".into()),
                    name: None,
                    command: None,
                    prompt: None,
                    timeout_ms: None,
                    shared: false,
                    recipe: false,
                    focus: true,
                },
                true
            )
        );
        // 值可以是單一個 `-` 或以 `-` 開頭的非選項字串。
        assert_eq!(
            cmd(&["new", "--title", "-draft-"]),
            Command::New {
                workspace: None,
                cwd: None,
                launcher: None,
                title: Some("-draft-".into()),
                name: None,
                command: None,
                prompt: None,
                timeout_ms: None,
                shared: false,
                recipe: true,
                focus: false,
            }
        );
        // 漏打值時不把下一個選項吃掉。
        assert!(usage_err(&["new", "--title", "--focus"])
            .message
            .contains("--title"));
        assert!(usage_err(&["new", "--focus=yes"])
            .message
            .contains("--focus"));
        assert!(usage_err(&["new", "--json=1"]).message.contains("--json"));
        assert!(usage_err(&["new", "positional"])
            .message
            .contains("positional"));
        assert!(usage_err(&["new", "--right"]).message.contains("--right"));
    }

    #[test]
    fn split() {
        assert_eq!(
            cmd(&["split", "@active", "--right"]),
            Command::Split {
                target: "@active".into(),
                dir: SplitDir::Right,
                launcher: None,
                name: None,
                focus: false,
            }
        );
        assert_eq!(
            cmd(&["split", "--down", "abcd", "--launcher", "codex", "--focus"]),
            Command::Split {
                target: "abcd".into(),
                dir: SplitDir::Down,
                launcher: Some("codex".into()),
                name: None,
                focus: true,
            }
        );
        assert!(usage_err(&["split", "abcd"]).message.contains("--right"));
        assert!(usage_err(&["split", "abcd", "--right", "--down"])
            .message
            .contains("mutually exclusive"));
        assert!(usage_err(&["split", "--right"])
            .message
            .contains("<target>"));
        assert_eq!(SplitDir::Right.as_str(), "right");
        assert_eq!(SplitDir::Down.as_str(), "down");
    }

    #[test]
    fn send() {
        assert_eq!(
            cmd(&["send", "abcd", "npm test", "--enter"]),
            Command::Send {
                target: "abcd".into(),
                text: SendText::Literal("npm test".into()),
                enter: true,
                paste: false,
                wait: None,
                timeout_ms: None,
            }
        );
        assert_eq!(
            run(&[
                "send",
                "abcd",
                "-",
                "--paste",
                "--wait",
                "done",
                "--timeout",
                "1800",
                "--json"
            ]),
            (
                Command::Send {
                    target: "abcd".into(),
                    text: SendText::Stdin,
                    enter: false,
                    paste: true,
                    wait: Some(vec![WaitCond::Done]),
                    timeout_ms: Some(1_800_000),
                },
                true
            )
        );
        // 空字串是合法的文字（例如只想送 --enter）。
        assert_eq!(
            cmd(&["send", "abcd", "", "--enter"]),
            Command::Send {
                target: "abcd".into(),
                text: SendText::Literal(String::new()),
                enter: true,
                paste: false,
                wait: None,
                timeout_ms: None,
            }
        );
        assert!(usage_err(&["send", "abcd"]).message.contains("<text>"));
        assert!(usage_err(&["send", "abcd", "a", "b"])
            .message
            .contains("quote"));
        assert!(usage_err(&["send", "abcd", "-n"]).message.contains("-n"));
        assert!(usage_err(&["send", "abcd", "x", "--timeout", "5"])
            .message
            .contains("--wait"));
        assert!(usage_err(&["send", "abcd", "x", "--wait", "thinking"])
            .message
            .contains("--wait"));
    }

    #[test]
    fn rename_focus_close() {
        assert_eq!(
            cmd(&["rename", "abcd", "新標題"]),
            Command::Rename {
                target: "abcd".into(),
                title: "新標題".into(),
            }
        );
        // 空標題 = 解除鎖定，和 UI 清空名稱的行為一致，所以允許。
        assert_eq!(
            cmd(&["rename", "abcd", ""]),
            Command::Rename {
                target: "abcd".into(),
                title: String::new(),
            }
        );
        assert!(usage_err(&["rename", "abcd"]).message.contains("<title>"));
        assert_eq!(
            cmd(&["focus", "abcd"]),
            Command::Focus {
                target: "abcd".into()
            }
        );
        assert_eq!(
            run(&["close", "@self", "--json"]),
            (
                Command::Close {
                    target: "@self".into(),
                    tree: false,
                },
                true
            )
        );
        assert!(usage_err(&["close"]).message.contains("<target>"));
        assert!(usage_err(&["focus", "a", "b"]).message.contains("b"));
    }

    #[test]
    fn approve_reject() {
        assert_eq!(
            cmd(&["approve", "abcd", "--seq", "7"]),
            Command::Approve {
                target: "abcd".into(),
                seq: Some(7),
            }
        );
        assert_eq!(
            cmd(&["reject", "abcd"]),
            Command::Reject {
                target: "abcd".into(),
                seq: None,
            }
        );
        assert!(usage_err(&["approve", "abcd", "--seq", "x"])
            .message
            .contains("--seq"));
        assert!(usage_err(&["reject", "abcd", "--seq"])
            .message
            .contains("--seq"));
        assert_eq!(usage_err(&["approve"]).command, Some("approve"));
    }

    #[test]
    fn every_command_has_syntax() {
        for (name, line) in SYNTAX {
            assert_eq!(syntax_of(name), Some(*line));
            assert!(line.starts_with(&format!("helm-ctl {name}")));
        }
        assert_eq!(syntax_of("nope"), None);
    }
}
