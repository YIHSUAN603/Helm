// 父子關係 spawnedBy（docs/scripting-design.md §12.3 ③）。純函式，node 測試。
//
// spawnedBy(子) = 用 new／split 直接建立它的 session。和 influencedBy 的差別：
// influencedBy 連 send 過的對象都算，是審批界線用的；spawnedBy 只記建立關係，
// 是「管理自己開出來的 worker」用的（list --children、wait --children、
// close --tree）。
//
// 執行期資料、不持久化（§12.6）：重啟後還原的 session 一律沒有父 session。

/**
 * 呼叫者的直接子 session，依 `ids` 的順序（傳 store 的 sessions 順序，就是
 * 側欄的全域順序）。只回傳 `ids` 裡還活著的。
 */
export function childrenOf(
  spawnedBy: ReadonlyMap<string, string>,
  ids: readonly string[],
  parent: string,
): string[] {
  return ids.filter((id) => id !== parent && spawnedBy.get(id) === parent);
}
