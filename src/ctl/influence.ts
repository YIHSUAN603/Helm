// 影響範圍 influencedBy（docs/scripting-design.md §4.4，界線 2 的實作）。純函式。
//
// influencedBy(X) = 曾經（直接或間接）左右過 X 的 session 集合：
// - new / split 開出子 session：influencedBy(子) = {呼叫者} ∪ influencedBy(呼叫者)
// - send 送進 target：influencedBy(target) ∪= {呼叫者} ∪ influencedBy(呼叫者)
//
// 只增不減（不提供移除單一影響的 API）：審批要有人類把關，agent 一旦能透過自己
// 開出、或自己送過話的 session 替自己按 Approve，這道關卡就不存在了。session 關閉
// 時只丟掉它「自己的」那一筆 —— 它的 token 已隨 PTY 失效，不可能再當呼叫者；
// 出現在別人集合裡的 id 則保留（UUID 不會重用，留著無害）。
//
// 全部回傳新的 Map（不就地修改），讓呼叫端可以安心把同一份交給授權判斷。

export type InfluenceMap = ReadonlyMap<string, ReadonlySet<string>>;

const EMPTY: ReadonlySet<string> = new Set();

export function influencersOf(map: InfluenceMap, id: string): ReadonlySet<string> {
  return map.get(id) ?? EMPTY;
}

/** {呼叫者} ∪ influencedBy(呼叫者)：呼叫者這一次動作帶出去的影響。 */
function carriedBy(map: InfluenceMap, caller: string): Set<string> {
  return new Set([caller, ...influencersOf(map, caller)]);
}

/** new / split 開出子 session。 */
export function withSpawnInfluence(map: InfluenceMap, caller: string, child: string): InfluenceMap {
  const next = new Map(map);
  const carried = carriedBy(map, caller);
  carried.delete(child);
  next.set(child, carried);
  return next;
}

/** send 送進 target（target 原有的影響保留，聯集進去）。對自己送不改變任何事。 */
export function withSendInfluence(map: InfluenceMap, caller: string, target: string): InfluenceMap {
  if (caller === target) return map;
  const merged = new Set([...influencersOf(map, target), ...carriedBy(map, caller)]);
  merged.delete(target);
  const next = new Map(map);
  next.set(target, merged);
  return next;
}

/**
 * 呼叫者對 target 的審批（以及對有 agent 的 target 送輸入）是否構成「替自己
 * 按 Approve」：target 就是呼叫者，或 target 曾左右過呼叫者。
 * 反方向（呼叫者左右過 target，例如 orchestrator 核准自己開出的 worker）允許。
 */
export function isSelfInfluenced(map: InfluenceMap, caller: string, target: string): boolean {
  return target === caller || influencersOf(map, caller).has(target);
}

/** session 關閉：丟掉它自己的那一筆。 */
export function withoutSession(map: InfluenceMap, id: string): InfluenceMap {
  if (!map.has(id)) return map;
  const next = new Map(map);
  next.delete(id);
  return next;
}
