// 「這個狀態多久了」：側欄列與摘要卡共用。只有文字改變的那一個元件會重繪。
import { useCallback, useSyncExternalStore } from "react";
import { useT } from "../../i18n";
import { useSessionStore } from "../../store/sessions";
import { projectSidebarSessions } from "../../store/sidebarProjection";
import { createTicker, elapsedLabel } from "../../store/stateElapsed";
import "./SessionElapsed.css";

const ticker = createTicker(15_000);

// 忙碌起點靠投影比對前一次狀態，所以每次變動都要看到——側欄與工具列沒掛載時也是。
useSessionStore.subscribe((s) => projectSidebarSessions(s.sessions));

export function useElapsedLabel(since: number | undefined): string | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (since === undefined ? () => {} : ticker.subscribe(listener)),
    [since],
  );
  return useSyncExternalStore(subscribe, () =>
    since === undefined ? undefined : elapsedLabel(since, ticker.now()));
}

/** 狀態燈是列上唯一唸出狀態的地方，有經過時間時一併唸出。 */
export function StatusDot({ className, state, since }: {
  className: string;
  state: string;
  since: number | undefined;
}) {
  const t = useT();
  const time = useElapsedLabel(since);
  return (
    <span
      className={`status-dot ${className}`}
      role="img"
      aria-label={time ? t("sidebar.stateElapsed", { state, time }) : state}
    />
  );
}

/** 畫面上的時間；報讀器由 StatusDot 取得。 */
export function SessionElapsed({ since }: { since: number }) {
  const time = useElapsedLabel(since);
  return time ? <span className="session-elapsed" aria-hidden="true">{time}</span> : null;
}
