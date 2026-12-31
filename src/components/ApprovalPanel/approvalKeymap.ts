// 審批面板的按鍵表（區域層裸鍵；不含 DOM，供 node 測試與快捷鍵說明產生器使用）。
// j/k 等移動由 focus/listNav 處理；Enter 是按鈕原生行為（前往該終端）。
import { hasNonShiftModifier } from "../../focus/listNav.ts";
import type { GitKeyLike, KeyBinding } from "../ChangedFilesPanel/gitPanelKeymap.ts";

export type ApprovalShortcut = "approve" | "reject";

/** 與全域的 Ctrl+A y / Ctrl+A N 同字母、同大小寫。 */
export const APPROVAL_TABLE: KeyBinding<ApprovalShortcut>[] = [
  { keys: ["y"], action: "approve", titleKey: "shortcut.approval.approve" },
  { keys: ["N"], action: "reject", titleKey: "shortcut.approval.reject" },
];

export function resolveApprovalKey(e: GitKeyLike): ApprovalShortcut | null {
  if (hasNonShiftModifier(e)) return null;
  return APPROVAL_TABLE.find((b) => b.keys.includes(e.key))?.action ?? null;
}
