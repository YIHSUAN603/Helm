// 終端機複製模式（Ctrl+A [）：以鍵盤移動、選取、複製與開連結。
//
// 焦點放在這條不可編輯的提示列，而不是 xterm 的輸入框：輸入法不會介入，按鍵在結構上
// 也不可能寫進 PTY。游標就是 xterm 的一格選取，所以不必另外畫東西。PTY 輸出照常進來，
// 不凍結畫面——凍結會讓 agent 狀態掃描停下來，漏掉審批。
import { useCallback, useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import { useT } from "../../i18n";
import { openExternalUrl } from "../../ipc/opener";
import { useUiStore } from "../../store/ui";
import {
  clampPos, linkAt, moveCursor, resolveCopyKey, selectionRange,
  type CopyBuffer, type Pos,
} from "./copyMode";
import "./TerminalCopyMode.css";

function bufferOf(term: XTerm): CopyBuffer {
  const buf = term.buffer.active;
  return {
    cols: term.cols,
    rows: term.rows,
    length: buf.length,
    cells: (y) => {
      const line = buf.getLine(y);
      return Array.from({ length: term.cols }, (_, x) => {
        const cell = line?.getCell(x);
        return cell?.getWidth() === 0 ? "" : cell?.getChars() || " ";
      });
    },
    wrapped: (y) => buf.getLine(y)?.isWrapped === true,
  };
}

interface Props {
  id: string;
  termRef: RefObject<XTerm | null>;
  /** 離開複製模式；refocus 為 false 時焦點已在別處，不要搶回來。 */
  onClose: (refocus: boolean) => void;
}

export function TerminalCopyMode({ id, termRef, onClose }: Props) {
  const t = useT();
  const barRef = useRef<HTMLDivElement>(null);
  const cursor = useRef<Pos>({ x: 0, y: 0 });
  const anchor = useRef<Pos | null>(null);
  const lines = useRef(false);
  /** 上一次畫出的選取起點；捲動歷史被裁掉時用來推算位移。 */
  const drawn = useRef<Pos | null>(null);
  const searching = useUiStore((s) => s.searchSessionId === id);

  const draw = useCallback((term: XTerm) => {
    const range = selectionRange(bufferOf(term), cursor.current, anchor.current, lines.current);
    term.select(range.x, range.y, range.length);
    drawn.current = { x: range.x, y: range.y };
    const top = term.buffer.active.viewportY;
    const { y } = cursor.current;
    if (y < top) term.scrollToLine(y);
    else if (y >= top + term.rows) term.scrollToLine(y - term.rows + 1);
  }, []);

  // 進入時，以及搜尋列關閉後：游標接到目前的選取（搜尋命中處），沒有選取時用終端機游標。
  useEffect(() => {
    const term = termRef.current;
    if (searching || !term) return;
    const found = term.getSelectionPosition()?.start;
    const buf = term.buffer.active;
    cursor.current = clampPos(bufferOf(term), found ?? { x: buf.cursorX, y: buf.baseY + buf.cursorY });
    anchor.current = null;
    lines.current = false;
    draw(term);
    barRef.current?.focus();
  }, [searching, termRef, draw]);

  useEffect(() => {
    const term = termRef.current;
    return () => term?.clearSelection();
  }, [termRef]);

  const onKeyDown = (e: KeyboardEvent) => {
    const term = termRef.current;
    const action = resolveCopyKey(e);
    if (!term || !action) return;
    e.preventDefault();
    e.stopPropagation();
    const buf = bufferOf(term);
    // 新輸出把最舊的列擠掉時，xterm 會移動選取；游標與錨點跟著位移。
    const now = term.getSelectionPosition()?.start;
    if (now && drawn.current && now.y !== drawn.current.y) {
      const shift = now.y - drawn.current.y;
      cursor.current = { ...cursor.current, y: cursor.current.y + shift };
      if (anchor.current) anchor.current = { ...anchor.current, y: anchor.current.y + shift };
    }
    cursor.current = clampPos(buf, cursor.current);
    if (anchor.current) anchor.current = clampPos(buf, anchor.current);

    switch (action) {
      case "exit":
        // 有選取時先取消選取，再按一次才離開（同 vim）。
        if (e.key === "Escape" && anchor.current) {
          anchor.current = null;
          lines.current = false;
          break;
        }
        onClose(true);
        return;
      case "select":
      case "select-line": {
        const wantLines = action === "select-line";
        const off = anchor.current !== null && lines.current === wantLines;
        anchor.current = off ? null : (anchor.current ?? cursor.current);
        lines.current = !off && wantLines;
        break;
      }
      case "copy":
        // 沒有選取時複製游標所在的整行。
        if (!anchor.current) lines.current = true;
        draw(term);
        void navigator.clipboard.writeText(term.getSelection());
        onClose(true);
        return;
      case "open-link": {
        const url = linkAt(buf, cursor.current);
        if (url) void openExternalUrl(url);
        break;
      }
      case "search":
        useUiStore.getState().setSearchSessionId(id);
        return;
      default:
        cursor.current = moveCursor(buf, cursor.current, action);
    }
    draw(term);
  };

  return (
    <div
      ref={barRef}
      className="term-copy-mode"
      role="application"
      tabIndex={0}
      aria-label={t("terminal.copyMode.label")}
      onKeyDown={onKeyDown}
      onBlur={() => {
        // 切換視窗也會 blur，但 activeElement 不變；開搜尋列則是同一段操作的一部分。
        queueMicrotask(() => {
          if (!barRef.current || document.activeElement === barRef.current) return;
          if (useUiStore.getState().searchSessionId !== id) onClose(false);
        });
      }}
    >
      <strong>{t("terminal.copyMode.label")}</strong>
      <span>{t("terminal.copyMode.hint")}</span>
    </div>
  );
}
