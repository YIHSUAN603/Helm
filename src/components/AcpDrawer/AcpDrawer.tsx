// ACP 窗格底部可收合的終端機抽屜：在 session 的 cwd 開一條附屬 shell（類似
// opencode 的 <leader>t）。
//
// - 第一次開啟才掛載 Terminal（並 spawn PTY）；收起只是隱藏，PTY 繼續跑、內容保留。
// - shell 自己結束後，下一次收起時卸載，再開就是一條新的 shell。
// - ACP pane 卸載（關閉、封存）時 Terminal 的 cleanup 會 ptyKill；切到別的 session
//   時 pane 照常保持掛載，抽屜也不重建。
// - Terminal 以 plain 模式執行：不接 agent 感知、hook 與 helm-ctl（見 Terminal.tsx）。
import { memo, useRef, useState } from "react";
import { Terminal } from "../Terminal/Terminal";
import { useSessionStore } from "../../store/sessions";
import {
  clampDrawerHeight,
  drawerHeightAfterDrag,
  drawerPtyId,
  DRAWER_DEFAULT_HEIGHT,
  DRAWER_KEY_STEP,
  type AcpDrawerState,
} from "../../acp/drawer";
import { useT } from "../../i18n";
import "./AcpDrawer.css";

interface AcpDrawerProps {
  sessionId: string;
  drawer: AcpDrawerState | undefined;
  /** pane 在畫面上（有 rect）；抽屜實際可見還要 open。 */
  visible: boolean;
  cwd?: string;
  env?: Record<string, string>;
}

export const AcpDrawer = memo(function AcpDrawer({ sessionId, drawer, visible, cwd, env }: AcpDrawerProps) {
  const t = useT();
  const open = drawer?.open === true;
  const storedHeight = drawer?.height ?? DRAWER_DEFAULT_HEIGHT;
  const [mounted, setMounted] = useState(open);
  const [exited, setExited] = useState(false);
  // 拖曳中的高度只放在本地 state，放開時才寫進 store（store 變動會排快照寫檔）。
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);

  // 依前一次 render 推導的 state（React 文件的 "storing information from previous
  // renders" 模式），不需要 effect 多等一幀才掛載。
  if (open && !mounted) setMounted(true);
  if (!open && mounted && exited) {
    setMounted(false);
    setExited(false);
  }
  if (!mounted) return null;

  /** 對話區加上抽屜的總高度：抽屜之上至少要留給對話紀錄與輸入框。 */
  const availableHeight = (): number => {
    const el = root.current;
    const conversation = el?.parentElement?.querySelector<HTMLElement>(".acp-pane");
    return (el?.offsetHeight ?? 0) + (conversation?.offsetHeight ?? 0);
  };

  const commit = (height: number) => {
    useSessionStore.getState().setAcpDrawer(sessionId, { open: true, height });
  };

  // 與 SplitResizers 相同：pointer capture + touch-action: none，否則 WebView2 會把
  // 拖曳當成原生拖放或捲動手勢（見 CLAUDE.md 的側欄拖曳說明）。
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !root.current) return;
    e.preventDefault();
    const target = e.currentTarget;
    const startY = e.clientY;
    const startHeight = root.current.getBoundingClientRect().height;
    const available = availableHeight();
    target.setPointerCapture(e.pointerId);
    document.body.classList.add("pane-resizing", "pane-resizing-column");
    let latest = clampDrawerHeight(startHeight, available);
    const onMove = (ev: PointerEvent) => {
      latest = drawerHeightAfterDrag(startHeight, startY, ev.clientY, available);
      setDragHeight(latest);
    };
    const onUp = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("pane-resizing", "pane-resizing-column");
      commit(latest);
      setDragHeight(null);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  // 鍵盤（同 SplitResizers）：聚焦分隔線後 ↑／↓ 調整，Enter 回到預設高度。
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    const current = root.current?.getBoundingClientRect().height ?? storedHeight;
    let next: number | null = null;
    if (e.key === "ArrowUp") next = current + DRAWER_KEY_STEP;
    else if (e.key === "ArrowDown") next = current - DRAWER_KEY_STEP;
    else if (e.key === "Enter") next = DRAWER_DEFAULT_HEIGHT;
    if (next === null) return;
    e.preventDefault();
    commit(clampDrawerHeight(next, availableHeight()));
  };

  return (
    <div
      ref={root}
      className="acp-drawer"
      data-acp-drawer={sessionId}
      data-open={open}
      role="region"
      aria-label={t("pane.drawerRegion")}
      style={{ height: dragHeight ?? storedHeight }}
    >
      <div
        className={`acp-drawer-resizer ${dragHeight !== null ? "dragging" : ""}`}
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("pane.drawerResize")}
        title={t("pane.drawerResize")}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onDoubleClick={() => commit(clampDrawerHeight(DRAWER_DEFAULT_HEIGHT, availableHeight()))}
      />
      <Terminal
        id={drawerPtyId(sessionId)}
        plain
        focused={false}
        visible={visible && open}
        cwd={cwd}
        env={env}
        streamEnabled={false}
        onExit={() => setExited(true)}
        onSpawnError={() => setExited(true)}
      />
    </div>
  );
});
