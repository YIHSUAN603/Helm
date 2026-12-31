// 前端呼叫 Rust PTY commands / 訂閱 PTY events 的封裝層。
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { initialSessionTracker } from "../store/initialSession";
import { promptScreenWritten } from "../store/promptNotifications";
import { useTerminalDiagnosticsStore } from "../store/terminalDiagnostics";
import { runPtyOperation, type PtyOperation } from "./ptyErrors";

export type PtyProgram = "lazygit";

export interface SpawnOptions {
  id: string;
  cols: number;
  rows: number;
  shell?: string;
  program?: PtyProgram;
  cwd?: string;
  /** Workspace recipe 帶來的額外環境變數；Helm 自己的變數由 pty.rs 擋下不被覆寫。 */
  env?: Record<string, string>;
  /**
   * 是否給這個 PTY 發 helm-ctl 的 token（並把 helm-ctl 加進 PATH）。缺省視為
   * true（§11.1）；設定「啟用 helm-ctl」關閉時傳 false。
   */
  ctl?: boolean;
  /**
   * 這條 PTY 是否屬於一個 session（注入 HELM_SESSION_ID 與每條 PTY 的 hook token）。
   * 缺省視為 true；不在 session 列表裡的附屬終端機（ACP 抽屜）傳 false，pty.rs
   * 就不注入、不登記 token，並移除繼承來的 Helm 變數。
   */
  hooks?: boolean;
}

/**
 * Spawn a PTY; its output arrives on `onOutput` as raw bytes through an
 * invoke Channel (ordered, no base64/JSON round-trip). The channel has no
 * unlisten — it dies with the PTY (pty_kill ends the Rust reader thread).
 */
export function ptySpawn(
  options: SpawnOptions,
  onOutput: (bytes: Uint8Array) => void,
): Promise<void> {
  const channel = new Channel<ArrayBuffer | number[]>();
  channel.onmessage = (data) =>
    onOutput(data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data));
  return invoke("pty_spawn", { options, onOutput: channel });
}

// Dead sessions and browser-only development are quiet. Other failures remain
// non-throwing for cleanup/input handlers, but are visible in Settings → About.
// Spawn retains its rejection contract for cwd fallback and launch handling.
function ptyFireAndForget(
  cmd: PtyOperation,
  args: Record<string, unknown> & { id: string },
): Promise<boolean> {
  return runPtyOperation(
    cmd,
    args.id,
    () => invoke<void>(cmd, args),
    (failure) => {
      if (isTauri()) useTerminalDiagnosticsStore.getState().record(failure);
    },
  );
}

/** xterm protocol replies use false; its actual input is tracked at the UI source. Resolves to whether the input was queued; the PTY writes it in the background. */
export function ptyWrite(id: string, data: string, isUserInput = true): Promise<boolean> {
  if (data) promptScreenWritten(id, data);
  if (isUserInput && data.length > 0) {
    initialSessionTracker.markUsed(id);
  }
  return ptyFireAndForget("pty_write", { id, data });
}

export async function ptyResize(id: string, cols: number, rows: number): Promise<void> {
  await ptyFireAndForget("pty_resize", { id, cols, rows });
}

export async function ptyKill(id: string): Promise<void> {
  await ptyFireAndForget("pty_kill", { id });
}

/** 訂閱某個 PTY 的結束事件。 */
export function onPtyExit(id: string, callback: (code: number | null) => void): Promise<UnlistenFn> {
  return listen<number | null>(`pty://exit/${id}`, ({ payload }) => callback(payload));
}
