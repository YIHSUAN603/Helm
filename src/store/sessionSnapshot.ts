// 冷還原（cold restore）的協調層：把 session 清單 + 分割佈局寫成磁碟快照，
// 啟動時讀回來重建 pane。
//
// 這裡還原佈局、cwd、標題與 agent 身分，並且每個 pane 直接開新 shell（開啟
// 「還原畫面」時，上次的畫面先重播進回捲區）。關閉當下仍在跑 agent 的 pane，
// 會以 CLI 自己的接續指令（例如 `claude --resume <id>`）回到原本的對話 ——
// 行程本身不會被「復活」，接續的是 agent 的對話紀錄。
//
// 純粹的部分（格式、驗證、不變量修復）全在 sessionSnapshotSchema.ts，本檔只
// 負責 I/O、store 讀寫與寫檔時機。
import { useSessionStore, type Session } from "./sessions";
import { currentSpawnedBy, restoreSpawnedBy } from "../ctl/runtime";
import { useLayoutStore } from "./layout";
import { useSettingsStore } from "./settings";
import { useWorkspaceStore } from "./workspaces";
import { useFolderStatusStore } from "./folderStatus";
import { useUiStore } from "./ui";
import {
  normalizeSnapshot,
  projectSnapshot,
  reconcileSnapshot,
  sessionsPersistEqual,
  toArchivedSession,
  type SnapshotArchivedSession,
  type SnapshotSession,
} from "./sessionSnapshotSchema";
import { readAppFile, writeAppFile, SNAPSHOT_FILE } from "../ipc/appStore";
import { telegramStatus } from "../ipc/telegram";
import { TELEGRAM_OFF, usePhoneStatus } from "../phone/status";
import { getProfile, listLaunchers } from "../agents/registry";
import { EMPTY_CONVERSATION, matchesAcpLauncher } from "../acp/conversation";
import { recoverAcpRecipeEnv } from "../acp/launch";
import { resolveResumePlan } from "../agents/resume";
import { markResumeAttempt } from "./resumeState";
import { getVersion } from "@tauri-apps/api/app";

/** trailing debounce：使用者停手 800ms 才寫。 */
const DEBOUNCE_MS = 800;
/** 硬上限：持續變動（例如一直改標題）時最多 5s 一定寫一次。 */
const HARD_CAP_MS = 5_000;

/**
 * 本次啟動是否允許寫檔。讀 manifest 回 { ok:false } 就整場關閉 —— 一次暫時性
 * 的讀取失敗若被當成「沒有快照」，接著就會用一份空快照蓋掉好的檔案。
 * 純瀏覽器 `npm run dev` 每個 invoke 都 reject，所以那裡的行為與沒有持久化的
 * 舊版完全相同（開一個新 session、不寫檔）。
 */
let persistEnabled = true;
/** startSessionPersistence 是否跑過。flushSnapshot 靠它擋掉 bootstrap 完成前的
 *  blur —— 那時 store 還是空的，寫出去等於把好檔案清空。 */
let started = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
/** 這一輪 dirty 的起點（0 = 不 dirty），用來套 HARD_CAP_MS。 */
let dirtySince = 0;
/** 診斷用：寫檔時記下 app 版本。取不到就不寫這個欄位。 */
let appVersion: string | undefined;
// 定時寫檔、失焦和退出可能接連觸發。依擷取順序寫入，避免舊狀態覆蓋新狀態。
let pendingWrite = Promise.resolve();
/**
 * sessionId → 上次的啟動指令。還原時刻意不寫回 Session.launchCommand（見
 * schema 的 lastLaunchCommand），所以得在這裡接住，否則重開兩次就遺失。
 */
let carriedLaunchCommands: Record<string, string> = {};

/** 立刻序列化並寫檔。內部用（不看 started，還原後的自癒寫入要能繞過它）。 */
async function writeSnapshotNow(): Promise<void> {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  dirtySince = 0;
  if (!persistEnabled) return;
  const { sessions, activeId, emptyWorkspaceId, archived } = useSessionStore.getState();
  const { trees, zoomedId } = useLayoutStore.getState();
  const snap = projectSnapshot({
    sessions,
    pairedUserId: usePhoneStatus.getState().status.paired?.id,
    // new／split 建立 session 後同步呼叫 recordSpawn，排程寫檔時才取值就能一起存。
    spawnedBy: currentSpawnedBy(),
    archived,
    trees,
    activeId,
    emptyWorkspaceId,
    zoomedId,
    sidebarHidden: useUiStore.getState().sidebarHidden,
    savedAt: Date.now(),
    appVersion,
    carriedLaunchCommands,
  });
  const contents = JSON.stringify(snap);
  pendingWrite = pendingWrite.then(async () => {
    await writeAppFile(SNAPSHOT_FILE, contents);
  });
  await pendingWrite;
}

/**
 * 排一次寫檔。絕不在 store 的 setter 內同步序列化/寫檔 —— 那些 setter 跑在 PTY
 * 輸出頻率上；這裡只碰兩個 timer 變數。
 */
function scheduleWrite(): void {
  if (!persistEnabled) return;
  const now = Date.now();
  if (dirtySince === 0) dirtySince = now;
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  const wait = Math.max(0, Math.min(DEBOUNCE_MS, dirtySince + HARD_CAP_MS - now));
  debounceTimer = setTimeout(() => {
    void writeSnapshotNow();
  }, wait);
}

/**
 * 關閉當下 agent 還在跑的 pane → 還原後要送的接續指令；其他情況 undefined。
 * 指令放進 Session.launchCommand，交給 Terminal 在新 PTY 建好後送出 —— 那條
 * 路徑本來就會在 cwd 不存在時跳過（避免接到錯的 repo 的對話）。
 */
function autoResumeCommand(s: SnapshotSession): string | undefined {
  if (!s.agentRunning || !s.agentId) return undefined;
  const plan = resolveResumePlan(getProfile(s.agentId), s.agentSessionIds, s.lastLaunchCommand);
  if (!plan) return undefined;
  // 登記嘗試，讓接續失敗（例如對話已被刪除）時照常走 resume 的失敗偵測。
  markResumeAttempt(s.id, plan.agentSessionId, Date.now());
  return plan.command;
}

/**
 * 快照裡的一筆 → 執行期 Session。差異就是那條分層原則的全部內容。
 * `launchCommand` 由呼叫端決定（還原走 autoResumeCommand，封存的接續走
 * sessionFromArchived），兩者都只會是 CLI 自己的接續指令。
 */
function toSession(s: SnapshotSession, launchCommand: string | undefined): Session {
  const acp = s.acp;
  const originalLauncher = acp && !s.acpConversation && !s.env
    ? listLaunchers().find((launcher) => matchesAcpLauncher(launcher, undefined, acp, s.agentId))
    : undefined;
  const env = s.env ?? (acp && originalLauncher ? recoverAcpRecipeEnv(acp, originalLauncher) : undefined);
  return {
    id: s.id, // 絕不重新產生：它同時是 PTY key、HELM_SESSION_ID 與 hook 路由 key
    title: s.title,
    status: s.kind === "acp" ? "idle" : s.status,
    kind: s.kind,
    acp: acp && s.env ? { ...acp, env: { ...s.env, ...acp.env } } : acp,
    acpConversation: s.acpConversation ?? (acp ? EMPTY_CONVERSATION : undefined),
    createdAt: s.createdAt,
    workspaceId: s.workspaceId,
    cwd: s.cwd,
    // env 直接寫回（不同於 launchCommand）：環境變數是被動的，重建 PTY 時本來
    // 就該和原本一樣，寫回去不會自己執行任何東西。
    env,
    titleLocked: s.titleLocked,
    agentId: s.agentId,
    agentLabel: s.agentLabel,
    agentSessionIds: s.agentSessionIds,
    transcriptPath: s.transcriptPath,
    goal: s.goal,
    tasks: s.tasks,
    note: s.note,
    worktreeBranch: s.worktreeBranch,
    briefPinned: s.briefPinned,
    pinned: s.pinned,
    phoneAccess: s.phoneAccess,
    // 只還原開關與高度：抽屜原本是開的，掛載時就開一條全新的 shell。
    acpDrawer: s.acpDrawer,
    launchCommand,
    // 接續中的 pane 先視為 agent 仍在跑：在偵測到 agent 之前又關掉 Helm 時，
    // 下次啟動仍會接續。接續失敗或 agent 結束時照常被清掉。
    agentRunning: launchCommand !== undefined ? true : undefined,
    restored: true,
  };
}

/**
 * 讀快照並重建 sessions + layout。回傳是否真的還原了 —— false 代表沒有快照、
 * 讀取失敗，或使用者關掉了還原設定，呼叫端就走原本的 newSession()。
 */
export async function restoreFromSnapshot(): Promise<boolean> {
  // 先讀，再看設定：這一次讀取同時也是「狀態檔到底能不能用」的探測，關掉還原
  // 的人仍然會持續寫檔，之後把設定打開就能立刻用上最新狀態。
  const read = await readAppFile(SNAPSHOT_FILE);
  if (!read.ok) {
    persistEnabled = false;
    return false;
  }
  if (read.text === null) return false;

  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return false;
  }
  const snap = normalizeSnapshot(raw);
  if (!snap) return false;

  let pairedUserId: number | undefined;
  if (snap.phoneAccessOwnerId !== undefined && useSettingsStore.getState().restoreSessions) {
    // 啟動時 startPhoneStatus 可能還沒讀完。直接向 Rust 核對，只有初始狀態才補上
    // 查詢結果，讓下方的自癒寫檔也能取得帳號，且不覆蓋查詢期間收到的事件。
    try {
      const status = await telegramStatus();
      // 離線時仍有本機配對資料，連線錯誤不代表已解除配對。
      if (status.paired?.id === snap.phoneAccessOwnerId) {
        const phone = usePhoneStatus.getState();
        if (phone.status === TELEGRAM_OFF) phone.setStatus(status);
        pairedUserId = usePhoneStatus.getState().status.paired?.id;
      }
    } catch {
      // 查不到配對時只捨棄手機權限，其他欄位照常還原。
    }
  }

  const workspaceIds = useWorkspaceStore.getState().workspaces.map((w) => w.id);
  const { sessions, activeId, emptyWorkspaceId, groups, zoomedId, sidebarHidden, repairs, archived, spawnedBy } =
    reconcileSnapshot(snap, workspaceIds, pairedUserId);
  // 封存清單不受「還原 session」設定與「有沒有 pane 可還原」影響：它是使用者
  // 明確留下來的資料，這裡不載入，下一次寫檔就會把它從檔案裡蓋掉。
  useSessionStore.getState().setArchived(archived);
  if (!useSettingsStore.getState().restoreSessions) return false;
  if (sessions.length === 0 && emptyWorkspaceId === null) return false;
  if (repairs.length > 0) {
    console.warn(`[helm] ${SNAPSHOT_FILE} repaired on restore:`, repairs);
  }

  carriedLaunchCommands = {};
  const restored = sessions.map((s) => {
    if (s.lastLaunchCommand) carriedLaunchCommands[s.id] = s.lastLaunchCommand;
    return toSession(s, s.kind === "acp" ? undefined : autoResumeCommand(s));
  });

  // 先擺好版面再放 session：反過來會有一個 frame 是「pane 都在但幾何還沒到」。
  useUiStore.getState().setSidebarHidden(sidebarHidden);
  useLayoutStore.getState().restoreTrees(groups, zoomedId);
  restoreSpawnedBy(spawnedBy);
  useSessionStore.getState().restoreSessions({ sessions: restored, activeId, emptyWorkspaceId });

  // 上次的資料夾可能已經不在（磁碟未掛載、專案搬走）。fire-and-forget，只驅動
  // 側欄把路徑劃掉；Terminal.tsx 自己會落回 $HOME。
  const probed = new Set<string>();
  const folderStatus = useFolderStatusStore.getState();
  for (const s of restored) {
    if (!s.cwd || probed.has(s.cwd)) continue;
    probed.add(s.cwd);
    folderStatus.probe(s.cwd);
  }

  // 立刻把「修復後」的狀態寫回去，損壞的檔案因此會自癒，而不是每次啟動都重跑
  // 同一批修復。
  void writeSnapshotNow();
  return true;
}

/** 開始監聽 store 變化並定期寫出（debounce；絕不在 setter 內同步寫）。 */
export function startSessionPersistence(): void {
  if (started) return;
  started = true;
  void getVersion()
    .then((v) => {
      appVersion = v;
    })
    .catch(() => {});

  useSessionStore.subscribe((s, prev) => {
    // 只比持久化欄位：cost/token/changedFiles/agentState 每秒都在動，算進去就
    // 等於把寫檔掛在 PTY 輸出頻率上。
    if (
      s.activeId === prev.activeId &&
      s.emptyWorkspaceId === prev.emptyWorkspaceId &&
      s.archived === prev.archived &&
      sessionsPersistEqual(s.sessions, prev.sessions)
    ) return;
    scheduleWrite();
  });
  useLayoutStore.subscribe((s, prev) => {
    // trees 只在 commit / drop / restoreTrees 被整個換掉，參照比較就是精準判定。
    if (s.trees === prev.trees && s.zoomedId === prev.zoomedId) return;
    scheduleWrite();
  });
  useUiStore.subscribe((s, prev) => {
    if (s.sidebarHidden !== prev.sidebarHidden) scheduleWrite();
  });

  // 冷啟動出來的那個新 session 也要進檔案，否則「開了就關」的一輪什麼都沒存。
  scheduleWrite();
}

/**
 * 執行期 session → 封存紀錄。carried 指令在這個模組裡，所以由這裡組；規則同
 * 快照（toArchivedSession → projectSession）。
 */
export function archiveRecordFor(session: Session, now: number): SnapshotArchivedSession {
  return toArchivedSession(session, carriedLaunchCommands[session.id], now);
}

/**
 * 封存紀錄 → 要接續的全新 Session（新 id、新 PTY）。與自動接續同一條路：
 * - 有 agent 身分時以 resolveResumePlan 組出 CLI 自己的接續指令，登記
 *   markResumeAttempt，指令放進 launchCommand 交給 Terminal 在 spawn 後送出
 *   —— cwd 不存在時那條路徑本來就會跳過指令。
 * - 沒有 agent 身分（或組不出指令）時只開 shell。
 * - ACP 不送指令；restored 讓 AcpView 顯示「Start agent」，和還原的 ACP 窗格一樣。
 * 原始啟動指令接進 carriedLaunchCommands，所以下一份快照的 lastLaunchCommand
 * 仍是原始指令，而不是這次合成的接續指令。
 */
export function sessionFromArchived(
  entry: SnapshotArchivedSession,
  id: string,
  workspaceId: string,
): Session {
  const plan = entry.kind !== "acp" && entry.agentId
    ? resolveResumePlan(getProfile(entry.agentId), entry.agentSessionIds, entry.lastLaunchCommand)
    : null;
  if (plan) markResumeAttempt(id, plan.agentSessionId, Date.now());
  if (entry.lastLaunchCommand) carriedLaunchCommands[id] = entry.lastLaunchCommand;
  const { archivedAt: _archivedAt, ...base } = entry;
  return toSession({ ...base, id, workspaceId, status: "idle" }, plan?.command);
}

/** 立刻寫出一次（關窗前、失焦時）。 */
export async function flushSnapshot(): Promise<void> {
  if (!started) return;
  await writeSnapshotNow();
}
