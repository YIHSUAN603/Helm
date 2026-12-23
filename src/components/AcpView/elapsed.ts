import { useEffect, useState } from "react";
import type { useT } from "../../i18n";

export function formatElapsed(t: ReturnType<typeof useT>, from: number, to: number): string {
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  return seconds < 60
    ? t("acp.elapsedSeconds", { seconds })
    : t("acp.elapsedMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

/** 元素看得見時每秒更新的目前時間；重新出現時立即更新。沒有焦點的分割 pane 也要走動。 */
export function useVisibleNow(): [now: number, ref: (element: Element | null) => void] {
  const [now, setNow] = useState(() => Date.now());
  const [element, setElement] = useState<Element | null>(null);
  useEffect(() => {
    if (!element) return;
    let timer: number | undefined;
    const observer = new IntersectionObserver((changes) => {
      window.clearInterval(timer);
      if (!changes[changes.length - 1].isIntersecting) return;
      setNow(Date.now());
      timer = window.setInterval(() => setNow(Date.now()), 1000);
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      window.clearInterval(timer);
    };
  }, [element]);
  return [now, setElement];
}
