// 請求的前半段：驗證 → 解析 target → 授權。純函式，node 測試。
//
// 從 handler.ts 拆出來，是為了讓「哪些請求會被擋下」整條路徑都能在 node 裡測：
// handler 依賴 Zustand store 與 Tauri IPC，載不進測試；這裡只吃一份純資料的
// 世界快照（PreflightWorld），由 handler 在收到請求時組出來。
import { authorize, type CtlPermissions } from "./authorize.ts";
import type { InfluenceMap } from "./influence.ts";
import { targetOf, validateRequest, type CtlFailure, type CtlRequest } from "./protocol.ts";
import { resolvePrefix, resolveTarget } from "./resolveTarget.ts";

export interface PreflightWorld {
  sessions: readonly { id: string; agentId: string | null }[];
  activeId: string | null;
  callerId: string;
  permissions: CtlPermissions;
  influence: InfluenceMap;
  /** 最近關掉的 session id（`wait --until exit` 續等時目標已不在清單裡）。 */
  closedIds: readonly string[];
}

export type Preflight =
  | {
      ok: true;
      req: CtlRequest;
      /** 解析後的完整 id；沒有 target 的指令為 null。 */
      targetId: string | null;
      /** 只會出現在 wait：target 是最近關掉的 session。 */
      gone: boolean;
    }
  | { ok: false; failure: CtlFailure };

export function preflight(cmd: unknown, args: unknown, world: PreflightWorld): Preflight {
  const v = validateRequest(cmd, args);
  if (!v.ok) return v;
  const req = v.req;
  const ref = targetOf(req);

  let targetId: string | null = null;
  let gone = false;
  if (ref !== null) {
    const r = resolveTarget(world.sessions, ref, world.callerId, world.activeId);
    if (r.ok) {
      targetId = r.id;
    } else if (req.cmd === "wait" && r.failure.code === "not_found") {
      // 長輪詢之間 session 被關掉：CLI 帶同一個 target 續等，這時要回「已結束」
      // 而不是「找不到」，否則 `wait --until exit` 永遠等不到成立的那一刻。
      const closed = resolvePrefix(world.closedIds, ref);
      if (!closed.ok) return r;
      targetId = closed.id;
      gone = true;
    } else {
      return r;
    }
  }

  const target =
    targetId === null || gone
      ? null
      : { id: targetId, agentId: world.sessions.find((s) => s.id === targetId)?.agentId ?? null };
  const denied = authorize(req.cmd, world.callerId, target, world.permissions, world.influence);
  if (denied) return { ok: false, failure: denied };
  return { ok: true, req, targetId, gone };
}
