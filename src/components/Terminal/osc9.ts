// OSC 9 payload 過濾（純函式，node 可測）。
// 序列格式：`\x1b]9;<訊息>\x07`，handler 收到的是 `<訊息>` 這段。
//
// 麻煩在於 OSC 9 被兩種用途共用：桌面通知（Codex 只發這種），以及 ConEmu /
// Windows Terminal 的子命令（進度 9;4、工作目錄 9;9、提示起點 9;12，
// ConEmu 另有 9;1～9;3）。
// session 一旦被標成 codex，任何程式（winget、pwsh、build tool）發的進度序列
// 都會落到 deriveNotifySignal 的 fallthrough 被當成「回合結束」，於是誤報 done
// 並清掉 hook waiting 狀態——狀態燈在使用者正被要求審批時變綠。Windows 上這種
// 序列特別常見，故在這裡先擋掉。

/** Filter an OSC 9 payload. Returns the user-facing notification text, or null
 *  for recognized ConEmu/Windows Terminal subcommands and empty payloads
 *  (nothing to derive agent state from). */
export function decodeOsc9(data: string): string | null {
  const text = data.trim();
  if (!text) return null;
  // 只認已知的子命令編號，保留以數字開頭的通知（例如 "3 files changed"）。
  if (/^(?:[1-4]|9|12)(;|$)/.test(text)) return null;
  return text;
}
