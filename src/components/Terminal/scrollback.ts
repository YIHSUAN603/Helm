// Scrollback 快照：把每個 pane 的畫面內容存成純文字，重啟後重播進新 shell 的
// 回捲區。
//
// 兩個關鍵設計，實作時不能改：
// 1. **抓 buffer.normal，不抓 buffer.active。** agent 執行中 active 是 alt
//    buffer —— 一張半畫好的全螢幕框、沒有捲動歷史、只有 CLI 自己能重建（還原時
//    agent 以自己的接續指令重畫）。normal 裡是 TUI 接手前 shell 印的東西。
// 2. **存純渲染文字，不用 addon-serialize。** Helm 對 OSC 9（桌面通知）、
//    OSC 52（剪貼簿）、OSC 0/2（標題）都有 live handler，重播序列化後的控制
//    序列會誤觸這些副作用。純文字一個都觸發不了。
//
// 本檔只放副作用（檔案讀寫、定時器、term.write）；格式、重接、裁切等純邏輯全
// 在 replay.ts，由 tests/scrollback-snapshot.test.ts 直接測。
import type { IMarker, Terminal as XTerm } from "@xterm/xterm";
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
  parseSnapshot,
  relativeAge,
  serializeSnapshot,
  type ScrollbackSnapshot,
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
 * 重播內容之後第一列的 marker。寫快照時跳過它以上的列，否則每次重啟都會把
 * 上次的記錄連框線一起再存一遍，一層層疊上去。
 */
const replaySkip = new Map<string, IMarker>();

/**
 * 重播界線目前的絕對列號。用 xterm marker 而不是記下當時的數字：隱藏的 pane
 * 以預設寬度重播、之後顯示時變寬，xterm 會把折行的舊紀錄重新合併，列數因此
 * 變少；固定數字會高估，把新 shell 的第一列當成舊紀錄跳過。marker 會跟著
 * reflow 移動；它被回捲上限淘汰（line = -1）時，上方的重播內容也已一起淘汰，
 * 回 0 正好。
 */
function markerRow(marker: IMarker | undefined): number {
  return marker && !marker.isDisposed ? Math.max(0, marker.line) : 0;
}

function replaySkipRows(sessionId: string): number {
  return markerRow(replaySkip.get(sessionId));
}

/** 沒有重播內容時的 scan floor。 */
const NO_FLOOR = (): number => 0;

function dropReplaySkip(sessionId: string): void {
  replaySkip.get(sessionId)?.dispose();
  replaySkip.delete(sessionId);
}

/**
 * 重播進這個 session 的原始行（檔案裡的 `snapshot.lines`，不含框線）。寫快照時
 * 接在新內容前面（見 `mergeSnapshotLines`）：replaySkip 讓新內容不含框線，這裡
 * 則讓舊歷史不因為「shell 印了一行提示字元」就被整份蓋掉。
 */
const replayedLines = new Map<string, string[]>();

/**
 * 重播這個 session 存下來的畫面，回傳 **scan floor** 的讀取函式：每次呼叫都給
 * 重播內容之後第一列「此刻」的絕對列號（同 replaySkip 的 marker，reflow 後
 * 仍然準確）。Terminal 的 readBufferText 會跳過 floor 以下的列，否則第一次真實
 * 掃描會從重播的舊畫面撈出過期的審批提示 —— 症狀是「重啟後莫名跳出上次的核准
 * 請求」。沒有可重播的內容時一律回 0（代表沒有 floor）。
 */
export async function replayScrollback(
  term: XTerm,
  sessionId: string,
  onHistory?: (text: string) => void,
): Promise<() => number> {
  onHistory?.("");
  // 已經重播過 → 這個 term 是重建出來的空 buffer，沒有歷史也沒有 floor。
  dropReplaySkip(sessionId);
  replayedLines.delete(sessionId);
  if (replayed.has(sessionId)) return NO_FLOOR;
  replayed.add(sessionId);
  if (!useSettingsStore.getState().restoreScrollback) return NO_FLOOR;

  try {
    const snapshot = await readSnapshot(sessionId);
    if (!snapshot?.lines.length || sources.get(sessionId)?.term !== term) return NO_FLOOR;
    // 保留獨立的純文字入口，讓 alt-screen／清屏後仍能查看這次還原的紀錄。
    onHistory?.(snapshot.lines.join("\n"));

    const replayText = buildReplayText({
      lines: snapshot.lines,
      header: t("terminal.replayHeader"),
      footer: footerWithAge(snapshot.savedAt),
    });
    if (!replayText) return NO_FLOOR;

    // 歷史必須離開活動畫面，否則 Windows 新 PTY 的絕對游標座標會落在
    // 歷史內。等寫完與歸位後才放 marker，也涵蓋回捲上限造成的列淘汰。
    await writeReplayBuffer(term, replayText);
    if (sources.get(sessionId)?.term !== term) return NO_FLOOR;
    // writeReplayBuffer 結束時游標停在界線那一列（視窗左上角）。
    const marker = term.registerMarker(0);
    if (!marker) return NO_FLOOR;
    replaySkip.set(sessionId, marker);
    replayedLines.set(sessionId, snapshot.lines);
    return () => markerRow(marker);
  } catch {
    // 沒有 Tauri runtime、term 已被 dispose、檔案壞掉 —— 一律當成「沒有快照」。
    // 這條路必須不丟例外：Terminal.tsx 的呼叫端會把 rejection 當成 spawn 失敗。
    return NO_FLOOR;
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

async function readSnapshot(sessionId: string): Promise<ScrollbackSnapshot | null> {
  return parseSnapshot(await readAppFileOr(scrollbackFileName(sessionId), ""));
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

function queueWrite(sessionId: string, contents: string): Promise<void> {
  const write = (writes.get(sessionId) ?? Promise.resolve()).then(async () => {
    const ok = await writeAppFile(scrollbackFileName(sessionId), contents);
    if (!ok) watches.delete(sessionId);
    if (writes.get(sessionId) === write) writes.delete(sessionId);
  });
  writes.set(sessionId, write);
  return write;
}

async function persistPane(sessionId: string): Promise<void> {
  if (!useSettingsStore.getState().restoreScrollback) return;
  const source = sources.get(sessionId);
  if (!source) return;
  const { read } = source;
  if (!read || source.revision === 0) return;
  let lines: string[];
  try {
    const fresh = buildSnapshotLines(read(), replaySkipRows(sessionId));
    // 沒有新內容 → 沿用重播進來的舊歷史（全螢幕 agent 的 normal buffer 可能是空
    // 的）；連舊歷史都沒有就什麼都不做，**尤其不刪檔**。
    // 有新內容時也不能只存新內容：重啟後 shell 的第一行提示字元就會把舊歷史整份
    // 蓋掉。接上這一輪重播進來的原始行，歷史才會跨重啟累積（上限留尾）。
    const previous = replayedLines.get(sessionId) ?? [];
    lines = fresh.length ? mergeSnapshotLines(previous, fresh) : previous;
  } catch {
    return;
  }
  if (lines.length === 0) return;
  await queueWrite(sessionId, serializeSnapshot(lines, Date.now()));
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
    if (session.kind === "acp") continue;
    liveIds.add(session.id);
    const name = scrollbackFileName(session.id);
    live.add(name);
    live.add(name.replace(/\.txt$/, ".tmp"));
  }
  // 同一份清單也用來修剪記憶體記帳（關掉的 pane 不會再回來）。replayed 只能在
  // 這裡清 —— 它是「同一 session 只重播一次」的守衛，effect 重跑時必須還在。
  for (const id of replayed) if (!liveIds.has(id)) replayed.delete(id);
  for (const id of [...replaySkip.keys()]) if (!liveIds.has(id)) dropReplaySkip(id);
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
  dropReplaySkip(sessionId);
  replayedLines.delete(sessionId);
  sources.delete(sessionId);
  await writes.get(sessionId);
  await deleteAppFile(scrollbackFileName(sessionId));
}
