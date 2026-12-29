import type { Terminal } from "@xterm/xterm";

/** 比 xterm 讀取 textarea 的 setTimeout(0) 晚，確保文字已送出才清空。 */
const CLEAR_DELAY_MS = 10;

/**
 * 組字期間由 Terminal.css 顯示 xterm 的 textarea，讓系統輸入法原生的底線、
 * 選字反白與游標看得見。這裡補上字型與顏色，並在文字送出後清空 textarea，
 * 免得先前輸入的字跟著組字內容一起顯示。
 */
export function attachImeComposition(term: Pick<Terminal, "textarea" | "options">): () => void {
  const textarea = term.textarea;
  if (!textarea) return () => {};
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  const onStart = () => {
    clearTimeout(clearTimer);
    textarea.style.fontFamily = term.options.fontFamily ?? "";
    textarea.style.fontSize = `${term.options.fontSize}px`;
    textarea.style.color = term.options.theme?.foreground ?? "";
  };
  const clearLater = () => {
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => { textarea.value = ""; }, CLEAR_DELAY_MS);
  };
  // 輸入法開著時直接打的數字、標點（keyCode 229）不經組字，也會留在 textarea。
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.keyCode === 229 && !event.isComposing) clearLater();
  };

  textarea.addEventListener("compositionstart", onStart);
  textarea.addEventListener("compositionend", clearLater);
  textarea.addEventListener("keydown", onKeyDown);
  return () => {
    clearTimeout(clearTimer);
    textarea.removeEventListener("compositionstart", onStart);
    textarea.removeEventListener("compositionend", clearLater);
    textarea.removeEventListener("keydown", onKeyDown);
  };
}
