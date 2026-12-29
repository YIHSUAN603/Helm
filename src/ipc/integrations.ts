// CLI agent 整合安裝（Rust 端 integrations.rs）：查詢/寫入使用者層級的
// Claude Code hooks 與 statusline 設定；Codex 只回報 hooks 狀態與產生片段（不自動改它的設定檔）。
import { invoke } from "@tauri-apps/api/core";

export interface IntegrationStatus {
  claudeHooks: boolean;
  /** 手機「可操作」需要的 PermissionRequest hook；沒裝不影響 claudeHooks。 */
  claudePermissionHook: boolean;
  /** "none" 未設定 / "helm" 我們裝的 / "other" 使用者自己的。 */
  claudeStatusline: "none" | "helm" | "other";
  /** hooks.json 或 config.toml 的 [hooks] 已接上 Helm（是否已在 /hooks 信任讀不到）。 */
  codexHooks: boolean;
  codexHooksDisabled: boolean;
}

export interface CodexHooksSnippet {
  /** 可貼進 hooks.json 的 JSON。 */
  snippet: string;
  /** 該貼去的 hooks.json 絕對路徑（尊重 CODEX_HOME）。 */
  path: string;
}

/** 查詢各整合項狀態；純瀏覽器環境回 null（設定頁隱藏整合區塊）。 */
export async function integrationStatus(): Promise<IntegrationStatus | null> {
  try {
    return await invoke<IntegrationStatus>("integration_status");
  } catch {
    return null;
  }
}

export function installClaudeHooks(): Promise<void> {
  return invoke("install_claude_hooks");
}

export function installClaudeStatusline(): Promise<void> {
  return invoke("install_claude_statusline");
}

/** 補齊 Codex hooks 的片段；若已齊全則回 null。Windows 上會先準備轉發腳本。 */
export function codexHooksSnippet(): Promise<CodexHooksSnippet | null> {
  return invoke("codex_hooks_snippet");
}
