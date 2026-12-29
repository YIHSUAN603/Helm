// 提醒事件的送出路徑：通知中心（永遠記錄）＋ 桌面通知（經統一 gating）。
//
// 為什麼獨立成一個模組：這段邏輯有兩個呼叫端 —— sessions.ts 的狀態轉移事件，以及
// resumeState.ts 的接續失敗。原本後者把整段（含 gating 環境的組裝）複製了一份，
// 因為 sessions.ts 沒有把它 export 出來。複製品最貴的地方不是那幾行，而是「聚焦
// 抑制與去重的規則從此有兩份定義」。
//
// 刻意只 type-only import Session：呼叫端自己把 sessions/activeId 當 scope 傳進來，
// 本模組因此不 import sessions store，也就不會與它形成 import 循環。
import { visibleSessionIdsNow } from "./layout";
import { NOTIFY_TOGGLE_KEYS } from "./notificationCenter";
import { useNotificationsStore } from "./notifications";
import {
  shouldDesktopNotify,
  shouldPlayAlertSound,
  type DesktopNotifyContext,
} from "./notificationRouter";
import { useSettingsStore } from "./settings";
import { resolveFocusedWorkspace } from "./workspaceGroups";
import { useWorkspaceStore } from "./workspaces";
import type { NotifyKind } from "./notificationCenter";
import type { Session } from "./sessions";
import { notify } from "../ipc/notify";
import { playSound } from "../sound/player";
import { isSoundKind } from "../sound/soundChoice";
import { t } from "../i18n";

/** gating 需要的全域環境；由呼叫端從 session store 讀出來傳進來。 */
export interface AlertScope {
  // 非 readonly：resolveFocusedWorkspace 的既有簽名收的是可變陣列。
  sessions: Session[];
  activeId: string | null;
  emptyWorkspaceId?: string | null;
}

/** 桌面通知 gating 所需的環境：類型開關（settings）+ 視窗焦點 + workspace/pane 歸屬。 */
export function desktopNotifyContext(
  sess: Session,
  kind: NotifyKind,
  scope: AlertScope,
): DesktopNotifyContext {
  const st = useSettingsStore.getState();
  const toggle = NOTIFY_TOGGLE_KEYS[kind];
  const perKind = toggle !== null && st[toggle]; // null = 永不發（helm-ctl 稽核）
  // 畫面上的 pane = active 的分割群組成員（zoom 時只剩 active）；未分組時只有
  // active 自己。與 done 已讀判斷共用 visibleSessionIds 這一個定義。
  const visibleIds = visibleSessionIdsNow(scope.activeId);
  return {
    enabled: st.notificationsEnabled && perKind,
    windowFocused: document.hasFocus(),
    inFocusedWorkspace:
      sess.workspaceId === resolveFocusedWorkspace(
        scope.sessions,
        scope.activeId,
        scope.emptyWorkspaceId,
        useWorkspaceStore.getState().workspaces[0].id,
      ),
    paneVisible: visibleIds.includes(sess.id),
    notifyHiddenPanes: st.notifyHiddenPanes,
  };
}

/**
 * 音效的 gating 環境：焦點／歸屬欄位與桌面通知同一份，只有 enabled 不同 ——
 * 音效有自己的總開關，且該類型必須選了音色（選「關閉」等於沒開）。
 */
export function soundContext(sess: Session, kind: NotifyKind, scope: AlertScope): DesktopNotifyContext {
  const st = useSettingsStore.getState();
  const base = desktopNotifyContext(sess, kind, scope);
  const choice = isSoundKind(kind) ? st.soundChoices[kind] : undefined;
  return { ...base, enabled: st.soundEnabled && choice !== undefined && choice.type !== "off" };
}

/**
 * 依設定播放該事件的音效（經 shouldPlayAlertSound 同一套聚焦抑制與去重）。
 * 音效失敗（檔案不見了、被瀏覽器擋自動播放）不能影響通知流程，一律吞掉。
 */
export function maybePlayAlertSound(
  sess: Session,
  kind: NotifyKind,
  dedupe: string,
  scope: AlertScope,
): void {
  if (!isSoundKind(kind)) return;
  const ctx = soundContext(sess, kind, scope);
  if (!shouldPlayAlertSound(sess.id, kind, dedupe, ctx, Date.now())) return;
  const st = useSettingsStore.getState();
  playSound(st.soundChoices[kind], st.soundVolume).catch(() => {});
}

export interface AlertText {
  /** 進通知中心的內文（undefined = 只用 i18n 標題呈現）。 */
  center?: string;
  /** 非同步問題會保留未讀狀態，但無須等 session 離開 waiting 才結案。 */
  resolved?: boolean;
  /**
   * 去重比較用的內容。瞬時事件（done / error / interrupted / stalled）傳 ""，
   * 讓「同一類事件在冷卻期內只響一次」；提示類傳提示文字，換了內容就該再響。
   */
  dedupe: string;
  /** 桌面通知的本文。 */
  body: string;
}

type AlertListener = (sess: Session, kind: NotifyKind, text: string | undefined) => void;
const alertListeners = new Set<AlertListener>();

/** 手機出口（phone/bridge.ts）訂閱：在焦點與類型開關的判斷之前收到每一個事件。 */
export function onAlert(listener: AlertListener): void {
  alertListeners.add(listener);
}

/**
 * 一次事件 → 三個出口。通知中心永遠記錄（重複入列由 pushNotification 收斂），
 * 桌面通知只走 shouldDesktopNotify 這一道閘門，手機由 onAlert 的訂閱者自行判斷。
 */
export function routeAlert(
  sess: Session,
  kind: NotifyKind,
  text: AlertText,
  scope: AlertScope,
): void {
  useNotificationsStore.getState().push({
    kind,
    sessionId: sess.id,
    sessionTitle: sess.title,
    agentLabel: sess.agentLabel,
    text: text.center,
    resolved: text.resolved,
  });
  for (const listener of alertListeners) {
    try {
      listener(sess, kind, text.center);
    } catch (e) {
      console.error("[helm] alert listener failed:", e);
    }
  }
  maybePlayAlertSound(sess, kind, text.dedupe, scope);
  const ctx = desktopNotifyContext(sess, kind, scope);
  if (!shouldDesktopNotify(sess.id, kind, text.dedupe, ctx, Date.now())) return;
  notify(sess.id, t(`notify.${kind}`, { label: sess.agentLabel ?? "Agent" }), text.body);
}
