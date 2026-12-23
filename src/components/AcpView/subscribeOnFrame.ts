import { subscribeAcp } from "../../acp/runtime";

/** 訂閱 ACP pane 的狀態，同一個畫面格內的多次更新只通知一次。 */
export function subscribeOnFrame(id: string, cb: () => void) {
  let frame: number | undefined;
  const unsubscribe = subscribeAcp(id, () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      cb();
    });
  });
  return () => {
    unsubscribe();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
