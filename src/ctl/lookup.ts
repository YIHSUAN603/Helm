// `--workspace` / `--launcher` 參數的查找。純函式，node 測試。
import type { CtlFailure } from "./protocol.ts";
import type { AgentLauncher } from "../agents/types.ts";

export type Found<T> = { ok: true; value: T } | { ok: false; failure: CtlFailure };

/**
 * workspace：先比 id，再比完整名稱（區分大小寫，與側欄顯示一致）。名稱可以被
 * 使用者改成重複的，重複時回 ambiguous —— 在不確定的 workspace 開 session，
 * 等於讓 recipe 的 command 跑在錯的資料夾。
 */
export function findWorkspace<W extends { id: string; name: string }>(
  workspaces: readonly W[],
  ref: string,
): Found<W> {
  const byId = workspaces.find((w) => w.id === ref);
  if (byId) return { ok: true, value: byId };
  const byName = workspaces.filter((w) => w.name === ref);
  if (byName.length === 1) return { ok: true, value: byName[0] };
  if (byName.length > 1) {
    return {
      ok: false,
      failure: {
        code: "ambiguous",
        message: `${byName.length} workspaces are named ${ref}; use its id instead`,
      },
    };
  }
  return {
    ok: false,
    failure: { code: "not_found", message: `No workspace named or with id ${ref}` },
  };
}

/**
 * launcher：AgentLauncher 本身沒有 id 欄位，所以「launcher id」指的是它對應的
 * profile id（例如 `claude-code`，同設計稿的範例）；比不到再退回完整標籤。
 * profile id 優先配對 PTY launcher，保留既有腳本的啟動方式。ACP 可用完整標籤選取。
 */
export function findLauncher<L extends Pick<AgentLauncher, "label" | "profileId" | "acp">>(
  launchers: readonly L[],
  ref: string,
): Found<L> {
  const hit =
    launchers.find((l) => l.profileId === ref && !l.acp) ??
    launchers.find((l) => l.profileId === ref) ??
    launchers.find((l) => l.label === ref);
  if (hit) return { ok: true, value: hit };
  return {
    ok: false,
    failure: { code: "not_found", message: `No launcher with id or name ${ref}` },
  };
}
