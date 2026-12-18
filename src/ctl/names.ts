// helm-ctl 的穩定名稱（docs/scripting-design.md §12.3 ①）。純函式，node 測試。
//
// 名稱和標題是兩回事：標題會被 agent 的 OSC 標題一直改寫（§3 不用標題指定的
// 理由），名稱則在建立時給定、之後不變，專門給腳本指定 session 用。
//
// 字元刻意限制在 ASCII 的英數與 `.`／`_`／`-`：名稱會出現在 shell 命令列和錯誤
// 訊息裡，而給人看的錯誤訊息遇到非 ASCII 會被 CLI 換成通用訊息（cp950 亂碼問題，
// 見 protocol.ts 開頭），中文名稱出錯時使用者就看不到是哪個名稱。
import type { CtlFailure } from "./protocol.ts";
import { MIN_TARGET_PREFIX } from "./resolveTarget.ts";

export const NAME_MAX = 64;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** 看起來像 session id 前綴：只有十六進位字元與 `-`（UUID 的字元集）。 */
const ID_LIKE_RE = /^[0-9a-f-]+$/i;

/**
 * 名稱是否合法；合法回 null。
 *
 * 拒絕「像 id 前綴」的名稱：target 的解析順序是完整 id → 名稱 → id 前綴，
 * 名稱 `dead` 會蓋掉 id 開頭是 dead 的 session，腳本拿 id 前綴指定時就會對到
 * 錯的 session。短於前綴下限的（例如 `abc`）不會被當成前綴，所以允許。
 */
export function validateName(name: string): CtlFailure | null {
  if (name.length === 0 || name.length > NAME_MAX || !NAME_RE.test(name)) {
    return {
      code: "bad_name",
      message: `Invalid name: use 1-${NAME_MAX} ASCII letters, digits, '.', '_' or '-', starting with a letter or digit`,
    };
  }
  if (name.length >= MIN_TARGET_PREFIX && ID_LIKE_RE.test(name)) {
    return {
      code: "bad_name",
      message: `Invalid name: ${name} looks like a session id prefix; include a letter other than a-f`,
    };
  }
  return null;
}

export function nameTakenFailure(name: string): CtlFailure {
  return { code: "name_taken", message: `Another session is already named ${name}` };
}

/** id → 名稱 的表反查成 名稱 → id（名稱在存活的 session 中唯一，所以是一對一）。 */
export function nameIndex(names: ReadonlyMap<string, string>): Map<string, string> {
  const index = new Map<string, string>();
  for (const [id, name] of names) index.set(name, id);
  return index;
}
