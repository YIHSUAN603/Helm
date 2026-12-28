// 手機權限的可用性規則（docs/mobile-chat-design.md §4.1），純函式。
import type { IntegrationStatus } from "../ipc/integrations";
import type { TelegramErrorCode } from "../ipc/telegram";
import type { PhoneAccess } from "../store/sessionSnapshotSchema.ts";
import type { Session } from "../store/sessions";
import { activeAgentIdFor } from "../store/sidebarProjection.ts";

export type OperateBlock = "checking" | "noAgent" | "unsupported" | "claudeHook" | "codexHook" | "codexDisabled";

/**
 * 不能設為「可操作」的原因；null = 可以。
 * integrations：undefined = 還在查詢，null = 查不到（視同沒裝 hook）。
 */
export function operateBlock(
  session: Pick<Session, "kind" | "agentId" | "agentRunning" | "status">,
  integrations: IntegrationStatus | null | undefined,
): OperateBlock | null {
  if (session.kind === "acp") return null;
  // agent 結束後身分仍保留，要看它是否還在執行。
  const agentId = activeAgentIdFor(session);
  if (!agentId) return "noAgent";
  if (agentId !== "claude-code" && agentId !== "codex") return "unsupported";
  if (integrations === undefined) return "checking";
  if (agentId === "claude-code") return integrations?.claudePermissionHook ? null : "claudeHook";
  if (!integrations?.codexHooks) return "codexHook";
  return integrations.codexHooksDisabled ? "codexDisabled" : null;
}

/** 「對話」包含「可操作」的全部功能。 */
export function allowsOperate(access: PhoneAccess | undefined): boolean {
  return access === "operate" || access === "chat";
}

export type ChatBlock = "chatAcpOnly" | "chatAutoApprove";

/** 不能設為「對話」的原因；null = 可以。自動核准時從手機送需求等於免審批執行，兩者不能並存。 */
export function chatBlock(session: Pick<Session, "kind">, autoApprove: boolean): ChatBlock | null {
  if (session.kind !== "acp") return "chatAcpOnly";
  return autoApprove ? "chatAutoApprove" : null;
}

/** 不能開啟自動核准的原因；null = 可以。與 chatBlock 是同一條互斥規則的另一面，關閉一律允許。 */
export function autoApproveBlock(session: Pick<Session, "phoneAccess"> | undefined): "autoApproveChat" | null {
  return session?.phoneAccess === "chat" ? "autoApproveChat" : null;
}

/** 缺 hook 的原因可以到「Agent 整合」處理。 */
export function needsIntegration(block: OperateBlock | null): boolean {
  return block === "claudeHook" || block === "codexHook" || block === "codexDisabled";
}

// Record 讓新增的錯誤代碼沒有對應訊息時編譯失敗。
export const PHONE_ERROR_KEYS: Record<TelegramErrorCode, string> = {
  invalid_token: "phone.error.invalid_token",
  unauthorized: "phone.error.unauthorized",
  conflict: "phone.error.conflict",
  network: "phone.error.network",
  storage: "phone.error.storage",
  not_paired: "phone.error.not_paired",
  pairing_expired: "phone.error.pairing_expired",
  pairing_mismatch: "phone.error.pairing_mismatch",
  rejected: "phone.error.rejected",
  internal: "phone.error.internal",
};

/** 指令的 reject 值轉成已知代碼；未知內容一律當 internal，不原樣顯示。 */
export function phoneErrorCode(error: unknown): TelegramErrorCode {
  return typeof error === "string" && Object.prototype.hasOwnProperty.call(PHONE_ERROR_KEYS, error)
    ? (error as TelegramErrorCode)
    : "internal";
}
