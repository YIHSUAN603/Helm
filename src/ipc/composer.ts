// ACP 輸入框的本機輔助指令（src-tauri/src/composer.rs）。這些呼叫都不經過 agent。
import { invoke } from "@tauri-apps/api/core";

export interface ShellRunResult {
  /** 逾時或被 signal 終止時為 null。 */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

/** `!` shell 模式：在 cwd 以非互動 shell 執行一行指令（逾時 60 秒、輸出上限約 64KB）。 */
export function composerRunShell(cwd: string, command: string, shell?: string): Promise<ShellRunResult> {
  return invoke<ShellRunResult>("composer_run_shell", { cwd, command, shell: shell || null });
}

export interface ComposerFileList {
  /** 相對於 cwd、以 `/` 分隔的路徑。 */
  files: string[];
  truncated: boolean;
  git: boolean;
}

/** `@` 提及的候選檔案：git 專案用 ls-files，否則走訪目錄（上限約 5000 個）。 */
export function composerListFiles(cwd: string): Promise<ComposerFileList> {
  return invoke<ComposerFileList>("composer_list_files", { cwd });
}

export interface ComposerLineRange {
  /** 檔案的絕對路徑。 */
  path: string;
  text: string;
  start: number;
  end: number;
  truncated: boolean;
}

/** 讀取 `@path#start-end` 的內容；路徑必須在 cwd 之內。 */
export function composerReadLines(cwd: string, path: string, start: number, end: number): Promise<ComposerLineRange> {
  return invoke<ComposerLineRange>("composer_read_lines", { cwd, path, start, end });
}

export interface ComposerEditResult {
  text: string;
  /** 編輯器立刻結束且內容沒變，多半是少了 wait 參數。 */
  returnedEarly: boolean;
}

/** Ctrl+E：把草稿交給外部編輯器，等編輯器結束後回傳內容。找不到編輯器時 reject "no_editor"。 */
export function composerEditText(text: string, editor: string | undefined, cwd: string | undefined): Promise<ComposerEditResult> {
  return invoke<ComposerEditResult>("composer_edit_text", { text, editor: editor || null, cwd: cwd ?? null });
}
