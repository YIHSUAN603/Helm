// 審批內容太長時的預設截斷（純函式，node 測試）。展開後在原地顯示全文。
export const PERMISSION_PREVIEW_LINES = 8;
export const PERMISSION_PREVIEW_CHARS = 600;

export function truncatePermissionDetails(
  text: string,
  maxLines = PERMISSION_PREVIEW_LINES,
  maxChars = PERMISSION_PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  const lines = text.split("\n");
  let result = lines.slice(0, maxLines).join("\n");
  let truncated = lines.length > maxLines;
  if (result.length > maxChars) {
    result = Array.from(result).slice(0, maxChars).join("");
    truncated = true;
  }
  return truncated ? { text: result + "…", truncated } : { text, truncated };
}
