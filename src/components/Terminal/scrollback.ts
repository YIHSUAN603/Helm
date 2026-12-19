// 每個 pane 一份快照。可見畫面從 active 擷取（含 alternate），另保留 normal
// 的純文字歷史，供使用者明確啟動新 shell 時放進回捲區。
import { captureScreen, parseTerminal, serializeTerminal, type SavedTerminal } from "./screenSnapshot";
import type { Terminal as XTerm } from "@xterm/xterm";
import { writeReplayBuffer } from "./replayBuffer";
import {
  deleteAppFile,
  listAppFiles,
  readAppFileOr,
  scrollbackFileName,
  writeAppFile,
  SCROLLBACK_PREFIX,
} from "../../ipc/appStore";
import { useSessionStore } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import { useLanguageStore } from "../../store/language";
import { t } from "../../i18n";
import {
  buildReplayText,
  buildSnapshotLines,
  fingerprintKey,
  mergeSnapshotLines,
  relativeAge,
} from "./replay";

/** buffer.normal 的一列：邏輯行的重接（isWrapped）留給擷取端處理。 */
export interface BufferLine {
  text: string;
  wrapped: boolean;
}

/**
 * 輪詢間隔 = idle debounce 的解析度。指紋只讀三、四個數字（見
 * `fingerprintKey`），所以「每 2 秒看一眼每個 pane 有沒有動」幾乎不花錢；真正
 * 貴的文字擷取只在確定要寫出時才做一次。
 *
 * ⚠️ 絕不在輸入路徑（onData）或每個 PTY chunk 上序列化：那是 agent 全速刷畫面
 * 時每秒數十次的頻率，把 5000 列 translateToString 掛在上面等於自找卡頓。
 */
const POLL_MS = 2000;
/** 指紋連續多久沒變才算 idle（≥ 一個 poll 週期）。 */
const IDLE_MS = 2000;
/**
 * 定時 sweep：一直在輸出、永遠等不到 idle 的 pane 也要有寫出的機會，順便清掉
 * 孤兒檔。
 */
const SWEEP_MS = 15_000;

interface Source {
  term: XTerm;
  revision: number;
  read?: () => BufferLine[];
  hasPendingWrites?: () => boolean;
  frozen?: SavedTerminal;
}
const sources = new Map<string, Source>();

interface PaneWatch {
  /** 上次看到的指紋。 */
  fp: string;
  /** 指紋最後一次變化的時間（idle 判斷用）。 */
  changedAt: number;
  /** 已經寫出過的指紋（相同就不必再寫）。 */
  writtenFp?: string;
}
const watches = new Map<string, PaneWatch>();

/**
 * 已經重播過的 session（一次性守衛）。Terminal 主 effect 的 deps 含
 * cwd/shell/launchCommand，設定變更會讓整個 effect 重跑；沒有這個 Set 的話
 * 每次重跑都會把歷史再貼一次。
 */
const replayed = new Set<string>();

/**
 * 重播內容在 buffer.normal 裡佔掉的列數（= 回傳的 scan floor）。寫快照時跳過
 * 這些列，否則每次重啟都會把上次的記錄連框線一起再存一遍，一層層疊上去。
 *
 * scrollback 滿了之後開頭的列會被淘汰、絕對列號因此往下漂移，這個數字會變成
 * 高估 —— 但仍然安全：重播區塊最多 1000 列出頭，而 buffer 滿是 5000 列、快照
 * 又只留最後 1000 列，被多切掉的那一段本來就落在保留範圍之外。
 */
const replaySkip = new Map<string, number>();

/**
 * 重播進這個 session 的原始行（檔案裡的 `snapshot.lines`，不含框線）。寫快照時
 * 接在新內容前面（見 `mergeSnapshotLines`）：replaySkip 讓新內容不含框線，這裡
 * 則讓舊歷史不因為「shell 印了一行提示字元」就被整份蓋掉。
 */
const replayedLines = new Map<string, string[]>();

/**
 * 重播這個 session 存下來的畫面，回傳 **scan floor**：重播內容之後第一列的
 * 絕對列號。Terminal 的 readBufferText 會跳過 floor 以下的列，否則第一次真實
 * 掃描會從重播的舊畫面撈出過期的審批提示 —— 症狀是「重啟後莫名跳出上次的核准
 * 請求」。沒有可重播的內容時回 0（代表沒有 floor）。
 */
export async function replayScrollback(
  term: XTerm,
  sessionId: string,
  onHistory?: (text: string) => void,
): Promise<number> {
  onHistory?.("");
  // 已經重播過 → 這個 term 是重建出來的空 buffer，沒有歷史也沒有 floor。
  replaySkip.set(sessionId, 0);
  replayedLines.delete(sessionId);
  if (replayed.has(sessionId)) return 0;
  replayed.add(sessionId);
  if (!useSettingsStore.getState().restoreScrollback) return 0;

  try {
    const snapshot = await readSavedTerminal(sessionId);
    if (!snapshot?.lines.length || sources.get(sessionId)?.term !== term) return 0;
    // 保留獨立的純文字入口，讓 alt-screen／清屏後仍能查看這次還原的紀錄。
    onHistory?.(snapshot.lines.join("\n"));

    const replayText = buildReplayText({
      lines: snapshot.lines,
      header: t("terminal.replayHeader"),
      footer: footerWithAge(snapshot.savedAt),
    });
    if (!replayText) return 0;

    // 歷史必須離開活動畫面，否則 Windows 新 PTY 的絕對游標座標會落在
    // 歷史內。等寫完與歸位後才量 floor，也涵蓋回捲上限造成的列淘汰。
    const floor = await writeReplayBuffer(term, replayText);
    if (sources.get(sessionId)?.term !== term) return 0;
    replaySkip.set(sessionId, floor);
    replayedLines.set(sessionId, snapshot.lines);
    return floor;
  } catch {
    // 沒有 Tauri runtime、term 已被 dispose、檔案壞掉 —— 一律當成「沒有快照」。
    // 這條路必須不丟例外：Terminal.tsx 的呼叫端會把 rejection 當成 spawn 失敗。
    return 0;
  }
}

/** footer + 「多久以前」（用 Intl 依當前語言格式化，不需要新的 i18n key）。 */
function footerWithAge(savedAt: number): string {
  const footer = t("terminal.replayFooter");
  const age = relativeAge(savedAt, Date.now());
  if (!age) return footer;
  try {
    const lang = useLanguageStore.getState().name;
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
    return `${footer} (${rtf.format(-age.value, age.unit)})`;
  } catch {
    return footer;
  }
}

export async function readSavedTerminal(sessionId: string): Promise<SavedTerminal | null> {
  return parseTerminal(await readAppFileOr(scrollbackFileName(sessionId), ""));
}

/** Track parsed output even if the TUI always parks the cursor in the same
 * cell. Parsing increments a counter only, never walks the grid. */
export function registerScrollbackSource(
  sessionId: string,
  term: XTerm,
  read: () => BufferLine[],
  hasPendingWrites: () => boolean,
): void {
  const source = { term, read, hasPendingWrites, revision: 0 };
  sources.set(sessionId, source);
  term.onWriteParsed(() => { source.revision++; });
}

/** A frozen pane can scroll but must never overwrite its saved screen with
 * an empty/loading xterm, a reflowed copy or a new timestamp. */
export function registerFrozenSource(sessionId: string, term: XTerm, frozen: SavedTerminal): void {
  if (frozen.screen) sources.set(sessionId, { term, frozen, revision: 0 });
}

export function unregisterScrollbackSource(sessionId: string): void {
  sources.delete(sessionId);
  watches.delete(sessionId);
}

let pollTimer: ReturnType<typeof setInterval> | undefined;
let lastSweepAt = 0;

/** 開始定期擷取並寫出（idle debounce + 定時 sweep，順便清掉孤兒檔）。 */
export function startScrollbackPersistence(): void {
  if (pollTimer !== undefined) return;
  lastSweepAt = Date.now();
  pollTimer = setInterval(tick, POLL_MS);
}

function tick(): void {
  const now = Date.now();
  const sweep = now - lastSweepAt >= SWEEP_MS;
  if (sweep) {
    lastSweepAt = now;
    void sweepOrphans();
  }
  // 關掉還原就完全不擷取（連指紋都不推進），這樣重新開啟時只要一個 poll 週期
  // 就會把當下的畫面寫出去，而不是等到 pane 剛好又有變化。
  if (!useSettingsStore.getState().restoreScrollback) return;
  for (const sessionId of sources.keys()) {
    const fp = fingerprint(sessionId);
    if (fp === null) continue;
    const watch = watches.get(sessionId);
    if (!watch) {
      watches.set(sessionId, { fp, changedAt: now });
      continue;
    }
    if (watch.fp !== fp) {
      watch.fp = fp;
      watch.changedAt = now;
      // 還在動：等它安靜下來再寫（sweep 那一輪例外，見 SWEEP_MS）。
      if (!sweep) continue;
    }
    if (watch.writtenFp === fp) continue;
    if (!sweep && now - watch.changedAt < IDLE_MS) continue;
    // 樂觀記帳：寫出是 fire-and-forget（失敗靜默），先記下來才不會在同一個
    // 指紋上重複排程。
    watch.writtenFp = fp;
    // 每個 pane 一顆 setTimeout：多 pane 時不要串成一條長任務卡住 UI。
    setTimeout(() => {
      void persistPane(sessionId);
    }, 0);
  }
}

function fingerprint(sessionId: string): string | null {
  const source = sources.get(sessionId);
  if (!source) return null;
  const { term, revision } = source;
  const buf = term.buffer.active;
  return [revision, term.cols, term.rows, buf.type, buf.viewportY,
    fingerprintKey(buf.length, buf.baseY, buf.cursorY, buf.cursorX)].join(":");
}

// Rust uses one temp file per pane. Serialize writes so a periodic save
// cannot race a close-time flush, or resurrect a file after explicit close.
const writes = new Map<string, Promise<void>>();

function queueWrite(sessionId: string, contents: string, onSaved?: () => void): Promise<void> {
  const write = (writes.get(sessionId) ?? Promise.resolve()).then(async () => {
    const ok = await writeAppFile(scrollbackFileName(sessionId), contents);
    if (ok) onSaved?.();
    else watches.delete(sessionId);
    if (writes.get(sessionId) === write) writes.delete(sessionId);
  });
  writes.set(sessionId, write);
  return write;
}

async function persistPane(sessionId: string): Promise<void> {
  if (!useSettingsStore.getState().restoreScrollback) return;
  const source = sources.get(sessionId);
  if (!source) return;
  const { term, frozen, read } = source;
  let text: string | null;
  try {
    if (frozen?.screen) {
      const screen = frozen.screen;
      const viewportY = term.buffer.active.viewportY;
      if (viewportY === screen.viewportY && !writes.has(sessionId)) return;
      text = serializeTerminal({ ...screen, viewportY }, frozen.lines, frozen.savedAt);
      if (text) await queueWrite(sessionId, text, () => { screen.viewportY = viewportY; });
      return;
    } else if (read && source.revision > 0) {
      const fresh = buildSnapshotLines(read(), replaySkip.get(sessionId) ?? 0);
      const previous = replayedLines.get(sessionId) ?? [];
      // A full-screen agent can have an empty normal buffer.
      const lines = fresh.length ? mergeSnapshotLines(previous, fresh) : previous;
      text = serializeTerminal(captureScreen(term), lines, Date.now());
    } else return;
  } catch {
    return;
  }
  if (text) await queueWrite(sessionId, text);
}

/**
 * 清掉不在現有 sessions 清單裡的 scrollback 檔。session 關閉後的清理就靠這條
 * ——「關閉時刪檔」會漏掉 crash 與強制結束，用清單當唯一真相則不可能漏。
 * write_app_file 的原子替換會留下同名 .tmp，所以那也一起認。
 */
async function sweepOrphans(): Promise<void> {
  const live = new Set<string>();
  const liveIds = new Set<string>();
  for (const session of useSessionStore.getState().sessions) {
    liveIds.add(session.id);
    const name = scrollbackFileName(session.id);
    live.add(name);
    live.add(name.replace(/\.txt$/, ".tmp"));
  }
  // 同一份清單也用來修剪記憶體記帳（關掉的 pane 不會再回來）。replayed 只能在
  // 這裡清 —— 它是「同一 session 只重播一次」的守衛，effect 重跑時必須還在。
  for (const id of replayed) if (!liveIds.has(id)) replayed.delete(id);
  for (const id of replaySkip.keys()) if (!liveIds.has(id)) replaySkip.delete(id);
  for (const id of replayedLines.keys()) if (!liveIds.has(id)) replayedLines.delete(id);
  const files = await listAppFiles(SCROLLBACK_PREFIX);
  await Promise.all(files.filter((name) => !live.has(name)).map((name) => deleteAppFile(name)));
}

/** 立刻寫出所有 pane（關窗前）。 */
export async function flushScrollback(): Promise<void> {
  if (!useSettingsStore.getState().restoreScrollback) return;
  await Promise.all([...sources].map(async ([sessionId, source]) => {
    if (source.hasPendingWrites?.()) {
      // An empty write queues behind bytes already received from the PTY.
      // Bound the wait if the pane disappears or the parser is still busy.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        source.term.write("", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (sources.get(sessionId) !== source) return;
    }
    await persistPane(sessionId);
  }));
}

/** 丟掉這個 session 的快照（明確關閉 pane 時的即時清理）。 */
export async function clearScrollback(sessionId: string): Promise<void> {
  watches.delete(sessionId);
  replaySkip.delete(sessionId);
  replayedLines.delete(sessionId);
  sources.delete(sessionId);
  await writes.get(sessionId);
  await deleteAppFile(scrollbackFileName(sessionId));
}
