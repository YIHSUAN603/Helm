// 前端呼叫 Rust ACP commands 的封裝層（契約見 docs/acp-design.md §11.1／§11.2）。
// Rust 端只搬「行」，協定在 src/acp/。
import { Channel, invoke } from "@tauri-apps/api/core";

export interface AcpSpawnOptions {
  /** Helm session id，與 PTY 共用同一個 id 空間。 */
  id: string;
  /**
   * 例如 "claude-agent-acp"。直接 spawn：Unix 以 login shell 探測到的 PATH 尋找，
   * Windows 的 .cmd shim 經 cmd.exe。
   */
  command: string;
  args: string[];
  /** 缺省為 home。 */
  cwd?: string;
  /** Recipe env；保留 key 與不合法 key 由 acp.rs 濾掉。 */
  env?: Record<string, string>;
  /** 缺省 true，語意同 SpawnOptions.ctl。 */
  ctl?: boolean;
}

export type AcpMessage =
  /** stdout 的一行，不含行尾的 \n（\r\n 的 \r 也去掉）。 */
  | { type: "line"; line: string }
  /** 單行超過 16 MiB 被丟棄。 */
  | { type: "overflow"; bytes: number }
  /**
   * 行程結束（被 signal 終止時 code 為 null）。排在最後一行之後、走同一條
   * Channel，所以一定在最後的輸出處理完之後才到；只有仍是該 id 最新的一代才送。
   */
  | { type: "exit"; code: number | null };

/**
 * Spawn an ACP agent with piped stdio; each stdout line, and finally the
 * exit, arrives on `onMessage` through an invoke Channel (ordered). The
 * channel has no unlisten — it dies with the process.
 */
export function acpSpawn(
  options: AcpSpawnOptions,
  onMessage: (msg: AcpMessage) => void,
): Promise<void> {
  const channel = new Channel<AcpMessage>();
  channel.onmessage = onMessage;
  return invoke("acp_spawn", { options, onMessage: channel });
}

/**
 * 把一行排進 agent 的 stdin；含 \n 或 \r 時 Rust 端拒絕，行尾的 \n 由 Rust 補上。
 * 只排隊、不等 agent 讀取；尚未寫入的資料超過 32 MiB 時拒絕。
 */
export function acpWrite(id: string, line: string): Promise<void> {
  return invoke("acp_write", { id, line });
}

/** 終止 agent 的整個行程樹並釋放它的 stderr 緩衝；不存在時視為成功。 */
export function acpKill(id: string): Promise<void> {
  return invoke("acp_kill", { id });
}

/** 最近 ≤64 KiB 的 stderr。行程結束後仍可讀（直到 acpKill 或重新 spawn）；不存在時為空字串。 */
export function acpStderr(id: string): Promise<string> {
  return invoke("acp_stderr", { id });
}
