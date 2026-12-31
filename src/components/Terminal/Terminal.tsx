// xterm.js 終端面板：掛載後開一條 PTY，串接輸入/輸出/resize。
// 多實例：隱藏時仍保留掛載（PTY 續跑、scrollback 保留），顯示時 refit。
// agent 感知：輸出後 debounce 讀取已渲染的 buffer 文字餵給 onScan。
import { memo, useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { VisibleFitAddon } from "./visibleFitAddon";
// CanvasAddon 不在這裡 import：renderer 的掛載與落回鏈都在 ./renderer。
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { isTauri } from "@tauri-apps/api/core";
import {
  onPtyExit,
  ptyKill,
  ptyResize,
  ptySpawn,
  ptyWrite,
  type PtyProgram,
} from "../../ipc/pty";
import { openExternalUrl } from "../../ipc/opener";
import { writeClipboardText } from "../../ipc/clipboard";
import { resolveXtermTheme, useThemeStore } from "../../store/theme";
import { decodeOsc52, shouldAcceptOsc52Write } from "./osc52";
import { decodeOsc9 } from "./osc9";
import { decodeOsc7501, OSC7501_PROBE_REPLY, type ProgramStatus } from "./osc7501";
import { attachRenderer, repaintAfterFontChange } from "./renderer";
import { buildTermOptions } from "./termOptions";
import { canFit } from "./fitGuard";
import { attachImeComposition } from "./imeComposition";
import { trackTerminalInput } from "./trackInput";
import { initialSessionTracker } from "../../store/initialSession";
import { registerPromptScreen } from "../../store/promptNotifications";
import { noteOutput, registerTerminalOutput } from "../../ctl/terminalOutput";
import { scanRows } from "./scanRows";
import { joinLogicalLines, readSnapshotRows } from "./replay";
import { createScanScheduler } from "./scanScheduler";
import {
  registerScrollbackSource,
  replayScrollback,
  unregisterScrollbackSource,
} from "./scrollback";
import { useSettingsStore } from "../../store/settings";
import { SYMBOLS_NERD_FONT, withSymbolsFallback } from "../../store/fontFamily";
import { useUiStore } from "../../store/ui";
import { TerminalSearchBar } from "./TerminalSearchBar";
import { TerminalCopyMode } from "./TerminalCopyMode";
import { focusActiveTerminal, openModal } from "../../focus/focusUtils";
import { t, useT } from "../../i18n";
import "./Terminal.css";

// Agent-scan debounce. Hidden panes still scan (their approvals surface via
// sidebar badges and desktop notifications) but at a relaxed cadence — the
// extra latency is invisible there and the viewport regex sweep is not free.
const SCAN_DEBOUNCE_VISIBLE_MS = 150;
const SCAN_DEBOUNCE_HIDDEN_MS = 1000;
// Upper bound on how long continuous output may postpone a scan. A working
// agent's spinner repaints faster than the debounce, so without this cap the
// light never leaves the state it had when the turn began (see scanScheduler).
const SCAN_MAX_WAIT_VISIBLE_MS = 500;
const SCAN_MAX_WAIT_HIDDEN_MS = 2000;

// Trailing refit delay after a pane-size change settles (see the ResizeObserver
// below). Long enough to outlast the macOS window zoom / full-screen animation.
const FIT_SETTLE_MS = 250;

// 重播前最多等 pane 拿到寬度多久。隱藏的 pane（display:none）永遠等不到，逾時
// 讓它照常 spawn PTY —— 只是那次重播用當下寬度，與修正前相同。
const REPLAY_WIDTH_WAIT_MS = 2000;

interface TerminalProps {
  id: string;
  /** 是否為目前 focus 的 pane（邊框高亮 + 自動聚焦輸入）。 */
  focused: boolean;
  /** Pane is CSS-visible (`data-in-layout="true"`); drives refit on show. */
  visible: boolean;
  cwd?: string;
  shell?: string;
  program?: PtyProgram;
  /**
   * 純終端機模式（ACP 窗格的終端機抽屜）：這條 PTY 不是 session，所以不接 agent
   * 感知的任何一條管線——不掃描（onScan／onBusy／onIdle）、不串流擷取、不註冊
   * OSC 9／7501 handler（也不回覆 7501 探測）、不讀標題、不存 scrollback、不登記
   * 提示畫面；spawn 時不注入 HELM_SESSION_ID／hook token／helm-ctl token。
   */
  plain?: boolean;
  /** Workspace recipe 快照下來的額外環境變數（建立時決定，之後不變）。 */
  env?: Record<string, string>;
  /** 啟動後送進 PTY 的指令（例如啟動某個 agent）。 */
  launchCommand?: string;
  /** 是否需要 onStream 文字（session 有 agent 且 profile 有 extract）；
   *  false 時跳過每個 chunk 的 TextDecoder 解碼。 */
  streamEnabled: boolean;
  onTitle?: (title: string) => void;
  /** OSC 9 桌面通知序列（Codex tui.notifications 等）的訊息本文。 */
  onNotify?: (message: string) => void;
  /** OSC 7501 狀態回報（Claude Code 等程式自己回報的 working / blocked / done）。 */
  onProgramStatus?: (status: ProgramStatus) => void;
  onBusy?: () => void;
  onIdle?: () => void;
  onExit?: (code: number | null) => void;
  /** PTY 完全開不起來（連退回 home 都失敗）；此 pane 沒有任何行程。 */
  onSpawnError?: () => void;
  /** Reports whether the requested cwd started, before any startup command is sent. */
  onSpawned?: (requestedFolderStarted: boolean) => void;
  /** 回傳 true 表示提示清除尚待確認，無新輸出時也要再掃描。 */
  onScan?: (text: string, alternateBuffer: boolean) => boolean | void;
  /** 原始輸出串流（已解碼文字），供逐行擷取成本/檔案變更。 */
  onStream?: (text: string) => void;
}

// 目前可見畫面的渲染文字。列的取捨（不含捲動歷史、還原重播的 floor、
// alt-screen 護欄）全在 scanRows 裡，見該檔的說明。
function readBufferText(term: XTerm, scanFloor: number): string {
  const buf = term.buffer.active;
  const rows = scanRows(
    (row) => {
      const line = buf.getLine(row);
      return line ? { text: line.translateToString(true), wrapped: line.isWrapped } : null;
    },
    buf.baseY,
    term.rows,
    scanFloor,
    buf.type !== "normal",
  );
  // Match the agent's logical lines even when a narrow pane wraps the heading,
  // command or footer across several xterm rows.
  return joinLogicalLines(rows).join("\n");
}

/** 從 buffer.normal 抽出捲動歷史（給 scrollback 快照用；見 scrollback.ts）。 */
function readNormalBuffer(term: XTerm, skip: number) {
  const buf = term.buffer.normal;
  return readSnapshotRows(buf.length, (row) => {
    const line = buf.getLine(row);
    return line && { text: line.translateToString(true), wrapped: line.isWrapped };
  }, skip);
}

function TerminalImpl({
  id,
  focused,
  visible,
  cwd,
  shell,
  program,
  plain = false,
  env,
  launchCommand,
  streamEnabled,
  onTitle,
  onNotify,
  onProgramStatus,
  onBusy,
  onIdle,
  onExit,
  onSpawnError,
  onSpawned,
  onScan,
  onStream,
}: TerminalProps) {
  const translate = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  // State (not a ref): the search bar must re-render once the addon exists.
  const [searchAddon, setSearchAddon] = useState<SearchAddon | null>(null);
  const [utilityError, setUtilityError] = useState<{ detail?: string } | null>(null);
  const themeName = useThemeStore((s) => s.name);
  const customThemes = useThemeStore((s) => s.customThemes);
  // 有自訂背景圖時終端底色改為透明，讓背景圖透出（見 resolveXtermTheme / App.css）。
  const bgImageActive = useSettingsStore((s) => !!s.backgroundImage);

  const cbRef = useRef({
    onTitle, onNotify, onProgramStatus, onBusy, onIdle, onExit, onSpawnError, onSpawned,
    onScan, onStream,
  });
  // Latest-ref 模式（刻意在 render 期同步更新）：PTY 事件可能在 render 與
  // effect flush 之間到達，改在 effect 內指派會讀到過期 callback。
  // eslint-disable-next-line react-hooks/refs
  cbRef.current = {
    onTitle, onNotify, onProgramStatus, onBusy, onIdle, onExit, onSpawnError, onSpawned,
    onScan, onStream,
  };

  // Renderer: xterm 5.x + the canvas addon (DOM renderer as fallback). xterm
  // 6.x rendered full-screen TUIs (nvim's alternate screen) blank on macOS
  // WKWebView regardless of WebGL/DOM renderer or forced repaints; 5.x + canvas
  // is the WKWebView-proven stack. If loadAddon throws, xterm keeps its
  // built-in DOM renderer.
  const visibleRef = useRef(visible);
  // Latest-ref 模式（同 cbRef）：scan debounce 在事件路徑上讀取，不參與 render。
  // eslint-disable-next-line react-hooks/refs
  visibleRef.current = visible;
  // Latest-ref 模式（同 cbRef）：PTY 輸出 callback 讀取。被動偵測到 agent 時
  // 旗標才翻 true，memo comparator 必須比對 streamEnabled 才能刷新此 ref。
  const streamEnabledRef = useRef(streamEnabled);
  // eslint-disable-next-line react-hooks/refs
  streamEnabledRef.current = streamEnabled;
  // Latest-ref 模式（同 cbRef）：spawn 當下讀一次。刻意不進主 effect 的 deps ——
  // env 是新物件 identity，放進去等於每次 render 都重開 PTY。它本來就只在
  // session 建立時決定、之後不變，所以 spawn 時的值就是唯一正確的值。
  const envRef = useRef(env);
  // eslint-disable-next-line react-hooks/refs
  envRef.current = env;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const settings = useSettingsStore.getState();
    const term = new XTerm(
      buildTermOptions(
        settings,
        resolveXtermTheme(
          useThemeStore.getState().name,
          useThemeStore.getState().customThemes,
          !!settings.backgroundImage,
        ),
        navigator.platform.startsWith("Win"),
      ),
    );
    // xterm.js 不對映 Ctrl+/ → 0x1F(^_);補上讓 nvim 的 <C-/> 綁定可用。
    term.attachCustomKeyEventHandler((e) => {
      if (
        e.type === "keydown" &&
        e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey &&
        e.key === "/"
      ) {
        initialSessionTracker.markUsed(id);
        term.input("\x1f");
        return false; // 已處理,不讓 xterm 預設邏輯再碰
      }
      // Ctrl+C 有選取時複製（同 Windows Terminal）；沒選取時落回 xterm 預設
      // 送出 SIGINT(0x03)。複製後清掉選取,下次 Ctrl+C 即回到中斷行為。
      if (
        e.type === "keydown" &&
        e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey &&
        e.key === "c" && term.hasSelection()
      ) {
        void navigator.clipboard.writeText(term.getSelection());
        term.clearSelection();
        return false;
      }
      return true;
    });
    const fitAddon = new VisibleFitAddon(container);
    term.loadAddon(fitAddon);
    // Unicode 11 寬度表(CJK 全形、emoji)必須在 open() 之前生效,否則首次
    // 量測會用內建的 v6 表,中文/emoji 會算錯欄寬導致游標錯位。
    try {
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = "11";
    } catch {
      /* keep xterm's built-in v6 width tables */
    }
    // 程式接管滑鼠時（Claude Code 全螢幕），macOS 以 Option＋拖曳選取文字；其餘時候
    // 關閉，保留 Option 拖曳的欄選取。capture 階段才會早於 xterm 自己的 mousedown。
    const updateForceSelection = () => {
      const captured = term.modes.mouseTrackingMode !== "none";
      term.options.macOptionClickForcesSelection = captured;
      // 否則快速選取單一字元會被當成 Option＋點擊，送出方向鍵並清掉選取。
      term.options.altClickMovesCursor = !captured;
    };
    // 程式追蹤滑鼠移動（?1003）時，每次移動回報都算輸入而清掉選取，來不及複製。
    const keepSelection = (e: MouseEvent) => {
      if (e.buttons === 0 && term.modes.mouseTrackingMode === "any" && term.hasSelection()) {
        e.stopPropagation();
      }
    };
    container.addEventListener("mousedown", updateForceSelection, true);
    container.addEventListener("mousemove", keepSelection, true);
    term.open(container);
    const detachIme = attachImeComposition(term);
    const renderer = attachRenderer(term);
    const searchAddonInstance = new SearchAddon();
    term.loadAddon(searchAddonInstance);
    setSearchAddon(searchAddonInstance);
    termRef.current = term;
    let disposed = false;
    void document.fonts.load(`${settings.fontSize}px ${SYMBOLS_NERD_FONT}`).then(() => {
      if (!disposed) repaintAfterFontChange(term, fitRef.current);
    });

    const disposeTerminal = () => {
      disposed = true;
      container.removeEventListener("mousedown", updateForceSelection, true);
      container.removeEventListener("mousemove", keepSelection, true);
      unregisterScrollbackSource(id);
      setSearchAddon(null);
      termRef.current = null;
      fitRef.current = null;
      term.element?.remove();
      // xterm 5.5 schedules viewport measurement with setTimeout in open().
      // StrictMode can unmount before that task, leaving it without a renderer.
      setTimeout(() => {
        renderer.dispose();
        term.dispose();
      }, 0);
    };

    // 終端機輸出是不可信內容,連結一律交給 openExternalUrl 過濾 scheme 後
    // 用系統瀏覽器開啟(window.open 會開在 webview 內)。
    try {
      term.loadAddon(new WebLinksAddon((_event, uri) => void openExternalUrl(uri)));
    } catch {
      /* URLs stay as plain text */
    }
    // 只在 pane 真的有尺寸時 fit。還原時只有 active 的 pane 在版面內，其餘是
    // data-in-layout="false"（display:none）→ 容器 0×0，此時 fit() 會把格子夾成
    // 9×5 之類的最小值；接著重播的裸 write 就以那個寬度把斷行永久烙進 buffer。
    // 0 尺寸時保留 xterm 預設的 80×24，等 ResizeObserver（同樣有 0 尺寸防護）
    // 在 pane 顯示出來時再 fit。
    if (canFit({ width: container.clientWidth, height: container.clientHeight })) {
      fitAddon.fit();
    }
    fitRef.current = fitAddon;
    let writesPending = 0;
    // 會餵給 agent 感知（掃描、活動燈、scrollback 快照）的 PTY：一般 session。
    const observed = !program && !plain;
    if (observed) {
      registerScrollbackSource(id, term, (skip) => readNormalBuffer(term, skip), () => writesPending > 0);
    }

    const unregisterOutput = observed ? registerTerminalOutput(id, term) : () => {};

    // PTY 尺寸的唯一同步點:任何 fit() 路徑(ResizeObserver、alt-screen 切換、
    // 字型載入/變更、visible/focus refit)只要實際改變格子數就會經 onResize
    // 傳到 PTY,不會再有「xterm 變大了但 PTY 停在舊 rows」的脫鉤(mac 冷啟動
    // 首開 Claude Code 高度不滿版即此因)。拖曳分隔線時 fit 連發:尾端
    // debounce,拖曳結束才通知 PTY。spawn 完成前不送(session 尚未註冊),
    // spawn 後的權威同步會補上最新尺寸。
    let spawned = false;
    let ptyResizeTimer: ReturnType<typeof setTimeout> | undefined;
    const resizeDisposable = term.onResize(({ cols, rows }) => {
      if (ptyResizeTimer) clearTimeout(ptyResizeTimer);
      ptyResizeTimer = setTimeout(() => {
        if (spawned) void ptyResize(id, cols, rows);
      }, 80);
    });

    const titleDisposable = plain ? undefined : term.onTitleChange((t) => cbRef.current.onTitle?.(t));

    // OSC 9（桌面通知）：Codex 設了 [tui] 的 notification_method = "osc9" 後，
    // 會以 `\x1b]9;<訊息>\x07` 通知審批/回合結束，訊息交給 onNotify 推導狀態。
    // decodeOsc9 會先濾掉 ConEmu / Windows Terminal 的子命令，
    // 否則那些會被當成「回合結束」而誤報 done（見 osc9.ts）。
    // 忽略時仍回 true：沒有其他 OSC 9 consumer，xterm 對 OSC 9 也沒有內建行為，
    // 回 false 只會落入 unhandled 路徑產生雜訊（與下方 OSC 52 的 `?` 查詢同慣例）。
    const oscDisposable = plain ? undefined : term.parser.registerOscHandler(9, (data) => {
      const text = decodeOsc9(data);
      if (text !== null) cbRef.current.onNotify?.(text);
      return true;
    });

    // OSC 7501（Program Status Protocol）：程式先送 `?` 探測，終端機原樣回覆才
    // 算支援，之後程式才會回報狀態（Claude Code 2.1.351 實測不回覆就完全不送）。
    // 探測對任何程式都回覆：Helm 本來就處理得了這個協定；要不要採用某則回報由
    // onProgramStatus 依 profile 決定。回覆不是使用者輸入（isUserInput=false），
    // 不該讓 session 被當成「已使用」。
    // 純終端機不回覆探測：沒有 session 能採用回報，讓程式照舊用標題顯示狀態。
    const osc7501Disposable = plain ? undefined : term.parser.registerOscHandler(7501, (data) => {
      const status = decodeOsc7501(data);
      if (status === "probe") {
        void ptyWrite(id, OSC7501_PROBE_REPLY, false);
      } else if (status) {
        cbRef.current.onProgramStatus?.(status);
      }
      return true;
    });

    // OSC 52（剪貼簿）：nvim/tmux 等 TUI 以 `\x1b]52;c;<base64>\x07` 要求
    // 終端機把 yank 內容寫進系統剪貼簿。只支援寫入，查詢（`?`）刻意不回應。
    // 寫入要通過設定開關、pane 焦點與大小上限（shouldAcceptOsc52Write）；被拒絕
    // 時同樣回 true，不落入 unhandled 路徑。
    const osc52Disposable = term.parser.registerOscHandler(52, (data) => {
      const accepted = shouldAcceptOsc52Write(data, {
        enabled: useSettingsStore.getState().allowOsc52Write,
        paneFocused: term.textarea !== undefined && document.activeElement === term.textarea,
        windowFocused: document.hasFocus(),
      });
      const text = accepted ? decodeOsc52(data) : null;
      if (text !== null) {
        writeClipboardText(text).catch((e) => console.error("OSC 52 clipboard write failed", e));
      }
      return true;
    });

    // Switching to/from the alternate screen (nvim and other full-screen TUIs)
    // can change the usable cell grid; refit on the swap so cols/rows stay
    // correct.
    const bufferDisposable = term.buffer.onBufferChange(() => {
      requestAnimationFrame(() => {
        try {
          fitAddon.fit();
        } catch {
          /* ignore */
        }
      });
    });

    // 活動燈 + agent 掃描（皆 debounce）。
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    // 還原重播的界線：回傳重播內容之後第一列「此刻」的絕對列號（0 = 沒有重播）。
    // 掃描要跳過它以下的列，否則第一次真實掃描會從上次的畫面撈出過期提示。
    // 是函式而非數字：界線由 xterm marker 追蹤，pane 變寬 reflow 後列號會變。
    let scanFloor = (): number => 0;
    const unregisterPromptScreen = plain ? () => {} : registerPromptScreen(id, () => {
      if (writesPending > 0) return;
      return {
        text: readBufferText(term, scanFloor()).trimEnd(),
        applicationCursorKeys: term.modes.applicationCursorKeysMode,
      };
    });
    const scans = createScanScheduler(
      () => cbRef.current.onScan?.(readBufferText(term, scanFloor()), term.buffer.active.type === "alternate"),
      SCAN_DEBOUNCE_VISIBLE_MS,
    );
    const onOutput = () => {
      // Leading-edge busy: onBusy fires once per busy period (first chunk),
      // not per chunk — the idle timeout re-arms it.
      if (idleTimer === undefined) cbRef.current.onBusy?.();
      else clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = undefined;
        cbRef.current.onIdle?.();
      }, 400);
      scans.schedule(
        visibleRef.current ? SCAN_DEBOUNCE_VISIBLE_MS : SCAN_DEBOUNCE_HIDDEN_MS,
        visibleRef.current ? SCAN_MAX_WAIT_VISIBLE_MS : SCAN_MAX_WAIT_HIDDEN_MS,
      );
    };

    let unlistenExit: UnlistenFn | undefined;
    let decoder = new TextDecoder();
    let streamWasEnabled = false;

    /**
     * 等到 container 真的有尺寸（並 fit 一次）再往下走，最多等
     * REPLAY_WIDTH_WAIT_MS。
     *
     * 隱藏的 pane（display:none）永遠等不到尺寸，所以**必須**有逾時：還原時除了
     * active 之外的 pane 都是這種，無限等下去等於它們永遠不 spawn PTY。逾時的
     * 代價只是那一次重播用當下的寬度，與修正前相同，不會更糟。
     *
     * **寬與高都要等，不能只等寬。** .terminal-pane 是 flex: 1 1 auto 且
     * min-height: 0（那行是必要的，讓終端機能在剩餘空間內縮放），所以冷啟動時
     * pane 的寬度會先定下來、高度晚一拍才定 —— 中間存在一段
     * clientWidth > 0 && clientHeight === 0 的視窗期。在那一刻 fit() 會以 0 高度
     * 算出最小列數（並連帶把 cols 也算小），接著重播的裸 write 就把斷行永久烙進
     * buffer，之後再 fit 也救不回（症狀：shell 被擠在左側細長一條、輸入的游標
     * 黏在最上方）。WebView2 的首幀佈局比 WKWebView 慢，這段視窗期在 Windows 上
     * 明顯更寬，因此那裡踩中的機率最高；ConPTY 又不像 Unix PTY 會在 SIGWINCH
     * 後由 shell 自行重畫，錯的 rows 會一直留著。open() 後的首次 fit 與
     * ResizeObserver 兩處本來就同時檢查寬高，這裡補上是為了與它們一致。
     *
     * 刻意**不**等字型載入的 promise：那條鏈接著 repaintAfterFontChange，它在
     * renderer 出事時會丟例外，把 spawn 一起拖住（症狀：整個 pane 不 spawn）。
     * 尺寸只看 container，跟字型無關。
     */
    const waitForWidth = async (): Promise<void> => {
      const deadline = Date.now() + REPLAY_WIDTH_WAIT_MS;
      while (
        !disposed &&
        !canFit({ width: container.clientWidth, height: container.clientHeight }) &&
        Date.now() < deadline
      ) {
        await new Promise<void>((resolve) => setTimeout(resolve, 32));
      }
      if (disposed) return;
      // 有尺寸才 fit：0 尺寸下 fit() 正是把格子夾成最小值的那一步。
      if (canFit({ width: container.clientWidth, height: container.clientHeight })) {
        try {
          fitAddon.fit();
        } catch {
          /* ignore */
        }
      }
    };

    const effectiveShell = shell ?? (settings.defaultShell || undefined);
    const effectiveCwd = program ? cwd : cwd ?? (settings.defaultCwd || undefined);
    // Only *report* spawn failures under Tauri: in browser-only `npm run dev`
    // every invoke rejects, and painting three error lines into every pane
    // would be pure noise. Deliberately not an early return before spawning —
    // one false negative from isTauri() would leave a packaged build with no
    // PTY at all.
    const reportErrors = isTauri();

    const spawnPty = (spawnCwd: string | undefined) =>
      ptySpawn(
        {
          id,
          cols: term.cols,
          rows: term.rows,
          cwd: spawnCwd,
          shell: effectiveShell,
          program,
          env: envRef.current,
          // 純終端機不在 session 列表裡：不給 helm-ctl 身分，也不讓 hook 對回 session。
          ctl: plain ? false : settings.ctlEnabled,
          ...(plain ? { hooks: false } : {}),
        },
        (bytes) => {
          // The channel has no unlisten: a message can land between React
          // cleanup and the Rust reader noticing pty_kill, and term.write on
          // a disposed xterm would throw.
          if (disposed) return;
          writesPending++;
          term.write(bytes, () => { writesPending--; });
          if (!observed) return;
          noteOutput(id);
          onOutput();
          // 串流解碼供逐行擷取（stream:true 處理跨 chunk 的多位元組字元），
          // 只在需要時做：無 agent 的 session 解碼結果會被 handleStream 丟棄。
          // 旗標升起（被動偵測到 agent）時重建 decoder，丟棄停用期間可能殘留
          // 的跨 chunk 狀態；首個 chunk 若始於多位元組字元中段最多產生一個
          // 替換字元，usage/fileChange 行都在啟用之後才出現，實際無影響。
          if (streamEnabledRef.current) {
            if (!streamWasEnabled) {
              streamWasEnabled = true;
              decoder = new TextDecoder();
            }
            cbRef.current.onStream?.(decoder.decode(bytes, { stream: true }));
          } else {
            streamWasEnabled = false;
          }
        },
      );

    (async () => {
      // A listen() rejection means "no Tauri runtime", not a spawn failure —
      // it must not divert us into the error path below.
      unlistenExit = await onPtyExit(id, (code) => {
        if (disposed) return;
        term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
        cbRef.current.onExit?.(code);
      }).catch(() => undefined);
      if (disposed) {
        unlistenExit?.();
        return;
      }

      // 重播前必須先等 pane 真的有尺寸。還原時只有 active session 的 pane 在版面
      // 內，其餘是 data-in-layout="false"（display:none）→ 容器 0×0，而 open() 之
      // 後那次 fitAddon.fit() 沒有 ResizeObserver 的 0 尺寸防護（見下方
      // `container.clientWidth === 0` 那道），會把格子夾成 9×5 之類的最小值。
      // buildReplayText 對每一行都寫死 \r\n，被這個寬度折出來的斷行會**永久烙進
      // buffer**，之後 pane 顯示出來再 fit 也救不回（症狀：切過去看到歷史被折成
      // 極窄一條、游標黏在最上方）。存邏輯行讓新寬度重新決定怎麼折的設計（見
      // replay.ts 的 joinLogicalLines）只有在寬度已定時才成立。
      await waitForWidth();
      if (disposed) return;

      // 還原：重播上次的畫面並取得 scan floor。必須在 spawnPty 之前 —— term.write
      // 是有序的，所以之後的 PTY 位元組不可能插進重播區塊；而重播用裸 write，
      // 不經過 onOutput，因此 onBusy/onIdle/onScan/onStream 與 OSC handler 全都
      // 不會被這些歷史文字觸發。
      if (observed) {
        scanFloor = await replayScrollback(term, id);
      }
      if (disposed) return;

      // A persisted workspace folder can point at an unmounted volume or a
      // directory that has since been moved, and pty.rs then fails the whole
      // spawn. Retry in the home directory so the pane is at least a usable
      // shell, but deliberately do NOT run launchCommand there: starting an
      // agent in the wrong directory silently points it at the wrong repo.
      let launched = true;
      try {
        await spawnPty(effectiveCwd);
      } catch (err) {
        if (disposed) return;
        if (program || !effectiveCwd) throw err;
        if (reportErrors) {
          term.write(`\r\n\x1b[33m${t("terminal.cwdFailed", { cwd: effectiveCwd })}\x1b[0m\r\n`);
          term.write(`\x1b[2m${String(err)}\x1b[0m\r\n`);
        }
        launched = false;
        await spawnPty(undefined);
      }
      if (disposed) {
        if (program) void ptyKill(id);
        return;
      }
      // 權威同步:spawn（IPC 往返）期間的格子變化此前送不進 PTY,現在補上。
      spawned = true;
      try {
        fitAddon.fit();
      } catch {
        /* ignore */
      }
      void ptyResize(id, term.cols, term.rows);
      cbRef.current.onSpawned?.(launched);
      // 啟動 agent：把指令當作使用者輸入送進 PTY（保留完整 shell 環境）。
      if (program) return;
      if (launchCommand && launched) {
        await ptyWrite(id, `${launchCommand}\r`);
      } else if (launchCommand && reportErrors) {
        term.write(
          `\x1b[2m${t("terminal.launchSkipped", { command: launchCommand })}\x1b[0m\r\n`,
        );
      }
    })().catch((err) => {
      if (disposed) return;
      cbRef.current.onSpawned?.(false);
      if (!reportErrors) return;
      if (program) {
        setUtilityError(err === "lazygit_not_found" ? {} : { detail: String(err) });
      } else {
        term.write(`\r\n\x1b[31m${t("terminal.spawnFailed")}\x1b[0m\r\n`);
        term.write(`\x1b[2m${String(err)}\x1b[0m\r\n`);
      }
      cbRef.current.onSpawnError?.();
    });

    // 「session 已被使用」只對 session 有意義；抽屜的 id 不是 session。
    const stopTrackingInput = plain ? () => {} : trackTerminalInput(id, term, container);
    const dataDisposable = term.onData((data) => {
      void ptyWrite(id, data, false);
    });

    // 拖曳分隔線時 resize 事件連發：fit 用 rAF 合併（畫面即時跟手），
    // PTY 的 cols/rows 由 onResize 的尾端 debounce 通知（見上方同步點）。
    let fitRaf = 0;
    // 尾端再補一次 fit：macOS 放大/全螢幕（視窗尺寸動畫）期間 renderer 量到的
    // cell 高度可能還是過渡值，那一幀的 fit 會少算列數；動畫結束後 pane 尺寸不
    // 再變，ResizeObserver 不會再觸發，錯誤列數就永久留下（grid 比 pane 矮，被
    // .terminal-pane 的垂直置中攤成上下留白）。fit() 在尺寸相同時是 no-op，
    // 所以這一發只在真的需要補正時才動到 xterm/PTY。
    let fitSettleTimer: ReturnType<typeof setTimeout> | undefined;
    const resizeObserver = new ResizeObserver(() => {
      if (!canFit({ width: container.clientWidth, height: container.clientHeight })) return;
      if (!fitRaf) {
        fitRaf = requestAnimationFrame(() => {
          fitRaf = 0;
          try {
            fitAddon.fit();
          } catch {
            /* ignore */
          }
        });
      }
      if (fitSettleTimer) clearTimeout(fitSettleTimer);
      fitSettleTimer = setTimeout(() => {
        try {
          fitAddon.fit();
        } catch {
          /* ignore */
        }
      }, FIT_SETTLE_MS);
    });
    resizeObserver.observe(container);

    return () => {
      unregisterPromptScreen();
      unregisterOutput();
      disposed = true;
      if (idleTimer) clearTimeout(idleTimer);
      scans.cancel();
      if (fitRaf) cancelAnimationFrame(fitRaf);
      if (fitSettleTimer) clearTimeout(fitSettleTimer);
      if (ptyResizeTimer) clearTimeout(ptyResizeTimer);
      resizeObserver.disconnect();
      resizeDisposable.dispose();
      titleDisposable?.dispose();
      oscDisposable?.dispose();
      osc52Disposable.dispose();
      osc7501Disposable?.dispose();
      bufferDisposable.dispose();
      dataDisposable.dispose();
      stopTrackingInput();
      detachIme();
      unlistenExit?.();
      void ptyKill(id);
      disposeTerminal();
    };
  }, [id, cwd, shell, program, plain, launchCommand]);

  // focus 時聚焦輸入並 refit（版面剛變動時尺寸可能剛更新）。
  useEffect(() => {
    if (!focused) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term) return;
    // Selecting a Space changes the active pane while focus stays in the sidebar.
    // Remember that origin in case the next key moves focus before the frame.
    const browsingSpaces = document.activeElement?.closest(".space-navigation");
    const frame = requestAnimationFrame(() => {
      try {
        fit?.fit();
        const renaming = useUiStore.getState().renamingSessionId === id;
        const spaceNavigationFocused = document.activeElement?.closest(".space-navigation");
        // 對話框開著時不搶焦點（LazyGit 的終端機本身就在對話框裡）。
        const modal = openModal();
        const behindModal = modal !== null && !modal.contains(term.element ?? null);
        if (!renaming && !browsingSpaces && !spaceNavigationFocused && !behindModal) term.focus();
      } catch {
        /* ignore */
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, id]);

  // Visible ⇢ refit (display just flipped from none; dimensions are valid by
  // rAF time). The DOM renderer needs no attach/detach across visibility.
  useEffect(() => {
    if (!visible) return;
    const raf = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [visible]);

  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = resolveXtermTheme(themeName, customThemes, bgImageActive);
  }, [themeName, customThemes, bgImageActive]);

  // 只有「正在搜尋的那個 session」顯示搜尋列;關閉時把焦點還給終端機。
  const searchOpen = useUiStore((s) => s.searchSessionId === id);
  const copyMode = useUiStore((s) => s.copyModeSessionId === id);
  const closeCopyMode = (refocus: boolean) => {
    useUiStore.getState().setCopyModeSessionId(null);
    if (refocus) focusActiveTerminal();
  };
  const closeSearch = () => {
    useUiStore.getState().setSearchSessionId(null);
    // 從複製模式開的搜尋，關閉後由它接回焦點與游標。
    if (!copyMode) focusActiveTerminal();
  };

  // 回捲行數變更：自成一個 effect。改 scrollback 不影響 cell 尺寸,不需要
  // 字型那條路徑的 clearTextureAtlas()/fit()/refresh() 重繪成本。
  const scrollback = useSettingsStore((s) => s.scrollback);
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.scrollback = scrollback;
  }, [scrollback]);

  // 字型/游標設定變更：套用到已存在的 term，並重新 fit（字型大小會改變 cell 尺寸）。
  const fontFamily = useSettingsStore((s) => s.fontFamily);
  const fontSize = useSettingsStore((s) => s.fontSize);
  const cursorStyle = useSettingsStore((s) => s.cursorStyle);
  const cursorBlink = useSettingsStore((s) => s.cursorBlink);
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term) return;
    term.options.fontFamily = withSymbolsFallback(fontFamily);
    term.options.fontSize = fontSize;
    term.options.cursorStyle = cursorStyle;
    term.options.cursorBlink = cursorBlink;
    repaintAfterFontChange(term, fit);
  }, [fontFamily, fontSize, cursorStyle, cursorBlink]);

  // 版面（single/grid、顯示與否）由外層 pane 控制；這裡只填滿容器。
  // 搜尋列是 containerRef 的 sibling:xterm 會把自己掛進 containerRef,
  // 放進去會落在 .xterm 內而讓 Ctrl+A 被判成終端機輸入(見 keyTarget.ts)。
  return (
    <div className="terminal-pane">
      <div className="terminal-host" ref={containerRef} />
      {utilityError && (
        <div className="terminal-launch-error" role="alert">
          <div>{translate(utilityError.detail ? "terminal.lazygitSpawnFailed" : "terminal.lazygitNotFound")}</div>
          {utilityError.detail && <div>{utilityError.detail}</div>}
        </div>
      )}
      {searchOpen && (
        <TerminalSearchBar search={searchAddon} onClose={closeSearch} />
      )}
      {copyMode && <TerminalCopyMode id={id} termRef={termRef} onClose={closeCopyMode} />}
    </div>
  );
}

// The comparator ignores the callback props on purpose: they are read through
// cbRef (refreshed on every actual render), and the parent Pane's callbacks
// capture only the stable session id — so a skipped render can never leave a
// stale callback behind, while parent re-renders with fresh closures no
// longer cascade into every mounted terminal. streamEnabled is also read via
// a ref on the event path, but it MUST participate here: skipping the render
// would leave streamEnabledRef stale and stream extraction permanently off.
export const Terminal = memo(
  TerminalImpl,
  (prev, next) =>
    prev.id === next.id &&
    prev.focused === next.focused &&
    prev.visible === next.visible &&
    prev.cwd === next.cwd &&
    prev.shell === next.shell &&
    prev.program === next.program &&
    prev.plain === next.plain &&
    prev.launchCommand === next.launchCommand &&
    prev.streamEnabled === next.streamEnabled,
  // env 刻意不比：它只在 spawn 當下經 envRef 讀取，而 session 的 env 建立後就
  // 不再變。比對它（新物件 identity）只會讓每次 render 都重繪，換不到任何東西。
);
