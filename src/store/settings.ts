// 終端機外觀與預設啟動參數，記在 localStorage（每個欄位各自一個 key）。
import { create } from "zustand";
import {
  SOUND_VOLUME_DEFAULT,
  clampVolume,
  parseSoundChoices,
  serializeSoundChoices,
  type SoundChoice,
  type SoundChoices,
  type SoundKind,
} from "../sound/soundChoice";
import { normalizeSessionFilter, type SessionFilter } from "./sessionListSections";

export type CursorStyle = "block" | "bar" | "underline";

const DEFAULT_FONT_FAMILY =
  '"SF Mono", "Cascadia Mono", "Cascadia Code", Consolas, "JetBrains Mono", Menlo, Monaco, "Courier New", monospace';
const DEFAULT_FONT_SIZE = 13;
/** 字級範圍：setter 與 SettingsDialog 的 number input 共用同一組界線。 */
export const FONT_SIZE_MIN = 8;
export const FONT_SIZE_MAX = 32;

const DEFAULT_SCROLLBACK = 10000;
/** 回捲行數範圍：同上，setter 與 number input 共用。上限保護記憶體。 */
export const SCROLLBACK_MIN = 1000;
export const SCROLLBACK_MAX = 100000;

/** 側欄寬度（px）與範圍：setter 與拖曳把手共用同一組界線。下限保住狀態燈 +
 *  操作鍵仍可點，上限避免把終端機擠到不能用。 */
export const SIDEBAR_WIDTH_DEFAULT = 220;
export const SIDEBAR_WIDTH_MIN = 180;
export const SIDEBAR_WIDTH_MAX = 480;
/** Space 清單高度的下限（px）；上限取決於視窗，由版面限制。 */
export const SPACE_NAV_HEIGHT_MIN = 60;

/** 字型下拉選單的預設選項，value 為含備援字型的完整 CSS font-family 字串 */
export interface FontFamilyPreset {
  id: string;
  label: string;
  value: string;
}

export const FONT_FAMILY_PRESETS: FontFamilyPreset[] = [
  { id: "sf-mono", label: "SF Mono", value: DEFAULT_FONT_FAMILY },
  {
    id: "cascadia-code",
    label: "Cascadia Code",
    value: '"Cascadia Code", "Cascadia Mono", Consolas, "JetBrains Mono", Menlo, Monaco, "Courier New", monospace',
  },
  {
    id: "cascadia-mono",
    label: "Cascadia Mono",
    value: '"Cascadia Mono", "Cascadia Code", Consolas, "JetBrains Mono", Menlo, Monaco, "Courier New", monospace',
  },
  {
    id: "jetbrains-mono",
    label: "JetBrains Mono",
    value: '"JetBrains Mono", "SF Mono", Consolas, Menlo, Monaco, "Courier New", monospace',
  },
  {
    id: "fira-code",
    label: "Fira Code",
    value: '"Fira Code", "SF Mono", Consolas, Menlo, Monaco, "Courier New", monospace',
  },
  {
    id: "source-code-pro",
    label: "Source Code Pro",
    value: '"Source Code Pro", "SF Mono", Consolas, Menlo, Monaco, "Courier New", monospace',
  },
  {
    id: "menlo",
    label: "Menlo",
    value: 'Menlo, Monaco, "SF Mono", Consolas, "Courier New", monospace',
  },
  {
    id: "monaco",
    label: "Monaco",
    value: 'Monaco, Menlo, "SF Mono", Consolas, "Courier New", monospace',
  },
  {
    id: "consolas",
    label: "Consolas",
    value: 'Consolas, "Cascadia Mono", "SF Mono", Menlo, Monaco, "Courier New", monospace',
  },
  {
    id: "courier-new",
    label: "Courier New",
    value: '"Courier New", Consolas, Menlo, Monaco, monospace',
  },
];
const DEFAULT_CURSOR_STYLE: CursorStyle = "block";
const DEFAULT_CURSOR_BLINK = true;

const KEYS = {
  fontFamily: "helm.fontFamily",
  fontSize: "helm.fontSize",
  cursorStyle: "helm.cursorStyle",
  cursorBlink: "helm.cursorBlink",
  scrollback: "helm.scrollback",
  sidebarWidth: "helm.sidebarWidth",
  spaceNavHeight: "helm.spaceNavHeight",
  defaultShell: "helm.defaultShell",
  defaultCwd: "helm.defaultCwd",
  acpEditor: "helm.acpEditor",
  acpShowThoughts: "helm.acpShowThoughts",
  notificationsEnabled: "helm.notificationsEnabled",
  notifyWaiting: "helm.notifyWaiting",
  notifyDone: "helm.notifyDone",
  notifyError: "helm.notifyError",
  notifyInterrupted: "helm.notifyInterrupted",
  notifyStalled: "helm.notifyStalled",
  notifyHiddenPanes: "helm.notifyHiddenPanes",
  soundEnabled: "helm.soundEnabled",
  soundVolume: "helm.soundVolume",
  soundChoices: "helm.soundChoices",
  allowOsc52Write: "helm.allowOsc52Write",
  statusSymbols: "helm.statusSymbols",
  sessionBrief: "helm.sessionBrief",
  promptSuggestions: "helm.promptSuggestions",
  restoreSessions: "helm.restoreSessions",
  restoreScrollback: "helm.restoreScrollback",
  backgroundImage: "helm.backgroundImage",
  backgroundDim: "helm.backgroundDim",
  ctlEnabled: "helm.ctlEnabled",
  ctlAllowControl: "helm.ctlAllowControl",
  ctlAllowApproval: "helm.ctlAllowApproval",
  ctlAllowRead: "helm.ctlAllowRead",
  sessionFilter: "helm.sessionFilter",
} as const;

const DEFAULT_BACKGROUND_DIM = 40;

interface SettingsState {
  fontFamily: string;
  fontSize: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  // 每個 session 保留的回捲行數；agent transcript 動輒上萬行，預設放寬到 10000。
  scrollback: number;
  // 側欄寬度（px）。agent 自動標題動輒 40 字元，預設 220px 只放得下一半，
  // 所以寬度是使用者偏好而非固定版面常數。
  sidebarWidth: number;
  /** 側欄 Space 清單的高度（px）；null = 自動（側欄的 40%、最多 220px，不隨內容變動）。 */
  spaceNavHeight: number | null;
  defaultShell: string;
  defaultCwd: string;
  // ACP 輸入框 Ctrl+E 用的外部編輯器指令（例如 `code --wait`）。留空時依序用 VISUAL、
  // EDITOR，Windows 再退回記事本。GUI 編輯器要帶 wait 參數，否則會立刻返回。
  acpEditor: string;
  // ACP 窗格是否顯示 agent 的思考內容。預設隱藏（只留一行提示），全域生效。
  acpShowThoughts: boolean;
  notificationsEnabled: boolean;
  // 桌面通知的類型開關（總開關 && 類型開關才發；通知中心不受影響、永遠記錄）。
  notifyWaiting: boolean; // 需要核准/回覆（approval / question / plan）
  notifyDone: boolean; // agent 回合完成
  notifyError: boolean; // agent 錯誤
  notifyInterrupted: boolean; // agent 工作中 PTY 死掉（被中斷）
  notifyStalled: boolean; // agent 停在忙碌但長時間無輸出
  // 視窗聚焦時，畫面外 pane（不在目前分割群組）的 waiting / error 仍發桌面通知。
  notifyHiddenPanes: boolean;
  // 通知音效：總開關預設關閉（升級後不能突然有聲音），與桌面通知的開關互相獨立。
  soundEnabled: boolean;
  soundVolume: number; // 0-100
  soundChoices: SoundChoices; // 每種事件各自的音色（關閉／內建／自選檔）
  // 允許終端機裡的程式以 OSC 52 寫入系統剪貼簿（nvim／tmux 的 yank 靠它）。預設開；
  // 即使開著也只在該 pane 有焦點、視窗在前景時才接受（見 osc52.ts）。
  allowOsc52Write: boolean;
  // 狀態燈除了顏色也用形狀區分（三角＝等待、叉＝錯誤、菱形＝完成…），給色弱
  // 使用者。預設關閉：圓點在一般情況下最安靜。
  statusSymbols: boolean;
  // 離開一陣子後回到 session，自動跳出提醒卡（目標 / 離開期間的活動）。
  sessionBrief: boolean;
  // ACP agent 的下一步提示建議（協定尚未穩定）。每回合多一次模型請求；
  // 只在啟動 agent 時的 initialize 讀取。
  promptSuggestions: boolean;
  // 重啟還原：session 清單 + 分割佈局（PTY 一律是新的，不會復活行程），
  // 以及每個 pane 的 scrollback 快照重播。
  restoreSessions: boolean;
  restoreScrollback: boolean;
  // 還原後自動對每個 agent pane 送出 resume 指令。預設關閉：一次 resume 8 個
  // pane 會燒 token、可能撞 rate limit，且目錄搬過就滿螢幕失敗訊息。
  // 自訂背景圖：檔案絕對路徑（""=無），與遮罩強度 0-100（越大畫面越暗，維持文字可讀）。
  backgroundImage: string;
  backgroundDim: number;
  // helm-ctl 腳本控制（docs/scripting-design.md §5）。
  // ctlEnabled：新開的 PTY 要不要注入 HELM_CTL_TOKEN 與 helm-ctl 的 PATH；只在
  // spawn 時讀，已在跑的終端機不受影響。預設開：唯讀指令沒有風險。
  ctlEnabled: boolean;
  // 控制類（new / split / send / rename / focus / close）。預設關：send 等同可以
  // 在任何 session 執行任何指令。收到請求時才讀，改了立即生效。
  ctlAllowControl: boolean;
  // 審批類（approve / reject）。預設關，同上立即生效。
  ctlAllowApproval: boolean;
  // 讀取終端機輸出（read / wait --output），只限子孫與 --shared。預設關，同上立即生效。
  ctlAllowRead: boolean;
  // 側欄篩選：全部／只看目前 Space／只看需要處理的。
  sessionFilter: SessionFilter;
  setFontFamily: (v: string) => void;
  setFontSize: (v: number) => void;
  setCursorStyle: (v: CursorStyle) => void;
  setCursorBlink: (v: boolean) => void;
  setScrollback: (v: number) => void;
  setSidebarWidth: (v: number) => void;
  setSpaceNavHeight: (v: number | null) => void;
  setDefaultShell: (v: string) => void;
  setDefaultCwd: (v: string) => void;
  setAcpEditor: (v: string) => void;
  setAcpShowThoughts: (v: boolean) => void;
  setNotificationsEnabled: (v: boolean) => void;
  setNotifyWaiting: (v: boolean) => void;
  setNotifyDone: (v: boolean) => void;
  setNotifyError: (v: boolean) => void;
  setNotifyInterrupted: (v: boolean) => void;
  setNotifyStalled: (v: boolean) => void;
  setNotifyHiddenPanes: (v: boolean) => void;
  setSoundEnabled: (v: boolean) => void;
  setSoundVolume: (v: number) => void;
  setSoundChoice: (kind: SoundKind, choice: SoundChoice) => void;
  setAllowOsc52Write: (v: boolean) => void;
  setStatusSymbols: (v: boolean) => void;
  setSessionBrief: (v: boolean) => void;
  setPromptSuggestions: (v: boolean) => void;
  setRestoreSessions: (v: boolean) => void;
  setRestoreScrollback: (v: boolean) => void;
  setBackgroundImage: (v: string) => void;
  setBackgroundDim: (v: number) => void;
  setCtlEnabled: (v: boolean) => void;
  setCtlAllowControl: (v: boolean) => void;
  setCtlAllowApproval: (v: boolean) => void;
  setCtlAllowRead: (v: boolean) => void;
  setSessionFilter: (v: SessionFilter) => void;
}

function initialFontFamily(): string {
  return localStorage.getItem(KEYS.fontFamily) || DEFAULT_FONT_FAMILY;
}

function initialFontSize(): number {
  const v = Number(localStorage.getItem(KEYS.fontSize));
  return v > 0 ? v : DEFAULT_FONT_SIZE;
}

function initialCursorStyle(): CursorStyle {
  const v = localStorage.getItem(KEYS.cursorStyle);
  return v === "bar" || v === "underline" || v === "block" ? v : DEFAULT_CURSOR_STYLE;
}

function initialCursorBlink(): boolean {
  const v = localStorage.getItem(KEYS.cursorBlink);
  return v === null ? DEFAULT_CURSOR_BLINK : v === "true";
}

function initialScrollback(): number {
  const v = Number(localStorage.getItem(KEYS.scrollback));
  return Number.isFinite(v) && v >= SCROLLBACK_MIN && v <= SCROLLBACK_MAX
    ? v
    : DEFAULT_SCROLLBACK;
}

function initialSidebarWidth(): number {
  const v = Number(localStorage.getItem(KEYS.sidebarWidth));
  return Number.isFinite(v) && v >= SIDEBAR_WIDTH_MIN && v <= SIDEBAR_WIDTH_MAX
    ? v
    : SIDEBAR_WIDTH_DEFAULT;
}

function initialBool(key: string): boolean {
  const v = localStorage.getItem(key);
  return v === null ? true : v === "true";
}

function initialSpaceNavHeight(): number | null {
  const v = Number(localStorage.getItem(KEYS.spaceNavHeight));
  return Number.isFinite(v) && v >= SPACE_NAV_HEIGHT_MIN ? v : null;
}

/** 預設關閉的開關（沒寫過就是 false）。 */
function initialBoolOff(key: string): boolean {
  return localStorage.getItem(key) === "true";
}

function initialSoundVolume(): number {
  const raw = localStorage.getItem(KEYS.soundVolume);
  if (raw === null) return SOUND_VOLUME_DEFAULT;
  return clampVolume(Number(raw));
}

function initialBackgroundDim(): number {
  const raw = localStorage.getItem(KEYS.backgroundDim);
  // 0 是有效值，而 Number(null) 也是 0，要先分出「沒設定過」。
  if (raw === null) return DEFAULT_BACKGROUND_DIM;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 && v <= 100 ? v : DEFAULT_BACKGROUND_DIM;
}

export const useSettingsStore = create<SettingsState>((set) => ({
  fontFamily: initialFontFamily(),
  fontSize: initialFontSize(),
  cursorStyle: initialCursorStyle(),
  cursorBlink: initialCursorBlink(),
  scrollback: initialScrollback(),
  sidebarWidth: initialSidebarWidth(),
  spaceNavHeight: initialSpaceNavHeight(),
  defaultShell: localStorage.getItem(KEYS.defaultShell) || "",
  defaultCwd: localStorage.getItem(KEYS.defaultCwd) || "",
  acpEditor: localStorage.getItem(KEYS.acpEditor) || "",
  acpShowThoughts: initialBoolOff(KEYS.acpShowThoughts),
  notificationsEnabled: initialBool(KEYS.notificationsEnabled),
  notifyWaiting: initialBool(KEYS.notifyWaiting),
  notifyDone: initialBool(KEYS.notifyDone),
  notifyError: initialBool(KEYS.notifyError),
  notifyInterrupted: initialBool(KEYS.notifyInterrupted),
  notifyStalled: initialBool(KEYS.notifyStalled),
  notifyHiddenPanes: initialBool(KEYS.notifyHiddenPanes),
  soundEnabled: initialBoolOff(KEYS.soundEnabled),
  soundVolume: initialSoundVolume(),
  soundChoices: parseSoundChoices(localStorage.getItem(KEYS.soundChoices)),
  allowOsc52Write: initialBool(KEYS.allowOsc52Write),
  statusSymbols: initialBool(KEYS.statusSymbols),
  sessionBrief: initialBool(KEYS.sessionBrief),
  promptSuggestions: initialBool(KEYS.promptSuggestions),
  restoreSessions: initialBool(KEYS.restoreSessions),
  restoreScrollback: initialBool(KEYS.restoreScrollback),
  backgroundImage: localStorage.getItem(KEYS.backgroundImage) || "",
  backgroundDim: initialBackgroundDim(),
  ctlEnabled: initialBool(KEYS.ctlEnabled),
  ctlAllowControl: initialBoolOff(KEYS.ctlAllowControl),
  ctlAllowApproval: initialBoolOff(KEYS.ctlAllowApproval),
  ctlAllowRead: initialBoolOff(KEYS.ctlAllowRead),
  sessionFilter: normalizeSessionFilter(localStorage.getItem(KEYS.sessionFilter)),

  setSessionFilter: (v) => {
    const filter = normalizeSessionFilter(v);
    localStorage.setItem(KEYS.sessionFilter, filter);
    set({ sessionFilter: filter });
  },

  setFontFamily: (v) => {
    localStorage.setItem(KEYS.fontFamily, v);
    set({ fontFamily: v });
  },
  setFontSize: (v) => {
    // 界線防護：越界/NaN 不能寫進 localStorage 再套到 xterm。
    if (!Number.isFinite(v)) return;
    const size = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, v));
    localStorage.setItem(KEYS.fontSize, String(size));
    set({ fontSize: size });
  },
  setCursorStyle: (v) => {
    localStorage.setItem(KEYS.cursorStyle, v);
    set({ cursorStyle: v });
  },
  setCursorBlink: (v) => {
    localStorage.setItem(KEYS.cursorBlink, String(v));
    set({ cursorBlink: v });
  },
  setScrollback: (v) => {
    if (!Number.isFinite(v)) return;
    const lines = Math.min(SCROLLBACK_MAX, Math.max(SCROLLBACK_MIN, v));
    localStorage.setItem(KEYS.scrollback, String(lines));
    set({ scrollback: lines });
  },
  // 拖曳把手會高頻呼叫：界線防護留在 setter 內，越界值不能寫進 localStorage。
  setSidebarWidth: (v) => {
    if (!Number.isFinite(v)) return;
    const width = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(v)));
    localStorage.setItem(KEYS.sidebarWidth, String(width));
    set({ sidebarWidth: width });
  },
  setSpaceNavHeight: (v) => {
    const height = v === null ? null : Math.max(SPACE_NAV_HEIGHT_MIN, Math.round(v));
    if (height === null) localStorage.removeItem(KEYS.spaceNavHeight);
    else localStorage.setItem(KEYS.spaceNavHeight, String(height));
    set({ spaceNavHeight: height });
  },
  setDefaultShell: (v) => {
    localStorage.setItem(KEYS.defaultShell, v);
    set({ defaultShell: v });
  },
  setDefaultCwd: (v) => {
    localStorage.setItem(KEYS.defaultCwd, v);
    set({ defaultCwd: v });
  },
  setAcpEditor: (v) => {
    localStorage.setItem(KEYS.acpEditor, v);
    set({ acpEditor: v });
  },
  setAcpShowThoughts: (v) => {
    localStorage.setItem(KEYS.acpShowThoughts, String(v));
    set({ acpShowThoughts: v });
  },
  setNotificationsEnabled: (v) => {
    localStorage.setItem(KEYS.notificationsEnabled, String(v));
    set({ notificationsEnabled: v });
  },
  setNotifyWaiting: (v) => {
    localStorage.setItem(KEYS.notifyWaiting, String(v));
    set({ notifyWaiting: v });
  },
  setNotifyDone: (v) => {
    localStorage.setItem(KEYS.notifyDone, String(v));
    set({ notifyDone: v });
  },
  setNotifyError: (v) => {
    localStorage.setItem(KEYS.notifyError, String(v));
    set({ notifyError: v });
  },
  setNotifyInterrupted: (v) => {
    localStorage.setItem(KEYS.notifyInterrupted, String(v));
    set({ notifyInterrupted: v });
  },
  setNotifyStalled: (v) => {
    localStorage.setItem(KEYS.notifyStalled, String(v));
    set({ notifyStalled: v });
  },
  setNotifyHiddenPanes: (v) => {
    localStorage.setItem(KEYS.notifyHiddenPanes, String(v));
    set({ notifyHiddenPanes: v });
  },
  setSoundEnabled: (v) => {
    localStorage.setItem(KEYS.soundEnabled, String(v));
    set({ soundEnabled: v });
  },
  setSoundVolume: (v) => {
    if (!Number.isFinite(v)) return;
    const volume = clampVolume(v);
    localStorage.setItem(KEYS.soundVolume, String(volume));
    set({ soundVolume: volume });
  },
  setSoundChoice: (kind, choice) =>
    set((st) => {
      const soundChoices = { ...st.soundChoices, [kind]: choice };
      localStorage.setItem(KEYS.soundChoices, serializeSoundChoices(soundChoices));
      return { soundChoices };
    }),
  setAllowOsc52Write: (v) => {
    localStorage.setItem(KEYS.allowOsc52Write, String(v));
    set({ allowOsc52Write: v });
  },
  setStatusSymbols: (v) => {
    localStorage.setItem(KEYS.statusSymbols, String(v));
    set({ statusSymbols: v });
  },
  setSessionBrief: (v) => {
    localStorage.setItem(KEYS.sessionBrief, String(v));
    set({ sessionBrief: v });
  },
  setPromptSuggestions: (v) => {
    localStorage.setItem(KEYS.promptSuggestions, String(v));
    set({ promptSuggestions: v });
  },
  setRestoreSessions: (v) => {
    localStorage.setItem(KEYS.restoreSessions, String(v));
    set({ restoreSessions: v });
  },
  setRestoreScrollback: (v) => {
    localStorage.setItem(KEYS.restoreScrollback, String(v));
    set({ restoreScrollback: v });
  },
  setBackgroundImage: (v) => {
    localStorage.setItem(KEYS.backgroundImage, v);
    set({ backgroundImage: v });
  },
  setBackgroundDim: (v) => {
    if (!Number.isFinite(v)) return;
    const dim = Math.min(100, Math.max(0, v));
    localStorage.setItem(KEYS.backgroundDim, String(dim));
    set({ backgroundDim: dim });
  },
  setCtlEnabled: (v) => {
    localStorage.setItem(KEYS.ctlEnabled, String(v));
    set({ ctlEnabled: v });
  },
  setCtlAllowControl: (v) => {
    localStorage.setItem(KEYS.ctlAllowControl, String(v));
    set({ ctlAllowControl: v });
  },
  setCtlAllowApproval: (v) => {
    localStorage.setItem(KEYS.ctlAllowApproval, String(v));
    set({ ctlAllowApproval: v });
  },
  setCtlAllowRead: (v) => {
    localStorage.setItem(KEYS.ctlAllowRead, String(v));
    set({ ctlAllowRead: v });
  },
}));
