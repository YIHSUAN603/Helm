// 「自動核准」的選項挑選（純函式，node 測試）。
import type { PermissionOption } from "./types.ts";

/**
 * 只挑轉接器明確標成 allow_once 的選項。絕不挑 allow_always：那會在 agent 端留下永久規則，
 * 關掉自動核准後也收不回來。kind 必須完全相等，沒有就回 undefined（照常顯示審批）。
 */
export function pickAutoApproveOption(options: readonly PermissionOption[]): PermissionOption | undefined {
  return options.find((option) => option.kind === "allow_once");
}
