// `keys <target> <鍵...>`（docs/scripting-design.md §12.4 ⑤）：鍵名 → 寫進 PTY 的位元組。
// 純函式，node 測試。

const NAMED = new Map([["enter", "\r"], ["esc", "\x1b"], ["tab", "\t"]]);
const ARROWS = new Map([["up", "A"], ["down", "B"], ["right", "C"], ["left", "D"]]);

/**
 * 認不得的鍵回 null。鍵名與 ctrl+字母不分大小寫，單一字元照原樣送。
 * esc 只能放最後：後面緊接其他鍵會被終端機當成 Alt 組合鍵（ConPTY 實測如此）。
 */
export function encodeKeys(keys: readonly string[], applicationCursor: boolean): string | null {
  let out = "";
  for (const [i, key] of keys.entries()) {
    const name = key.toLowerCase();
    const ctrl = /^ctrl\+([a-z])$/.exec(name);
    if (name === "esc" && i < keys.length - 1) return null;
    if (NAMED.has(name)) out += NAMED.get(name);
    else if (ARROWS.has(name)) out += `\x1b${applicationCursor ? "O" : "["}${ARROWS.get(name)}`;
    else if (ctrl) out += String.fromCharCode(ctrl[1].charCodeAt(0) & 31);
    else if (Array.from(key).length === 1 && !/\p{C}/u.test(key)) out += key;
    else return null;
  }
  return out;
}
