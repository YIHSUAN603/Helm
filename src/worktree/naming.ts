// 新 worktree 的名稱推導（純函式，node-tested）。真正的合法性與衝突判斷在
// Rust 的 git_worktree_check；這裡只負責給出大概率可用的預設值。

/** slug 上限（以字元計），避免路徑超過檔案系統限制。 */
export const WORKTREE_SLUG_MAX = 48;

// Windows 保留裝置名稱：分支 `feature/con` 的 ref 檔案建不出來（含 `con.txt` 形式）。
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/;

const trimEdges = (value: string) => value.replace(/^[-.]+|[-.]+$/g, "");

/** 使用者輸入的名稱 → 可用於分支與資料夾的 slug；沒有可用字元時回空字串。 */
export function worktreeSlug(name: string): string {
  const cleaned = name
    .normalize("NFKC")
    .toLowerCase()
    // 保留各語言的字母（含中文）、數字與 . _ -，其餘（空白、路徑分隔、符號）換成 -。
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-");
  let slug = trimEdges([...trimEdges(cleaned)].slice(0, WORKTREE_SLUG_MAX).join(""));
  while (slug.endsWith(".lock")) slug = trimEdges(slug.slice(0, -5));
  return RESERVED.test(slug) ? `wt-${slug}` : slug;
}

export function defaultWorktreeBranch(slug: string): string {
  return slug ? `feature/${slug}` : "";
}

/** 主工作樹旁的 `../<repo>-<slug>`；bare repo 的 `.git` 後綴不帶進名稱。 */
export function defaultWorktreePath(mainRoot: string, slug: string): string {
  if (!slug) return "";
  const root = mainRoot.replace(/[/\\]+$/, "");
  const cut = Math.max(root.lastIndexOf("/"), root.lastIndexOf("\\"));
  const repo = root.slice(cut + 1).replace(/\.git$/i, "") || "repo";
  return `${root.slice(0, cut + 1)}${repo}-${slug}`;
}
