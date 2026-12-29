// 請求的前半段：驗證 → 解析 target → 授權。純函式，node 測試。
//
// 從 handler.ts 拆出來，是為了讓「哪些請求會被擋下」整條路徑都能在 node 裡測：
// handler 依賴 Zustand store 與 Tauri IPC，載不進測試；這裡只吃一份純資料的
// 世界快照（PreflightWorld），由 handler 在收到請求時組出來。
import { authorize, authorizeOutput, type CtlPermissions } from "./authorize.ts";
import type { InfluenceMap } from "./influence.ts";
import { targetOf, validateRequest, type CtlFailure, type CtlRequest } from "./protocol.ts";
import { resolvePrefix, resolveTarget } from "./resolveTarget.ts";
import { isDescendant } from "./lineage.ts";
import { nameTakenFailure, validateName } from "./names.ts";

export interface PreflightWorld {
  sessions: readonly { id: string; agentId: string | null; agentState?: string; kind?: "pty" | "acp" }[];
  activeId: string | null;
  callerId: string;
  permissions: CtlPermissions;
  influence: InfluenceMap;
  /** 最近關掉的 session id（`wait --until exit` 續等時目標已不在清單裡）。 */
  closedIds: readonly string[];
  /** 存活 session 的名稱 → id。 */
  names: ReadonlyMap<string, string>;
  /** 最近關掉的 session 的名稱 → id（同 closedIds，給 wait 用名稱續等）。 */
  closedNames: ReadonlyMap<string, string>;
  /** 子 id → 建立者 id。 */
  spawnedBy: ReadonlyMap<string, string>;
  /** 以 `new --shared` 開出的 session。 */
  sharedIds: ReadonlySet<string>;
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

  // 名稱放在授權之前檢查：格式錯誤是參數問題，和權限無關，先回報比較好懂。
  // 這裡的重名檢查只是提早失敗；handler 在真正建立前（中間可能有 await）會再查一次。
  if ((req.cmd === "new" || req.cmd === "split") && req.name !== undefined) {
    const bad = validateName(req.name);
    if (bad) return { ok: false, failure: bad };
    if (world.names.has(req.name)) return { ok: false, failure: nameTakenFailure(req.name) };
  }

  let targetId: string | null = null;
  let gone = false;
  if (ref !== null) {
    const r = resolveTarget(world.sessions, ref, world.callerId, world.activeId, world.names);
    if (r.ok) {
      targetId = r.id;
    } else if (req.cmd === "wait" && r.failure.code === "not_found") {
      // 長輪詢之間 session 被關掉：CLI 帶同一個 target 續等，這時要回「已結束」
      // 而不是「找不到」，否則 `wait --until exit` 永遠等不到成立的那一刻。
      const closedByName = world.closedNames.get(ref);
      const closed =
        closedByName !== undefined
          ? { ok: true as const, id: closedByName }
          : resolvePrefix(world.closedIds, ref);
      if (!closed.ok) return r;
      targetId = closed.id;
      gone = true;
    } else {
      return r;
    }
  }

  const found = targetId === null || gone ? undefined : world.sessions.find((s) => s.id === targetId);
  const target =
    targetId === null || gone
      ? null
      : {
          id: targetId,
          agentId: found?.agentId ?? null,
          // Sending a prompt to an ACP agent cannot answer a permission request.
          waiting: found?.kind !== "acp" && found?.agentState === "waiting",
        };
  const denied = authorize(req.cmd, world.callerId, target, world.permissions, world.influence);
  if (denied) return { ok: false, failure: denied };
  if (req.cmd === "read" || (req.cmd === "wait" && "output" in req)) {
    const allowed =
      targetId === null || gone || world.sharedIds.has(targetId) ||
      isDescendant(world.spawnedBy, world.callerId, targetId);
    const unreadable = authorizeOutput(allowed, world.permissions);
    if (unreadable) return { ok: false, failure: unreadable };
  }
  return { ok: true, req, targetId, gone };
}
