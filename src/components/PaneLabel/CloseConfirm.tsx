// Ctrl+A x 的行內確認。按鍵由 App.tsx 的全域監聽處理（要搶在終端機之前），
// 這裡只負責顯示、滑鼠按鈕，以及點別處或切走視窗時取消。
import { useEffect, useRef } from "react";
import { focusActiveTerminal } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";

export function CloseConfirm({ sessionId }: { sessionId: string }) {
  const t = useT();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const cancel = () => useUiStore.getState().setCloseConfirmId(null);
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node && ref.current?.contains(e.target))) cancel();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", cancel);
    };
  }, []);
  return (
    <span className="pane-close-confirm" role="alert" ref={ref} onMouseDown={(e) => e.stopPropagation()}>
      {t("pane.confirmClose")}
      <button type="button" title={t("sidebar.confirmYes")} aria-label={t("sidebar.confirmYes")}
        onClick={() => useSessionStore.getState().closeSession(sessionId)}>✓</button>
      <button type="button" title={t("sidebar.confirmNo")} aria-label={t("sidebar.confirmNo")}
        onClick={() => {
          useUiStore.getState().setCloseConfirmId(null);
          focusActiveTerminal();
        }}>✕</button>
    </span>
  );
}
