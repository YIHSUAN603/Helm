// 父子關係 spawnedBy（docs/scripting-design.md §12.3 ③）。純函式，node 測試。
//
// spawnedBy(子) = 用 new／split 直接建立它的 session。和 influencedBy 的差別：
// influencedBy 連 send 過的對象都算，是審批界線用的；spawnedBy 只記建立關係，
// 是「管理自己開出來的 worker」用的（list --children、wait --children、
// close --tree）。
//
// 已關閉 session 的那一筆刻意保留（見 runtime.ts）：A 開 B、B 開 C、B 先關掉，
// C 仍然屬於 A 的子孫，close A --tree 要能找到它。

/** 快照只保留連接存活 session 的路徑（§12.6），最上層存活祖先以上的紀錄就丟掉。 */
export function pruneSpawnedBy(
  spawnedBy: ReadonlyMap<string, string>,
  alive: ReadonlySet<string>,
): Map<string, string> {
  const kept = new Map<string, string>();
  const visited = new Set<string>();
  for (const start of alive) {
    const path = new Map<string, string>();
    let child = start;
    let ancestor = start;
    while (!visited.has(child)) {
      visited.add(child);
      const parent = spawnedBy.get(child);
      if (!parent || parent === child || path.has(parent)) break;
      path.set(child, parent);
      // 接上已保留的路徑也能抵達存活祖先。
      if (alive.has(parent) || kept.has(parent)) ancestor = parent;
      child = parent;
    }
    for (const [id, parent] of path) {
      if (id === ancestor) break;
      kept.set(id, parent);
    }
  }
  return kept;
}

/**
 * 呼叫者的直接子 session，依 `alive` 的順序（傳 store 的 sessions 順序，就是
 * 側欄的全域順序）。只回傳還活著的。
 */
export function childrenOf(
  spawnedBy: ReadonlyMap<string, string>,
  alive: readonly string[],
  parent: string,
): string[] {
  return alive.filter((id) => id !== parent && spawnedBy.get(id) === parent);
}

/**
 * id 是不是 ancestor 的子孫（自己不算）。會穿過已關閉的中間節點；visited 防環的理由
 * 同 treeLeafFirst。
 */
export function isDescendant(spawnedBy: ReadonlyMap<string, string>, ancestor: string, id: string): boolean {
  const visited = new Set<string>();
  for (let at = id; !visited.has(at); ) {
    visited.add(at);
    const parent = spawnedBy.get(at);
    if (parent === undefined) return false;
    if (parent === ancestor) return id !== ancestor;
    at = parent;
  }
  return false;
}

/**
 * PTY 結束後要不要自動關掉 session：helm-ctl 開出來跑一條指令的 worker（例如
 * `claude -p … ; exit`）正常結束就關。失敗或結束碼不明時保留，才看得到錯誤訊息；
 * 使用者自己開的終端也保留。還原的 session（`restored`）一律保留：它的啟動指令是
 * Helm 自己組的接續指令，不是 worker 的指令。
 * shortcut: PowerShell 的 `cmd ; exit` 一律回 0，失敗也會關；要區分時由腳本改用 `exit $LASTEXITCODE`。
 */
export function closesOnExit(
  spawnedBy: string | null,
  launchCommand: string | undefined,
  code: number | null,
  restored?: boolean,
): boolean {
  return !restored && spawnedBy !== null && !!launchCommand && code === 0;
}

/**
 * `close --tree` 的關閉順序：root 的所有子孫由葉往根（後序），root 最後。
 * 走訪會穿過已關閉的中間節點，但只回傳還活著的 session。同層依 `alive` 的順序。
 * 有 visited 保護：spawnedBy 理論上不會成環（子 session 一定比父 session 晚建立），
 * 但這裡出錯的代價是無窮迴圈卡死前端，不值得賭。
 */
export function treeLeafFirst(
  spawnedBy: ReadonlyMap<string, string>,
  alive: readonly string[],
  root: string,
): string[] {
  const order = new Map(alive.map((id, i) => [id, i]));
  const kids = new Map<string, string[]>();
  for (const [child, parent] of spawnedBy) {
    const list = kids.get(parent);
    if (list) list.push(child);
    else kids.set(parent, [child]);
  }
  const rank = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER;
  const out: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    const children = [...(kids.get(id) ?? [])].sort((a, b) => rank(a) - rank(b));
    for (const child of children) visit(child);
    if (order.has(id)) out.push(id);
  };
  visit(root);
  return out;
}

/** 把 `id` 移到最後（close --tree 時呼叫者自己最後關，前面的才關得完）。 */
export function moveToEnd(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? [...ids.filter((x) => x !== id), id] : [...ids];
}
