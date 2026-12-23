// OS 檔案拖放 → ACP 輸入框的通道。拖放事件在 App（視窗層級），附件狀態在 AcpView。
// ACP pane 的 AcpView 隨 session 一直掛載（含尚未啟動、已結束），所以不需要像
// gitPanelBus 那樣暫存待送指令。純模組狀態，無 DOM。

type Handler = (paths: readonly string[]) => void;

const handlers = new Map<string, Handler>();

export function onAcpDrop(sessionId: string, handler: Handler): () => void {
  handlers.set(sessionId, handler);
  return () => {
    if (handlers.get(sessionId) === handler) handlers.delete(sessionId);
  };
}

export function dispatchAcpDrop(sessionId: string, paths: readonly string[]): void {
  handlers.get(sessionId)?.(paths);
}
