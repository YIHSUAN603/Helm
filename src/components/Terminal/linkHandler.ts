// OSC 8 超連結（`ESC]8;;<uri>ESC\`）的開啟方式（純函式，node 可測）。
//
// 沒有設定 linkHandler 時，xterm 預設會先跳 `confirm()`，再以 `window.open()`
// 在 webview 裡開啟任何 scheme 的網址——等於繞過 openExternalUrl 的 http/https
// 白名單，而且 modal 對話框會讓整個頁面停住。終端機輸出是不可信內容，所以
// OSC 8 和純文字網址（WebLinksAddon）一樣交給同一個 opener。
import type { ILinkHandler } from "@xterm/xterm";

export function createLinkHandler(open: (uri: string) => void): ILinkHandler {
  return {
    activate: (_event, uri) => open(uri),
    // xterm 自己的第一道過濾：非 http(s) 的 OSC 8 連結根本不會變成可點擊的連結。
    // openExternalUrl 仍會再檢查一次 scheme。
    allowNonHttpProtocols: false,
  };
}
