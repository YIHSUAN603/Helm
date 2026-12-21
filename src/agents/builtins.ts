// 內建 agent profiles 與 launchers。
// 這些只是「預設值」——使用者可透過 app config dir 的 agents.json 覆寫或新增，
// 所以本系統並不綁定 Claude Code / Codex，任何 CLI agent 都能加進來。
import type { AgentLauncher, AgentProfile } from "./types";

// 通用 fallback：涵蓋常見的審批/錯誤字樣，適用任何未特別定義的工具。
export const GENERIC_PROFILE: AgentProfile = {
  id: "generic",
  label: "Agent",
  states: {
    // Strong signals only. y/n forms are anchored to end of line so an
    // already-answered prompt still visible on screen ("... (y/n): y") no
    // longer counts; case variants are enumerated because waiting patterns
    // are matched case-sensitively (see engine.deriveState).
      waiting:
      "\\([yY]\\/[nN]\\)\\s*:?\\s*$|\\[[yY]\\/[nN]\\]\\s*:?\\s*$|❯\\s*\\d+\\.\\s*(Yes|Allow|Run|Apply|Proceed)",
    thinking: "thinking|working|analyz|generating|processing|⠋|⠙|⠹|⠸|⠼",
    tool: "running|executing|\\$\\s|\\brunning tool\\b|tool call",
    error: "\\berror\\b|\\bfailed\\b|traceback|exception",
    done: "\\bdone\\b|completed|finished|✔|✓",
  },
  extract: {
    cost: "cost[^$]*\\$\\s?([0-9]+(?:\\.[0-9]+)?)",
    tokensIn: "([0-9,]+)\\s*(?:input|prompt)\\s*tokens",
    tokensOut: "([0-9,]+)\\s*(?:output|completion)\\s*tokens",
    fileChange:
      "\\b(edited|wrote|created|modified|updated|edit|write|create|update)\\b[:\\s]+([^\\s]+\\.[A-Za-z0-9]+)",
  },
  approve: "y\r",
  reject: "n\r",
};

export const BUILTIN_PROFILES: AgentProfile[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    // 只認 CLI 自己的歡迎畫面（"Claude Code v2.1.351"、舊版 "Welcome to Claude
    // Code"）：一般文字裡的 "anthropic"、"Claude Code"、"claude.ai/code"（cat 一個
    // 用到 SDK 的 package.json、CLAUDE.md）會讓純 shell 被誤標成 Claude Code。
    // 2.1.351 之後的主要身分來源是 OSC 7501 的 app=claude-code，這裡只是後備。
    detectOutput: "Claude Code v\\d|Welcome to Claude Code",
    // 終端標題：忙碌時「spinner + 任務摘要」，靜止（閒置/審批/完成）時
    // 「✳ + 摘要」，退出時清成空字串。spinner 字元隨版本不同：2.1.206 是盲文
    // （U+2800–U+28FF），2.1.351（Windows 實測）是 ◐◑ 等圓形四分（U+25D0–
    // U+25D3），兩種都收。標題分不出審批與閒置，waiting 仍靠畫面掃描。
    // 終端機回覆 OSC 7501 探測後 Claude Code 就不再放 spinner，改由下方的
    // programStatus 提供狀態；標題訊號只剩沒回覆探測時（舊版）才用得到。
    title: { busy: "^[\\u2800-\\u28FF\\u25D0-\\u25D3]", rest: "^✳" },
    // OSC 7501 回報（2.1.351 實測）：state=working / blocked（kind=permission
    // 或 question，msg 是 "approve Bash: …" / "answer: …"）/ done / idle /
    // clear，app=claude-code。
    programStatus: { app: "claude-code" },
    states: {
    // 以下皆對照 Claude Code 2.1.x 實際 TUI 輸出校準。
      // Only match an active approval menu: the ❯ arrow pointing at a
      // numbered affirmative option. Matched per line and case-sensitively
      // (engine.deriveState), so a trailing ❯ prompt plus a numbered list on
      // another line, or lowercase prose like "1. yes we could", won't trigger.
      waiting: "❯\\s*\\d+\\.\\s*(Yes|Allow|Run|Apply|Proceed|Create)",
      // 思考中：spinner 提示「(esc to interrupt)」或 "thinking" 字樣；單獨的
      // 裝飾性星號 ✻✽… 不算——閒置畫面會殘留星號，否則會蓋掉 composer-at-rest
      // 的 done 判定，讓閒置燈跟思考中燈一樣跳動（見 engine.deriveState）。
      thinking: "esc to interrupt|\\bthinking\\b",
      // 工具呼叫：bullet 後接工具動詞（● Write(...) / ⏺ Running …）。
      // 2.1.206 實測 bullet 是 ● U+25CF；保留 ⏺ 相容舊版。
      tool: "[⏺●]\\s*(Running|Ran|Reading|Writing|Searching|Fetching|Update|Edit|MultiEdit|Write|Read|Create|Bash|Grep|Glob)\\b",
      error: "\\berror\\b|failed|API Error",
      // 完成：「Done.」、「Worked for 5s」或 2.1.x 的隨機動詞完成行
      // （✻ Crunched for 12s / ✻ Cogitated for 13s …）。
      done: "\\bDone\\.|Worked for \\d|✻\\s+\\w+ for \\d+s",
      // 排除啟動/設定類的一次性提示（信任資料夾、選主題、登入等）。
      ignore:
        "trust\\s*(this folder|the files)|Security\\s*guide|choose.*text style|Select\\s*(theme|login)|Sign in|Log in|Welcome to Claude",
      // 輸入框（composer）列：圓角框內的「│ > …」或閒置時的「? for shortcuts」
      // 提示。作用中的審批對話框會取代輸入框，所以它出現在選單下方時，
      // 該選單必為已回答的殘影（見 engine.deriveState 的 stale-menu veto）。
      inputBox: "^\\s*│\\s*>(\\s|$)|\\?\\s*for shortcuts",
      // AskUserQuestion 這類任意選項的選單列；engine 要求上方有問題行才判
      // waiting（kind = "question"），散文編號清單不會誤判。
      menuOption: "^\\s*❯\\s*\\d+\\.\\s",
      // plan 模式的執行確認對話框標記 → kind = "plan"（請對照實際 TUI 校準）。
      planMode: "Would you like to proceed\\?|Here is Claude'?s plan",
      // 純文字提問：訊息最後一行以問號結尾（行尾錨定，避免句中問號誤判）。
      // 只在 composer 閒置時比對輸入框上方最後一條內容行（見 engine.deriveState）。
      question: "[?？]\\s*$",
    },
    extract: {
      // 成本：/cost 指令輸出的「Total cost: $X」。
      cost: "(?:total cost|cost)[:\\s]*\\$\\s?([0-9]+(?:\\.[0-9]+)?)",
      // Token 用量顯示於底部：↑ 輸入 / ↓ 輸出，可能帶 k/m 縮寫
      // （例：↑ 75 tokens、↓ 2.1k tokens）。
      tokensIn: "↑\\s*([0-9,]+(?:\\.[0-9]+)?[kmb]?)\\s*tokens?",
      tokensOut: "↓\\s*([0-9,]+(?:\\.[0-9]+)?[kmb]?)\\s*tokens?",
      // 檔案變更：Update/Edit/Write/Create(路徑)（例：⏺ Update(demo.txt)）。
      fileChange: "\\b(Update|Edit|MultiEdit|Write|Create)\\(([^)]+)\\)",
    },
    // 接續對話。`--resume <id>` 用的是 hook payload 收下來的 session_id；
    // `--continue` 是沒裝 hook（拿不到 id）時的降級路徑。兩者都**以目錄為
    // scope** —— 在別的目錄執行只會得到 failure 那行訊息，所以呼叫端在寫入
    // PTY 前會先確認工作目錄還在（見 commands/actions.ts）。
    resume: {
      byId: "claude --resume {id}",
      latest: "claude --continue",
      failure: "No conversation found",
    },
    // 預設按 Enter 接受被 highlight 的第一項；請依實際 UI 於 agents.json 微調。
    approve: "\r",
    reject: "\x1b", // Esc
  },
  {
    id: "codex",
    label: "Codex",
    // No bare "codex": a session must not get permanently tagged just because
    // a filename or chat line mentions the word.
    detectOutput: "Codex CLI|OpenAI Codex",
    // 終端標題（0.146.0）：預設 activity + project-name；忙碌時是盲文
    // spinner，等待操作時是會閃爍的 [ ! ] / [ . ] Action Required。
    // 靜止時只剩專案名，無固定字元可安全辨識，故 rest 不填。
    title: {
      busy: "^[\\u2800-\\u28FF]",
      waiting: "^\\[ [!.] \\] Action Required(?:\\b|$)",
    },
    // OSC 7501 回報（0.179.0 於 ConPTY 實測）：不需任何設定、也不等探測回覆，
    // 一啟動就送 state=idle:app=codex。blocked 帶 kind=permission 但不帶 msg，
    // 提示文字由畫面掃描（或 PermissionRequest hook）補上。
    programStatus: { app: "codex" },
    // OSC 9 訊息（使用者自行在 config.toml 的 [tui] 下設 notification_method =
    // "osc9"、notification_condition = "always" 才會送；Helm 不再要求這項設定，
    // 只是收到時照樣採用，給沒有 OSC 7501 的舊版 Codex 用）。前綴來自 Codex
    // 0.178.0 的 tui/src/chatwidget/notifications.rs；回合完成則通常是回覆預覽。
    notify: {
      waiting: "^Approval requested|^Codex wants to edit",
      plan: "^Plan mode prompt:",
      question: "^Approval requested by ",
      asyncQuestion: "^Question: ",
    },
    states: {
      // Approval menu (current Codex TUI): the › selection arrow on a numbered
      // affirmative option ("› 1. Yes, proceed (y)"). The arrow row only exists
      // while the menu is live, so answered prompts left in the viewport don't
      // match. Legacy y/n prompts kept, anchored to end of line (answered
      // prompts stay visible on screen); waiting is matched case-sensitively.
      waiting:
        "[›❯]\\s*\\d+\\.\\s*(Yes|Approve|Allow|Run|Proceed)|Allow command|Run this command|[Aa]pprove\\?|Apply patch\\?|\\([yY]\\/[nN]\\)\\s*:?\\s*$",
      // 工作中的狀態列（0.163.0 實測）：「• Working (5s • esc to interrupt)」，
      // 完成後換成「Worked for 3s • 5:14 PM」。只錨定 esc to interrupt：舊的
      // Thinking|Working|Reasoning 不分大小寫，會命中開場說明的「/model -
      // choose what model and reasoning effort to use」與使用者自己打的提示，
      // 回合結束後燈號因此跳回思考中。
      thinking: "esc to interrupt",
      // 回答後 composer 會恢復；其上方殘留的選單不再是待核准。
      // 排除帶編號的選項列，避免把仍有效的選單當成 composer。
      inputBox: "^\\s*›(?!\\s*\\d+\\.\\s)(?:\\s|$)",
      question: "[?？]\\s*$",
      tool: "Running|exec|\\$\\s|patch",
      error: "\\berror\\b|failed",
      done: "\\bdone\\b|completed",
      // Question menu with arbitrary option text ("› 1. 取代箭頭數字"); the
      // engine requires a question line above before treating it as waiting
      // (kind = "question"), so prose numbered lists don't misfire. The arrow
      // row only exists while the menu is live.
      menuOption: "^\\s*[›❯]\\s*\\d+\\.\\s",
    },
    extract: {
      cost: "cost[:\\s]*\\$\\s?([0-9]+(?:\\.[0-9]+)?)",
      // Helm 從 TUI 讀取 context；Codex 的其他用量欄位取決於 /statusline 設定。
      contextLeftPercent: "([0-9]+(?:\\.[0-9]+)?)%\\s*context\\s*left",
      fileChange: "\\b(Apply patch|patch|edit|create|update)\\b.*?([^\\s]+\\.[A-Za-z0-9]+)",
    },
    // 接續對話（0.163.0 實測）。`{id}` 是 hook payload 的 session_id（Codex 的
    // thread UUID，SessionStart 一開場就送）；`--last` 是沒裝 hook 時的降級，
    // 只看目前目錄的 session（另有 --all 跨目錄），與 claude --continue 同語義。
    // 失敗訊息：TUI 印 "No saved session found with ID …"，exec 路徑則是
    // "no rollout found for thread id …"。`--last` 在該目錄沒有任何 session 時
    // 不報錯、直接開新對話，所以它沒有 failure 可比對 —— 這正是 resume.ts 把它
    // 標成 "continue" 而非 "resume" 的原因。
    resume: {
      byId: "codex resume {id}",
      latest: "codex resume --last",
      failure: "No saved session found|no rollout found",
    },
    // 選單的 "Yes, proceed (y)" 是單鍵快捷：按下 y 就核准並關閉選單，不需要
    // Enter。多送的 \r 會落在接下來的畫面上 —— 若緊接著是下一個審批選單，
    // Enter 會直接按下它預設 highlight 的 "Yes"，等於替使用者核准了一個他還沒
    // 看到的指令。
    approve: "y",
    // The menu binds "No" to Esc; "n\r" would press Enter on the highlighted
    // "Yes, proceed" and approve instead.
    reject: "\x1b",
  },
  GENERIC_PROFILE,
];

export const BUILTIN_LAUNCHERS: AgentLauncher[] = [
  { label: "Shell", command: "", profileId: null },
  { label: "Claude Code", command: "claude", profileId: "claude-code" },
  { label: "Codex", command: "codex", profileId: "codex" },
  { label: "Claude Code (ACP)", command: "", profileId: "claude-code", acp: { id: "claude-code", command: "claude-agent-acp", install: {
    command: "npm install -g @agentclientprotocol/claude-agent-acp",
    docs: "https://github.com/agentclientprotocol/claude-agent-acp#standalone-executables",
  } } },
  { label: "Codex (ACP)", command: "", profileId: "codex", acp: { id: "codex", command: "codex-acp", install: {
    command: "npm install -g @agentclientprotocol/codex-acp",
    docs: "https://github.com/agentclientprotocol/codex-acp#installation",
  } } },
];
