// helm-ctl 的 `<target>` 解析（docs/scripting-design.md §3）。純函式，node 測試。
//
// 刻意不支援用標題指定：Claude Code 每次 spinner 轉動都會改寫標題，用標題比對
// 的結果不穩定，腳本今天對到 A、下一秒可能對到 B。
import type { CtlFailure } from "./protocol.ts";

/** 前綴最短長度：同 git 短 hash，太短的前綴幾乎一定會撞，乾脆不接受。 */
export const MIN_TARGET_PREFIX = 4;

export type Resolved = { ok: true; id: string } | { ok: false; failure: CtlFailure };

/** 「找不到 session」的失敗；handler 在 target 於執行前一刻消失時也用它。 */
export function notFoundFailure(ref: string): CtlFailure {
  return { code: "not_found", message: `No session matches ${ref}` };
}

function notFound(ref: string): Resolved {
  return { ok: false, failure: notFoundFailure(ref) };
}

/**
 * 依序嘗試：`@self` → `@active` → 完整 id → 名稱（完全相符，§12.3 ①）→ 唯一
 * 前綴（至少 4 字元）。名稱排在前綴之前，而 names.ts 拒絕「像 id 前綴」的名稱，
 * 所以兩者不會互相搶。前綴比對不分大小寫（UUID 是小寫，使用者照著畫面抄可能
 * 打成大寫）；名稱分大小寫。
 *
 * `names` 是 名稱 → id，只含存活的 session。
 */
export function resolveTarget(
  sessions: readonly { id: string }[],
  ref: string,
  callerId: string,
  activeId: string | null,
  names: ReadonlyMap<string, string> = new Map(),
): Resolved {
  if (ref === "@self") {
    return sessions.some((s) => s.id === callerId) ? { ok: true, id: callerId } : notFound(ref);
  }
  if (ref === "@active") {
    return activeId !== null && sessions.some((s) => s.id === activeId)
      ? { ok: true, id: activeId }
      : notFound(ref);
  }
  if (sessions.some((s) => s.id === ref)) return { ok: true, id: ref };
  const named = names.get(ref);
  if (named !== undefined && sessions.some((s) => s.id === named)) return { ok: true, id: named };
  return resolvePrefix(sessions.map((s) => s.id), ref);
}

/**
 * 只做前綴比對（完整 id 也算前綴）。另外拿來解析「最近關掉的 session」——
 * `wait --until exit` 續等時，目標已不在 session 清單裡了。
 */
export function resolvePrefix(ids: readonly string[], ref: string): Resolved {
  if (ref.startsWith("@") || ref.length < MIN_TARGET_PREFIX) return notFound(ref);
  const needle = ref.toLowerCase();
  const exact = ids.find((id) => id.toLowerCase() === needle);
  if (exact) return { ok: true, id: exact };
  const matches = ids.filter((id) => id.toLowerCase().startsWith(needle));
  if (matches.length === 1) return { ok: true, id: matches[0] };
  if (matches.length > 1) {
    return {
      ok: false,
      failure: {
        code: "ambiguous",
        message: `${ref} matches ${matches.length} sessions; type a few more characters`,
      },
    };
  }
  return notFound(ref);
}
