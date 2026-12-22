// xterm 建構選項（從 Terminal.tsx 抽出，讓 renderer/scrollback 相關調整不必碰
// 那個檔案）。
import type { ITerminalOptions, ITheme } from "@xterm/xterm";
import { withSymbolsFallback } from "../../store/fontFamily";
import { openExternalUrl } from "../../ipc/opener";
import { createLinkHandler } from "./linkHandler";
import type { CursorStyle } from "../../store/settings";

/**
 * scrollback 快照要存幾列的預設上限。與 xterm 的 `scrollback` 設定分開：終端
 * 保留多少列是使用者偏好（settings.scrollback），而快照存多少列是磁碟成本的
 * 取捨，兩者不必相等（存比終端裝得下更多的內容沒有意義，但存少一點是合理的）。
 */
export const SCROLLBACK_SNAPSHOT_LINES = 1000;

interface TermOptionsInput {
  fontFamily: string;
  fontSize: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** 使用者可設定的保留列數（見 settings.scrollback）。 */
  scrollback: number;
}

/**
 * ⚠️ allowProposedApi 與 allowTransparency 都是必要的，不可為了精簡拿掉：
 * 前者是 buffer/parser 等 addon 級 API 的開關，後者讓自訂背景圖能透出。
 *
 * allowTransparency 是已知的繪製成本（xterm.js 自己的文件就標了會影響效能：
 * 每格都得先清空再疊字，不能靠不透明底色直接覆蓋）。這是背景圖功能的必要代價，
 * 調 renderer 效能時不要誤以為它是可以順手拿掉的旋鈕。
 */
export function buildTermOptions(input: TermOptionsInput, theme: ITheme, isWindows = false): ITerminalOptions {
  return {
    fontFamily: withSymbolsFallback(input.fontFamily),
    fontSize: input.fontSize,
    cursorStyle: input.cursorStyle,
    cursorBlink: input.cursorBlink,
    scrollback: input.scrollback,
    // ConPTY 自行重畫 resize 後的畫面；放大時不可把歷史拉回活動列。
    ...(isWindows ? { windowsPty: { backend: "conpty" as const } } : {}),
    allowProposedApi: true,
    allowTransparency: true,
    // OSC 8 超連結：不設的話 xterm 會用 confirm() + window.open() 在 webview 內
    // 開啟任意 scheme（見 linkHandler.ts）。
    linkHandler: createLinkHandler((uri) => void openExternalUrl(uri)),
    theme,
  };
}
