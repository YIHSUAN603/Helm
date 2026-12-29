import { homeDir, isAbsolute, resolve } from "@tauri-apps/api/path";
import { acpKill, acpSpawn, acpStderr, acpWrite } from "../ipc/acp";
import { routeAlert } from "../store/alertRoute";
import { clearNotifyDedupe } from "../store/notificationRouter";
import { clearStaleBusy, markPtyOutput } from "../store/staleBusy";
import type { PromptSelection } from "../store/promptNotifications";
import { getAcpWorkspaceMcp, listLaunchers } from "../agents/registry";
import type { AcpLaunchSpec, AgentLauncher } from "../agents/types";
import { useSessionStore, type Session } from "../store/sessions";
import { useSettingsStore } from "../store/settings";
import { isAcpAutoApprove, useAcpAutoApprove } from "../store/acpAutoApprove";
import { useNotificationsStore } from "../store/notifications";
import { t } from "../i18n";
import { pickAutoApproveOption } from "./autoApprove";
import type { TurnStats } from "./turnStats";
import { AcpClient, AcpRequestError, type PermissionContext } from "./client";
import {
  acpHandoffContext, acpLauncherKey, archiveAcpEntries, attributeAcpEntries, EMPTY_CONVERSATION,
  matchesAcpLauncher, placeReplayedSubagents, restoreAcpHistory, saveAcpHistory, reconcileAcpReplay, updateAcpPeer,
} from "./conversation";
import { createAcpLaunch } from "./launch";
import type { ElicitationRequest, ElicitationResponse } from "./elicitation";
import { elicitationPrompt, ElicitationQueue, type ElicitationView, type OpenedElicitation } from "./elicitationQueue";
import { selectWorkspaceMcp, type AcpMcpServer } from "./mcp";
import {
  nextRecentModel, parseRecentModels, pushRecent, queueReleaseAfterTurn, type QueueHoldReason, type ShellRun, type TurnOutcome,
} from "./composer";
import { attachmentNames, imageBlock, promptTooLarge, type AcpImage } from "./images";
import type { RecalledPrompt } from "./promptHistory";
import { isAcpClearCommand, isAcpSlashCommand, type AcpFileLink } from "./promptInput";
import { AcpHistoryMissing, AcpStartupTimeout, classifyAcpStartupFailure, isAcpSessionMissing, type AcpStartupFailure } from "./startup";
import { droppedOldest, supportsSessionHistory, type AcpSessionPage } from "./sessionList";
import { cleanAcpText, truncateDisplayText } from "./decode";
import { applyTerminalUpdate, dropPaneTerminals, paneTerminals, TerminalOutputStore } from "./terminalOutput";
import { dropTraffic, recordTraffic } from "./traffic";
import { deriveAcpAgentState, initialTurnState, reduceTurn, shouldMarkInterrupted, type TurnEvent } from "./stateMap";
import {
  appendShellEntry, appendUserPrompt, applyUpdate, changedFilesFromTool, contextLeftPercent, createTranscript, findTool,
  finishShellEntry, hasSubagentCard, lastAgentReply, planToTasks, settleCompactions, TRANSCRIPT_ENTRY_CAP, usdCost, type ShellEntry, type Transcript,
} from "./transcript";
import { pushSessionNotice, type SessionNotice } from "./notices";
import { resolveToolPaths, SubagentTracker, subagentTitle, withSubagentTools, type SubagentTree } from "./subagents";
import { acpOffer, type AcpOffer } from "../phone/acpOffer";
import type { WaitingTool } from "./workers";
import type {
  AgentAuthMethod, ConfigOption, ContentBlock, PermissionOption, PermissionOutcome, PermissionRequest, PromptSuggestion, SessionUpdate,
} from "./types";

interface AcpNotice {
  key: string;
  detail?: string;
  hint?: string;
}

interface PermissionView {
  /** 這個請求對應的工具呼叫；對話紀錄的工具分組用它判斷哪一組正在等審批。 */
  toolCallId: string;
  /** 提出請求的子 agent；主 session 自己的請求沒有。toolCallId 只在它所屬的 session 內唯一。 */
  childId?: string;
  from?: string;
  title: string;
  summary: string;
  details: string;
  /** details 就是請求本身帶來的完整 rawInput：沒有缺少、清掉字元或截斷。 */
  complete: boolean;
  locations: readonly string[];
  options: readonly PermissionOption[];
}

/** 一則提示自己的回合；排隊的提示要到真正送出才會 started。exited：轉接器結束或窗格關閉。 */
export type AcpTurnEvent = { type: "started" } | { type: "ended"; outcome: "done" | "cancelled" | "error" | "exited" };

/** 一則要送給 agent 的訊息（輸入框整理好的內容）。 */
export interface AcpPromptPayload {
  text: string;
  files: readonly AcpFileLink[];
  /** 送在文字之後、檔案之前的額外內容：`@path#行範圍` 的內容與 `!` shell 結果。 */
  context: readonly ContentBlock[];
  /** 對話紀錄裡代表 context 的標籤（例如 `src/a.ts#20-45`、`$ npm test`）。 */
  labels: readonly string[];
  /**
   * 輸入框原本的附件（選擇器加的檔案、shell 結果的原始資料）。runtime 不使用，只讓「放回草稿」
   * 能還原成 chip；`@path` 提及與行範圍仍在 text 裡，重新送出時會再解析。
   */
  restore?: { files: readonly AcpFileLink[]; shellRuns: readonly ShellRun[] };
  /** 貼上的圖片；送在所有其他區塊之後。 */
  images?: readonly AcpImage[];
  /** 追蹤這則提示自己的回合（手機對話用）；排隊期間也用它辨認是哪一則。 */
  onTurn?: (event: AcpTurnEvent) => void;
}

/**
 * 執行中按 Enter 排隊的訊息（只有一格，再排一次會取代）。`interject` 是 Ctrl+Enter
 * 插話：已要求取消本輪，取消完成後立刻送出。只存在記憶體，不持久化。
 */
export interface QueuedPrompt extends AcpPromptPayload {
  interject: boolean;
  /**
   * 保留、不自動送出：本輪被取消或失敗（見 queueReleaseAfterTurn），或送出失敗。
   * 任何自動 flush 路徑都不送 held 的訊息，只能由使用者按「送出」或「放回草稿」。
   */
  held?: true;
  heldReason?: QueueHoldReason;
}

interface AcpViewState {
  phase: "idle" | "starting" | "ready" | "exited";
  busy: boolean;
  /** 回合已結束，但 agent 還在等 worker 或自己接著做；不影響送出（busy 才會）。 */
  working?: boolean;
  queued?: QueuedPrompt;
  /** 轉接器的 promptCapabilities.embeddedContext：可以直接送 embedded resource。 */
  embeddedContext?: boolean;
  /** 轉接器的 promptCapabilities.image：可以送圖片。 */
  imagePrompt?: boolean;
  /** 轉接器能列出並接續既有對話（sessionCapabilities.list，加上 loadSession 或 resume）。 */
  sessionHistory?: boolean;
  /** 接續時先前內容不完整：重播超過 TRANSCRIPT_ENTRY_CAP，或轉接器沒有重播。 */
  replayGap?: "truncated" | "missing";
  canRetry?: boolean;
  canSwitchBack?: boolean;
  connection?: "new" | "reconnected" | "replaced";
  startupFailure?: AcpStartupFailure;
  configPending?: boolean;
  configError?: string;
  turnStartedAt?: number;
  /** 上一輪轉接器回報的輸出 token 數與耗時；沒回報就沒有（不估算）。新的一輪開始時清掉。 */
  lastTurnStats?: TurnStats;
  transcript: Transcript;
  notices: readonly AcpNotice[];
  cwd?: string;
  permission?: PermissionView;
  /** agent 的提問，依收到的順序；不是審批，只能由使用者在 pane 裡作答。 */
  elicitations?: readonly ElicitationView[];
  openedUrls?: readonly OpenedElicitation[];
  subagents?: SubagentTree;
  /** agent 的即時通知，和上面 Helm 自己的 notices 不同：不屬於對話，使用者可以關閉。 */
  sessionNotices?: readonly SessionNotice[];
  /** 所有等待核准的工具；畫面一次只問一個，worker 列要知道每個在等的 subagent。 */
  waitingTools?: readonly WaitingTool[];
  /** 已取消、等著放回輸入框的提示；由 takeAcpRestore 取用。 */
  restore?: RecalledPrompt;
  suggestions?: readonly PromptSuggestion[];
}

interface PendingPermission {
  promptId: string;
  rpcId: PermissionContext["id"];
  sessionId: string;
  tool: WaitingTool;
  rawInput: unknown;
  /** 手機能不能回答，以及能選哪些選項。 */
  offer: AcpOffer;
  view: PermissionView;
  finish: (outcome: PermissionOutcome) => void;
}

interface PreviousAgent {
  key: string;
  launcher: AgentLauncher;
  launch: AcpLaunchSpec;
}

interface Controller {
  id: string;
  client: AcpClient;
  view: AcpViewState;
  turn: typeof initialTurnState;
  permissions: PendingPermission[];
  spawning?: Promise<void>;
  cleanup?: Promise<void>;
  closing?: boolean;
  sessionId?: string;
  /** `historical`：session/load 回應之前，子 agent 的狀態與能力只是歷史。 */
  replay?: { sessionId: string; transcript: Transcript; historical: boolean; truncated?: boolean; terminals: TerminalOutputStore };
  subagents: SubagentTracker;
  setupUpdates: { sessionId: string; update: SessionUpdate }[];
  key: string;
  agent: string;
  revision: number;
  seenRevision: number;
  localRevision: number;
  previousAgent?: PreviousAgent;
  /** 本輪送出的提示原文；對話紀錄裡的版本經過清理與截短。 */
  sent?: RecalledPrompt & { cancelRequested?: boolean };
  /** 這條連線在 initialize 時使用的設定值；連線中途改設定不影響它。 */
  promptSuggestions?: boolean;
  authMethods?: readonly AgentAuthMethod[];
  loginMethodId?: string;
  loginInProgress?: boolean;
  /** MCP servers the adapter accepted at setup; /clear passes the same set to the fresh session. */
  mcpServers?: readonly AcpMcpServer[];
  /** Set while /clear waits for session/new, so the new session's early updates are buffered. */
  clearing?: boolean;
  embeddedContext?: boolean;
  imagePrompt?: boolean;
  sessionHistory?: boolean;
  quotaStatus?: boolean;
  /** 本輪被要求取消（cancelAcpTurn 設定、prompt-sent 重設）：有些 adapter 取消後仍回 end_turn。 */
  cancelRequested?: boolean;
  elicitations: ElicitationQueue;
  /** 目前寫進 session store 的提問；換掉或答完時要先清掉 waiting。 */
  shownQuestion?: ElicitationView;
  /** 這個 pane 進行中的 `helm-ctl wait` 數。 */
  waits: number;
  /** 回合結束後才開始、還沒完成的工具。 */
  lateTools: Set<string>;
  /** 回合結束後最近一次活動的倒數；到期才算真的完成。 */
  quietTimer?: ReturnType<typeof setTimeout>;
  /** 啟動期間有效：使用者回答提問後重新計算啟動逾時。 */
  extendStartup?: (minimumMs: number) => void;
}

const blank: AcpViewState = { phase: "idle", busy: false, transcript: createTranscript(), notices: [] };
const controllers = new Map<string, Controller>();
const listeners = new Map<string, Set<() => void>>();
/**
 * 從歷史清單開啟、還沒接上過的 Helm session → 必須接上的 ACP sessionId。這時對話不存在就失敗，
 * 不像還原那樣改開新對話（標題是舊對話的，使用者會以為接上了）。接上一次後移除。
 */
const requiredReconnects = new Map<string, string>();
const CANCELLED = { outcome: "cancelled" } as const;
const STARTUP_TIMEOUT_MS = 30_000;
const REGISTRY_STARTUP_TIMEOUT_MS = 120_000;
const AUTHENTICATION_TIMEOUT_MS = 5 * 60_000;
/** shortcut: ACP v1 不通知自主回合的結束，只能以安靜多久判斷；協定提供 session 狀態後改用它。 */
const LATE_QUIET_MS = 15_000;
const MAX_PENDING_PERMISSIONS = 64;
const PERMISSION_DETAILS_MAX = 16_000;

export function getAcpView(id: string): AcpViewState {
  return controllers.get(id)?.view ?? blank;
}

export function subscribeAcp(id: string, listener: () => void): () => void {
  const group = listeners.get(id) ?? new Set();
  group.add(listener);
  listeners.set(id, group);
  return () => {
    group.delete(listener);
    if (group.size === 0) listeners.delete(id);
  };
}

function publish(controller: Controller, patch: Partial<AcpViewState>): void {
  controller.view = { ...controller.view, ...patch };
  listeners.get(controller.id)?.forEach((listener) => listener());
}

function notice(controller: Controller, entry: AcpNotice): void {
  publish(controller, { notices: [...controller.view.notices.slice(-9), entry] });
}

/**
 * 停滯偵測的心跳（ACP 版的 markPtyOutput）。只在回合進行中記錄；等使用者審批或回答提問時不記，
 * 那段沉默不是 agent 卡住。串流時每則更新都會呼叫：markPtyOutput 只是一次 Map.set，
 * clearStalled 在沒有停滯時直接返回，不更新 store。
 */
function beatAcp(controller: Controller): void {
  if (controller.closing || !controller.view.busy || controller.permissions.length ||
      controller.elicitations.blocking) return;
  markPtyOutput(controller.id, Date.now());
  useSessionStore.getState().clearStalled(controller.id);
}

/** 停止倒數並撤掉停滯標記：回合結束、等待審批或回答、行程結束、關閉。 */
function stopAcpHeartbeat(id: string): void {
  clearStaleBusy(id);
  useSessionStore.getState().clearStalled(id);
}

/** 只看正常結束的回合：取消與錯誤要照實顯示，不能被背景的等待蓋掉。 */
function isWorking({ turn, waits, lateTools, quietTimer }: Controller): boolean {
  return turn.phase === "done" && (waits > 0 || lateTools.size > 0 || quietTimer !== undefined);
}

function restartQuietTimer(controller: Controller): void {
  clearTimeout(controller.quietTimer);
  controller.quietTimer = setTimeout(() => {
    controller.quietTimer = undefined;
    if (controllers.get(controller.id) === controller && controller.view.phase === "ready") syncTurn(controller);
  }, LATE_QUIET_MS);
}

/**
 * 回合結束後 agent 自己接著做（例如背景的 `helm-ctl wait` 結束後）。工具更新只認這段期間
 * 開始的工具：上一輪背景指令的後續更新不是新的工作。
 */
function noteLateActivity(controller: Controller, update: SessionUpdate): void {
  if (controller.turn.phase !== "done") return;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
      break;
    case "tool_call":
    case "tool_call_update":
      if (update.sessionUpdate === "tool_call_update" && !controller.lateTools.has(update.toolCallId)) return;
      if (update.status === "completed" || update.status === "failed") controller.lateTools.delete(update.toolCallId);
      else controller.lateTools.add(update.toolCallId);
      break;
    default:
      return;
  }
  restartQuietTimer(controller);
  if (!controller.view.working) syncTurn(controller);
}

/** helm-ctl 開始等待時呼叫，結束時呼叫回傳的函式。不是 ACP pane 時沒有作用。 */
export function holdAcpWait(id: string): () => void {
  const controller = controllers.get(id);
  if (!controller) return () => {};
  controller.waits += 1;
  if (controller.turn.phase === "done") syncTurn(controller);
  return () => {
    controller.waits -= 1;
    // CLI 的下一次長輪詢，或 agent 收到結果後接著做，都要一點時間。
    if (controllers.get(id) === controller && controller.turn.phase === "done") restartQuietTimer(controller);
  };
}

/** 上一輪以錯誤結束的原因（例如額度用盡）；沒有錯誤時是 undefined。 */
export function acpTurnError(id: string): string | undefined {
  return controllers.get(id)?.turn.errorMessage;
}

function syncTurn(controller: Controller, event?: TurnEvent): void {
  if (event) controller.turn = reduceTurn(controller.turn, event);
  if (event?.type === "prompt-sent") {
    clearTimeout(controller.quietTimer);
    controller.quietTimer = undefined;
    controller.lateTools.clear();
  }
  if (event?.type === "prompt-sent" || event?.type === "prompt-finished" || event?.type === "prompt-failed") {
    // 回合的開始與結束會清空審批，但背景子 agent 的請求還在等使用者。
    for (const { rpcId } of controller.permissions) {
      controller.turn = reduceTurn(controller.turn, { type: "permission-requested", id: rpcId });
    }
  }
  controller.subagents.setWaiting(new Set([
    ...controller.permissions.map(({ sessionId }) => sessionId),
    ...controller.elicitations.views.flatMap(({ request }) => request.blocking && request.sessionId ? [request.sessionId] : []),
  ]));
  const permission = controller.permissions[0]?.view;
  const busy = controller.turn.phase === "running";
  if (event?.type === "permission-requested" || event?.type === "permission-resolved") {
    publish(controller, { waitingTools: controller.permissions.map(({ tool }) => tool) });
  }
  if (controller.view.busy !== busy || controller.view.permission !== permission) {
    const turnStartedAt = busy ? controller.view.turnStartedAt ?? Date.now() : undefined;
    publish(controller, { busy, permission, turnStartedAt });
  }
  const working = isWorking(controller);
  if (!!controller.view.working !== working) publish(controller, { working });
  // 送出、審批回覆與作答後重新起算；回合結束、進入審批或阻塞型提問則停止倒數。
  if (busy && !permission && !controller.elicitations.blocking) beatAcp(controller);
  else stopAcpHeartbeat(controller.id);
  const store = useSessionStore.getState();
  const state = deriveAcpAgentState(controller.turn, working);
  const question = state === "waiting" && permission ? undefined : controller.elicitations.blocking;
  if (controller.shownQuestion && controller.shownQuestion !== question) {
    // 先離開 waiting，下一個提問或審批才會重新觸發通知。
    store.clearApproval(controller.id);
    clearNotifyDedupe(controller.id);
  }
  controller.shownQuestion = question;
  if (state === "waiting" && permission) {
    // 要核准的動作放前面：審批面板只顯示前兩行，來源名稱過長時不能把它擠掉。
    const title = permission.from ? `${permission.title} · ${permission.from}` : permission.title;
    store.setAgentState(controller.id, "waiting", title, "approval", permission.summary);
  } else if (question) {
    store.setAgentState(controller.id, "waiting", elicitationPrompt(question.request, question.from), "question");
  } else if (state) {
    store.setAgentState(controller.id, state);
  } else {
    store.clearApproval(controller.id);
  }
}

function persistConversation(controller: Controller): void {
  const store = useSessionStore.getState();
  const session = store.sessions.find(({ id }) => id === controller.id);
  if (!session) return;
  const history = saveAcpHistory(controller.view.transcript.entries);
  const conversation = {
    ...session.acpConversation ?? EMPTY_CONVERSATION, activeKey: controller.key,
    revision: controller.revision, history,
  };
  store.setAcpConversation(controller.id, controller.sessionId ? updateAcpPeer(conversation, {
    key: controller.key, sessionId: controller.sessionId, seenRevision: controller.seenRevision,
    ...(controller.localRevision > controller.seenRevision && { localRevision: controller.localRevision }),
  }) : conversation);
}

function updateSession(controller: Controller, update: SessionUpdate): void {
  const { id } = controller;
  if (update.sessionUpdate === "user_message_chunk" && controller.view.busy) return;
  if (update.sessionUpdate === "prompt_suggestions_update") {
    if (controller.promptSuggestions) publish(controller, { suggestions: update.suggestions });
    return;
  }
  // 只有指令輸出的更新不碰對話紀錄，避免每個 chunk 重繪整份對話。
  if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
      applyTerminalUpdate(paneTerminals(id), controller.view.transcript.entries, update)) return;
  const transcript = attributeAcpEntries(applyUpdate(controller.view.transcript, update), controller.agent, controller.key, controller.revision);
  publish(controller, { transcript });
  const store = useSessionStore.getState();
  switch (update.sessionUpdate) {
    case "tool_call":
    case "tool_call_update": {
      syncTurn(controller, { type: "update", update });
      const tool = findTool(transcript, update.toolCallId);
      if (tool) {
        for (const file of changedFilesFromTool(tool)) store.addChangedFile(id, file);
      }
      break;
    }
    case "plan":
      store.applyTasks(id, { type: "replace", items: planToTasks(transcript.plan) });
      break;
    case "usage_update":
      store.setUsage(id, { contextLeftPercent: contextLeftPercent(update.used, update.size), cost: usdCost(update.cost) });
      break;
    case "session_info_update":
      if (update.title) store.setTitle(id, cleanAcpText(update.title));
      break;
  }
}

/** 子 agent 的顯示名稱（通知、審批與提問共用）；不是子 agent 時回 undefined。 */
function subagentLabel(controller: Controller, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || !controller.subagents.owns(sessionId)) return;
  return t("acp.subagent.named", { name: subagentTitle(controller.subagents.get(sessionId)) ?? t("acp.subagent.untitled") });
}

/** 所有 `session/update` 的入口：只收主 session 與它宣告過的子 agent。 */
function receiveUpdate(controller: Controller, sessionId: string, update: SessionUpdate): void {
  const { replay, subagents } = controller;
  const isRoot = sessionId === (replay?.sessionId ?? controller.sessionId);
  if (!isRoot && !subagents.owns(sessionId)) {
    if ((controller.view.phase === "starting" || controller.clearing) && (
      update.sessionUpdate === "available_commands_update" ||
      update.sessionUpdate === "config_option_update" ||
      update.sessionUpdate === "current_mode_update" ||
      update.sessionUpdate === "notice"
    )) {
      controller.setupUpdates = [...controller.setupUpdates.slice(-31), { sessionId, update }];
    }
    return;
  }
  // 很長的對話重播可能超過啟動逾時；還在收到內容（含子 agent 的）就不算逾時。
  if (replay) controller.extendStartup?.(0);
  else beatAcp(controller);
  if (update.sessionUpdate === "notice") {
    publish(controller, {
      sessionNotices: pushSessionNotice(controller.view.sessionNotices ?? [], update, subagentLabel(controller, sessionId)),
    });
    return;
  }
  if (update.sessionUpdate === "subagent_update") {
    const result = subagents.announce(sessionId, update, replay?.historical);
    if (!result) return;
    if (result.cancelled) controller.client.withdraw(update.sessionId);
    const parent = isRoot ? replay?.transcript ?? controller.view.transcript : subagents.get(sessionId)?.transcript;
    // 卡片放在宣告的位置；原本的已被裁掉、而它又開始工作時補一張。
    if (!parent || hasSubagentCard(parent, update.sessionId) || (!result.isNew && !result.active)) return;
  }
  const isTool = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
  if (!isRoot) {
    // 工具與 terminal 的 id 只在各自的 session 內唯一，所以子 agent 的輸出另外標上範圍。
    if (isTool && applyTerminalUpdate(replay?.terminals ?? paneTerminals(controller.id),
      subagents.get(sessionId)?.transcript.entries ?? [], update, sessionId)) return;
    const tool = subagents.apply(sessionId, update, {
      rootCwd: controller.view.cwd, revision: controller.revision, historical: replay?.historical,
    });
    if (!tool || replay) return;
    const store = useSessionStore.getState();
    for (const file of changedFilesFromTool(tool)) store.addChangedFile(controller.id, file);
  } else if (replay) {
    const previous = replay.transcript;
    replay.transcript = applyUpdate(previous, update);
    if (isTool && update.terminal) replay.terminals.apply(update.terminal);
    replay.truncated ||= droppedOldest(previous.entries, replay.transcript.entries);
  } else {
    updateSession(controller, update);
    noteLateActivity(controller, update);
  }
}

function requestPermission(
  controller: Controller,
  request: PermissionRequest,
  { id, signal }: PermissionContext,
): Promise<PermissionOutcome> {
  const { subagents } = controller;
  // 子 agent 的紀錄補上的 rawInput 可能是舊的，只有請求自己帶的才算完整內容。
  const ownInput = request.toolCall.rawInput;
  const from = subagentLabel(controller, request.sessionId);
  // 主 session 在回合外的請求：回合正常結束後它可能自己接著做（背景等待或子 agent 回報後）。
  // 取消或出錯後的請求屬於已停止的工作，不收。
  const accepted = from !== undefined ||
    (request.sessionId === controller.sessionId && (controller.view.busy || controller.turn.phase === "done" || subagents.hasChildren));
  if (signal.aborted || controller.view.phase !== "ready" || !accepted || controller.permissions.length >= MAX_PENDING_PERMISSIONS) {
    return Promise.resolve(CANCELLED);
  }
  const known = from !== undefined ? subagents.tool(request.sessionId, request.toolCall.toolCallId)
    : findTool(controller.view.transcript, request.toolCall.toolCallId);
  if (from !== undefined) {
    // 請求可以只帶 toolCallId，其餘內容在這個子 agent 自己的紀錄裡；路徑以它的工作目錄為準。
    const toolCall = resolveToolPaths({ ...known, ...request.toolCall }, subagents.cwd(request.sessionId, controller.view.cwd));
    request = { ...request, toolCall };
  }
  // 自動核准的請求不會走到 syncTurn，所以在這裡記心跳。
  beatAcp(controller);
  const title = cleanAcpText(request.toolCall.title ?? "") || request.toolCall.toolCallId;
  const rawInput = request.toolCall.rawInput;
  const source = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput) ?? "";
  const input = cleanAcpText(source);
  const complete = ownInput !== undefined && ownInput !== null && input === source && input.length <= PERMISSION_DETAILS_MAX;
  const locations = (request.toolCall.locations ?? []).slice(0, 16).map(({ path, line }) =>
    truncateDisplayText(cleanAcpText(line === undefined ? path : `${path}:${line}`), 1_000),
  );
  const summary = truncateDisplayText([title, from, input || locations[0]].filter(Boolean).join("\n"), 480);
  // 自動核准：只選轉接器給的 allow_once；沒有就照常顯示審批。每次通過都記進通知中心（不發桌面通知）。
  // 手機「對話」開啟時一律不自動核准：手機送來的需求不能免審批執行。
  const phoneChat = useSessionStore.getState().sessions.some((s) => s.id === controller.id && s.phoneAccess === "chat");
  const autoOption = isAcpAutoApprove(controller.id) && !phoneChat ? pickAutoApproveOption(request.options) : undefined;
  if (autoOption) {
    const session = useSessionStore.getState().sessions.find((item) => item.id === controller.id);
    useNotificationsStore.getState().push({
      kind: "script",
      sessionId: controller.id,
      sessionTitle: session?.title ?? controller.id,
      text: t("acp.autoApproved", { tool: truncateDisplayText(summary.replace(/\s+/g, " "), 160) }),
    });
    return Promise.resolve({ outcome: "selected", optionId: autoOption.optionId });
  }
  return new Promise((resolvePermission) => {
    const abort = () => pending.finish(CANCELLED);
    const pending: PendingPermission = {
      promptId: crypto.randomUUID(),
      rpcId: id,
      sessionId: request.sessionId,
      tool: request.toolCall,
      rawInput: ownInput,
      offer: acpOffer({ tool: request.toolCall, known, complete, options: request.options }),
      view: { toolCallId: request.toolCall.toolCallId, ...(from && { childId: request.sessionId, from }), title, summary, details: truncateDisplayText(input, PERMISSION_DETAILS_MAX), complete, locations, options: request.options },
      finish(outcome) {
        signal.removeEventListener("abort", abort);
        const wasFirst = controller.permissions[0] === pending;
        controller.permissions = controller.permissions.filter((item) => item !== pending);
        if (wasFirst && controller.view.phase === "ready" && controllers.get(controller.id) === controller) {
          useSessionStore.getState().clearApproval(controller.id);
          clearNotifyDedupe(controller.id);
        }
        if (controller.view.phase === "ready" && controllers.get(controller.id) === controller) {
          // 回合外的審批答完，agent 會接著做，不能先閃一次完成。
          if (from === undefined && controller.turn.phase === "done") restartQuietTimer(controller);
          syncTurn(controller, { type: "permission-resolved", id });
          // 回合外的審批（子 agent）也會擋住送出，答完要放行排隊的訊息。
          if (!controller.view.busy) scheduleQueueFlush(controller);
        }
        resolvePermission(outcome);
      },
    };
    controller.permissions.push(pending);
    signal.addEventListener("abort", abort, { once: true });
    syncTurn(controller, { type: "permission-requested", id });
  });
}

function elicitationsChanged(controller: Controller): void {
  const { views, opened } = controller.elicitations;
  publish(controller, { elicitations: views, openedUrls: opened });
  if (controllers.get(controller.id) === controller && controller.view.phase !== "exited") syncTurn(controller);
}

function requestElicitation(controller: Controller, request: ElicitationRequest, signal: AbortSignal): Promise<ElicitationResponse> {
  // 啟動與 /clear 期間新的 sessionId 還沒回來，先收下，確定後由 keepSession 篩掉不屬於它的。
  const settingUp = controller.view.phase === "starting" || controller.clearing;
  const from = subagentLabel(controller, request.sessionId);
  if (request.sessionId !== undefined && request.sessionId !== controller.sessionId && !settingUp && from === undefined) {
    return Promise.resolve({ action: "cancel" });
  }
  // 子 agent 的提問不屬於主回合：主回合結束時它可能還在背景執行。
  const answer = controller.elicitations.ask(request, signal, controller.view.busy && from === undefined, from);
  const store = useSessionStore.getState();
  const session = store.sessions.find((item) => item.id === controller.id);
  if (!request.blocking && session) {
    // 非同步提問不會讓 session 進入 waiting，沒有狀態邊緣可用，所以直接送一次提醒。
    const text = elicitationPrompt(request, from);
    routeAlert(session, "question", { center: text, dedupe: text, body: text, resolved: true }, store);
  }
  return answer;
}

/** 使用者在 pane 裡回答提問。刻意只有這一個入口：自動核准、全部核准與 helm-ctl 都不會走到這裡。 */
export function respondAcpElicitation(id: string, elicitation: ElicitationView, response: ElicitationResponse): boolean {
  const controller = controllers.get(id);
  if (!controller?.elicitations.respond(elicitation.id, response)) return false;
  // 登入網址開啟後，使用者還要在瀏覽器完成流程。
  controller.extendStartup?.(elicitation.request.mode === "url" && response.action === "accept" ? AUTHENTICATION_TIMEOUT_MS : 0);
  return true;
}

export function dismissAcpOpenedUrl(id: string, elicitationId: string): void {
  controllers.get(id)?.elicitations.dismissOpened(elicitationId);
}

async function endProcess(controller: Controller, error: unknown): Promise<void> {
  const { id } = controller;
  if (controllers.get(id) !== controller || controller.closing || controller.view.phase === "exited") return;
  const starting = controller.view.phase === "starting";
  const spawnError = starting && typeof error === "object" && error !== null && "kind" in error &&
    "message" in error ? error : undefined;
  const message = typeof spawnError?.message === "string" ? spawnError.message : String(error);
  const store = useSessionStore.getState();
  if (shouldMarkInterrupted(controller.turn)) store.markInterrupted(id);
  stopAcpHeartbeat(id);
  controller.turn = reduceTurn(controller.turn, { type: "process-exited" });
  controller.sent = undefined;
  // 轉接器已結束：排隊的訊息沒有地方送，直接丟棄。
  publish(controller, {
    phase: "exited", busy: false, working: false, configPending: false, permission: undefined, turnStartedAt: undefined, queued: undefined,
    restore: undefined, suggestions: undefined,
  });
  controller.client.dispose(message);
  controller.elicitations.dismissOpened();
  controller.subagents.disconnect();
  publish(controller, { transcript: settleCompactions(controller.view.transcript) });
  store.clearApproval(id);
  store.setStatus(id, "exited");
  store.setAgentRunning(id, false);
  persistConversation(controller);
  let stderr = "";
  controller.cleanup = (async () => {
    stderr = await acpStderr(id).catch(() => "");
    await acpKill(id).catch(() => {});
  })();
  await controller.cleanup;
  if (controllers.get(id) !== controller) return;
  const details = cleanAcpText([message, ...stderr.trim().split("\n").slice(-8)].join("\n")).trim();
  const startupFailure = starting ? classifyAcpStartupFailure({
    error,
    details,
    profileId: store.sessions.find((session) => session.id === id)?.agentId,
    authMethods: controller.authMethods,
    loginInProgress: controller.loginInProgress,
  }) : undefined;
  notice(controller, {
    key: starting ? "acp.startError" : "acp.processError",
    detail: truncateDisplayText(details, 3_000),
    hint: startupFailure?.kind === "missingAdapter" ? "acp.hintInstall" :
      startupFailure?.kind === "authRequired" ? "acp.hintAuth" : undefined,
  });
  if (starting) publish(controller, { startupFailure, canRetry: true, canSwitchBack: !!controller.previousAgent });
}

async function launch(controller: Controller): Promise<void> {
  const { id } = controller;
  const session = useSessionStore.getState().sessions.find((item) => item.id === id);
  if (!session?.acp) return;
  const { command, args, env } = session.acp;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const dir = session.cwd ?? await homeDir();
    const cwd = await isAbsolute(dir) ? dir : await resolve(dir);
    if (controllers.get(id) !== controller) return;
    publish(controller, { cwd });
    controller.spawning = acpSpawn({ id, command, args, env, cwd, ctl: useSettingsStore.getState().ctlEnabled }, (message) => {
      if (controllers.get(id) !== controller || controller.closing || controller.view.phase === "exited") return;
      switch (message.type) {
        case "line":
          recordTraffic(id, "in", message.line);
          controller.client.receive(message.line);
          break;
        case "overflow":
          notice(controller, { key: "acp.overflow" });
          break;
        case "exit":
          void endProcess(controller, message.code ?? "signal");
          break;
      }
    });
    await controller.spawning;
    if (controllers.get(id) !== controller || controller.closing || controller.view.phase === "exited") return;
    const timeout = new Promise<never>((_, reject) => {
      const launchTimeout = controller.key.startsWith("launcher:registry.") ? REGISTRY_STARTUP_TIMEOUT_MS : STARTUP_TIMEOUT_MS;
      const limit = controller.loginMethodId ? AUTHENTICATION_TIMEOUT_MS : launchTimeout;
      controller.extendStartup = (minimumMs) => {
        clearTimeout(timer);
        const wait = Math.max(limit, minimumMs);
        // 還在等使用者回答提問時不算逾時。
        timer = setTimeout(() => controller.elicitations.views.length
          ? controller.extendStartup?.(minimumMs) : reject(new AcpStartupTimeout()), wait);
      };
      controller.extendStartup(0);
    });
    const { session: result, reconnected } = await Promise.race([
      setupSession(controller, session, cwd),
      timeout,
    ]);
    if (controllers.get(id) !== controller || controller.closing || getAcpView(id).phase === "exited") return;
    controller.sessionId = result.sessionId;
    // 重新載入成功時已在 setupSession 設好，裡面有重播的子 agent。
    if (!reconnected) controller.subagents.reset(result.sessionId, true);
    useSessionStore.getState().setAcpSessionId(id, result.sessionId);
    requiredReconnects.delete(id);
    const replay = controller.replay?.transcript;
    const replayTruncated = controller.replay?.truncated;
    if (controller.replay) paneTerminals(id).adopt(controller.replay.terminals);
    controller.replay = undefined;
    let entries = controller.view.transcript.entries;
    // 只有原本沒有任何紀錄時，重播才是先前內容的唯一來源。
    const replayGap = !reconnected || entries.length ? undefined
      : !replay?.entries.length ? "missing" : replayTruncated ? "truncated" : undefined;
    const recovered = replay && reconcileAcpReplay(entries, replay.entries, controller.key);
    if (recovered?.confirmedRevision !== undefined) {
      // Replay can confirm the user's prompt without proving that a handoff was included.
      controller.localRevision = Math.max(controller.localRevision, recovered.confirmedRevision);
    }
    if (replay && recovered) {
      const tail = new Set(recovered.entries);
      const listed = new Set(entries.flatMap((entry) => entry.kind === "subagent" ? [entry.childId] : []));
      recovered.entries = recovered.entries.filter((entry) => entry.kind !== "subagent" || !listed.has(entry.childId));
      entries = placeReplayedSubagents(entries, replay.entries.filter((entry) => !tail.has(entry)));
    }
    if (replay && recovered?.entries.length) {
      const recoveredRevision = Math.max(1, controller.revision);
      if (!entries.length) {
        controller.seenRevision = recoveredRevision;
        controller.localRevision = recoveredRevision;
      }
      controller.revision = recoveredRevision;
      const recoveredTranscript = attributeAcpEntries({ ...replay, entries: recovered.entries },
        controller.agent, controller.key, recoveredRevision);
      entries = [...entries, ...archiveAcpEntries(recoveredTranscript.entries)].slice(-TRANSCRIPT_ENTRY_CAP);
    }
    let transcript: Transcript = {
      ...createTranscript(result), entries,
      configOptions: result.configOptions ?? replay?.configOptions,
      modes: result.modes ?? replay?.modes,
      currentModeId: result.modes?.currentModeId ?? replay?.currentModeId,
      availableCommands: replay?.availableCommands ?? [],
    };
    for (const message of controller.setupUpdates) {
      if (message.sessionId === result.sessionId) transcript = applyUpdate(transcript, message.update);
    }
    const early = controller.setupUpdates;
    controller.setupUpdates = [];
    const connection = reconnected ? "reconnected" : session.acp.sessionId ? "replaced" : "new";
    publish(controller, { phase: "ready", transcript, connection, embeddedContext: controller.embeddedContext,
      imagePrompt: controller.imagePrompt, sessionHistory: controller.sessionHistory, replayGap });
    for (const { sessionId, update } of early) if (update.sessionUpdate === "notice") receiveUpdate(controller, sessionId, update);
    controller.elicitations.keepSession(result.sessionId);
    persistConversation(controller);
    // 轉接器要有 session 才查得到額度，而且第一次推送要等回合開始，所以就緒後先查一次。
    if (controller.quotaStatus) controller.client.requestQuotaStatus();
    const model = modelOption(transcript.configOptions);
    if (model) recordRecentModel(controller.key, model.currentValue);
  } catch (error) {
    await endProcess(controller, error);
  } finally {
    controller.extendStartup = undefined;
    clearTimeout(timer);
  }
}

async function setupSession(controller: Controller, session: Session, cwd: string) {
  controller.promptSuggestions = useSettingsStore.getState().promptSuggestions;
  const { agentCapabilities, authMethods } = await controller.client.initialize({
    promptSuggestions: controller.promptSuggestions,
  });
  controller.authMethods = authMethods;
  controller.embeddedContext = agentCapabilities.promptCapabilities?.embeddedContext === true;
  controller.imagePrompt = agentCapabilities.promptCapabilities?.image === true;
  controller.sessionHistory = supportsSessionHistory(agentCapabilities);
  controller.quotaStatus = agentCapabilities.quota !== undefined;
  if (controller.loginMethodId) {
    controller.loginInProgress = true;
    if (authMethods.some(({ id }) => id === controller.loginMethodId)) {
      await controller.client.authenticate(controller.loginMethodId);
    } else {
      // The restarted adapter no longer offers the chosen method. Fail now rather than wait for
      // another sign-in error: loginInProgress stays true (as on an authenticate() throw), so the
      // failure is classified as authRequired and offers the adapter's current methods.
      controller.loginMethodId = undefined;
      notice(controller, { key: "acp.authMethodUnavailable" });
      throw new Error("ACP sign-in method is no longer offered");
    }
    controller.loginInProgress = false;
  }
  const config = getAcpWorkspaceMcp(session.workspaceId);
  if (config.invalid) notice(controller, { key: "acp.mcpInvalid" });
  const { supported, unsupported } = selectWorkspaceMcp(config.servers, agentCapabilities.mcpCapabilities);
  if (unsupported.length) notice(controller, { key: "acp.mcpUnsupported", detail: cleanAcpText(unsupported.join(", ")) });
  controller.mcpServers = supported;

  const previous = session.acp?.sessionId;
  const required = previous !== undefined && requiredReconnects.get(controller.id) === previous;
  const methods: ("session/load" | "session/resume")[] = [];
  if (agentCapabilities.loadSession) methods.push("session/load");
  if (agentCapabilities.sessionCapabilities?.resume) methods.push("session/resume");
  for (const method of methods) {
    if (!previous) break;
    const replay = {
      sessionId: previous, transcript: createTranscript(), historical: method === "session/load", terminals: new TerminalOutputStore(),
    };
    controller.replay = replay;
    controller.subagents.reset(previous, true);
    try {
      const reconnected = await controller.client.reconnectSession(method, previous, cwd, supported, () => { replay.historical = false; });
      return { session: reconnected, reconnected: true };
    } catch (error) {
      controller.replay = undefined;
      controller.subagents.reset(undefined, true);
      // Retry transport and auth failures with the saved ID. Only a missing method
      // or missing session can use the current connection to create a fresh ID.
      if (!(error instanceof AcpRequestError)) throw error;
      if (error.code === -32601) continue;
      if (!isAcpSessionMissing(error, previous)) throw error;
      if (required) throw new AcpHistoryMissing(error.message);
      break;
    }
  }
  if (required) throw new AcpHistoryMissing("The agent does not support loading or resuming sessions");
  if (previous) {
    controller.seenRevision = 0;
    controller.localRevision = 0;
  }
  try {
    return { session: await controller.client.newSession(cwd, supported), reconnected: false };
  } catch (error) {
    if (supported.length && /\bmcp\b/i.test(String(error))) notice(controller, { key: "acp.mcpSetupFailed" });
    throw error;
  }
}

/** 這個 Helm session 必須接上指定的 ACP 對話（從歷史清單開啟時，在加入 store 之前呼叫）。 */
export function requireAcpReconnect(id: string, sessionId: string): void {
  requiredReconnects.set(id, sessionId);
}

/** 以這個窗格既有的連線列出 agent 端的對話；不另外啟動行程。 */
export function listAcpSessions(id: string, params: { cwd?: string; cursor?: string }): Promise<AcpSessionPage> {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || !controller.sessionHistory) {
    return Promise.reject(new Error("ACP session list is not available"));
  }
  return controller.client.listSessions(params);
}

export function currentLauncherKey(session: Session): string {
  if (session.acpConversation?.activeKey) return session.acpConversation.activeKey;
  const match = listLaunchers().find((launcher) => session.acp &&
    matchesAcpLauncher(launcher, undefined, session.acp, session.agentId));
  return match ? acpLauncherKey(match) : JSON.stringify([session.agentId, session.agentLabel, session.acp?.command]);
}

export function startAcp(id: string, retry = false): void {
  const existing = controllers.get(id);
  if (retry ? !existing?.view.canRetry || existing.closing : existing) return;
  startController(id, existing?.view.transcript.entries, existing?.previousAgent);
}

export function authenticateAcp(id: string, methodId: string): void {
  const controller = controllers.get(id);
  const failure = controller?.view.startupFailure;
  if (!controller?.view.canRetry || controller.closing || failure?.kind !== "authRequired" ||
      !failure.authMethods?.some((method) => method.id === methodId)) return;
  startController(id, controller.view.transcript.entries, controller.previousAgent, methodId);
}

function startController(
  id: string,
  priorEntries?: Transcript["entries"],
  previousAgent?: PreviousAgent,
  loginMethodId?: string,
): void {
  const store = useSessionStore.getState();
  const session = store.sessions.find((item) => item.id === id);
  if (session?.kind !== "acp" || !session.acp) return;
  const key = currentLauncherKey(session);
  const conversation = session.acpConversation ?? EMPTY_CONVERSATION;
  const agent = cleanAcpText(session.agentLabel ?? session.acp.command);
  const peer = conversation.peers.find((peer) => peer.key === key && peer.sessionId === session.acp?.sessionId);
  const seenRevision = peer?.seenRevision ?? 0;
  const localRevision = peer?.localRevision ?? seenRevision;
  const client = new AcpClient(
    (line) => {
      if (controllers.get(id) !== controller || controller.closing) return;
      recordTraffic(id, "out", line);
      void acpWrite(id, line).catch((error) => endProcess(controller, error));
    },
    {
      onSessionUpdate(sessionId, update) {
        receiveUpdate(controller, sessionId, update);
      },
      onPermissionRequest: (request, context) => requestPermission(controller, request, context),
      onElicitation: (request, signal) => requestElicitation(controller, request, signal),
      onElicitationComplete: (elicitationId) => controller.elicitations.complete(elicitationId),
      onPlanUsage(planUsage) {
        // Claude 與 Codex 是不同帳號的額度，各自存放；其他 agent 沒有對應的顯示位置。
        const store = useSessionStore.getState();
        if (controllers.get(id) !== controller || controller.closing) return;
        const agentId = store.sessions.find((item) => item.id === id)?.agentId;
        if (agentId === "claude-code") store.setUsage(id, { planUsage });
        else if (agentId === "codex") store.setCodexPlanUsage({ ...planUsage, observedAt: Date.now() });
      },
      onProtocolError: (detail) => notice(controller, { key: "acp.protocolError", detail }),
    },
  );
  const entries = priorEntries ? archiveAcpEntries(priorEntries) : restoreAcpHistory(conversation.history);
  // 重啟、重試或換 agent 都從關閉開始：自動核准是對「這一次」agent 的授權。
  useAcpAutoApprove.getState().set(id, false);
  // 重試或換 agent 時，畫面上原有的子 agent 卡片仍要看得到內容；它們不再接受更新。
  const subagents = new SubagentTracker(() => publish(controller, { subagents: subagents.tree }), controllers.get(id)?.view.subagents);
  const controller: Controller = {
    id, client, subagents, key, agent, revision: conversation.revision, seenRevision, localRevision, previousAgent, loginMethodId,
    view: { ...blank, transcript: { ...createTranscript(), entries }, subagents: subagents.tree },
    turn: initialTurnState, permissions: [], waits: 0, lateTools: new Set(), setupUpdates: [],
    elicitations: new ElicitationQueue(() => elicitationsChanged(controller)),
  };
  controllers.set(id, controller);
  store.setStatus(id, "idle");
  store.setAgentRunning(id, true);
  publish(controller, { phase: "starting" });
  void launch(controller);
}

export async function switchAcpAgent(id: string, launcher?: AgentLauncher): Promise<void> {
  const store = useSessionStore.getState();
  const session = store.sessions.find((item) => item.id === id);
  const controller = controllers.get(id);
  if (!session?.acp || controller?.closing || controller?.view.phase === "starting" ||
      controller?.view.busy || controller?.view.permission || controller?.view.configPending) return;

  const currentKey = currentLauncherKey(session);
  const configured = listLaunchers().find((entry) => acpLauncherKey(entry) === currentKey && entry.acp);
  const env = session.env;
  const previousAgent = controller?.view.canSwitchBack ? controller.previousAgent : undefined;
  const target = launcher ?? previousAgent?.launcher;
  const launch = launcher ? createAcpLaunch(launcher, env) : previousAgent?.launch;
  const key = launcher ? acpLauncherKey(launcher) : previousAgent?.key;
  if (!target || !launch || !key || key === currentKey || (
    launcher && matchesAcpLauncher(launcher, session.acpConversation?.activeKey, session.acp, session.agentId)
  )) return;

  const returnTarget: PreviousAgent = {
    key: currentKey,
    launch: session.acp,
    launcher: configured ?? { label: session.agentLabel ?? session.acp.command, command: "", profileId: session.agentId },
  };
  let conversation = session.acpConversation ?? EMPTY_CONVERSATION;
  if (session.acp.sessionId && !conversation.peers.some((peer) => peer.key === currentKey)) {
    conversation = updateAcpPeer(conversation, { key: currentKey, sessionId: session.acp.sessionId, seenRevision: 0 });
  }
  if (controller) {
    controller.closing = true;
    publish(controller, { phase: "starting", canRetry: false, canSwitchBack: false });
    await disposeController(controller);
    if (controllers.get(id) !== controller) return;
  }
  const peer = conversation.peers.find((item) => item.key === key);
  store.setAcpLauncher(id, target, { ...launch, sessionId: peer?.sessionId ?? launch.sessionId },
    { ...conversation, activeKey: key }, env);
  startController(id, controller?.view.transcript.entries, returnTarget);
}

export type AcpSendResult = { ok: true } | { ok: false; reason: "not_ready" | "busy" | "exited" | "handoff_changed" | "image_unsupported" | "too_large" };

export async function setAcpSessionConfig(
  id: string,
  configId: string,
  value: string | boolean,
  options?: { recordRecent?: boolean },
): Promise<boolean> {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || !controller.sessionId) return false;
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return false;
  const option = controller.view.transcript.configOptions?.find((item) => item.id === configId);
  if (!option || typeof value !== (option.type === "boolean" ? "boolean" : "string")) return false;
  if (option.currentValue === value) return true;
  if (option.type === "select" && !selectChoices(option).some((choice) => choice.value === value)) return false;

  const sessionId = controller.sessionId;
  const changed = await applyConfigChange(controller, async () => {
    const result = await controller.client.setConfigOption(sessionId, configId, value);
    return { sessionUpdate: "config_option_update", configOptions: result.configOptions };
  });
  // F2 循環時不改最近清單的順序（見 nextRecentModel）；明確選擇才算「最近使用」。
  if (changed && option.category === "model" && typeof value === "string" && options?.recordRecent !== false) {
    recordRecentModel(controller.key, value);
  }
  return changed;
}

export async function setAcpSessionMode(id: string, modeId: string): Promise<void> {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || !controller.sessionId) return;
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return;
  const { modes, currentModeId } = controller.view.transcript;
  if (modeId === currentModeId || !modes?.availableModes.some((mode) => mode.id === modeId)) return;
  const sessionId = controller.sessionId;
  await applyConfigChange(controller, async () => {
    await controller.client.setMode(sessionId, modeId);
    return { sessionUpdate: "current_mode_update", currentModeId: modeId };
  });
}

async function applyConfigChange(controller: Controller, change: () => Promise<SessionUpdate>): Promise<boolean> {
  publish(controller, { configPending: true, configError: undefined });
  const isCurrent = () => controllers.get(controller.id) === controller && controller.view.phase === "ready";
  try {
    const update = await change();
    if (!isCurrent()) return false;
    updateSession(controller, update);
    return true;
  } catch (error) {
    if (isCurrent()) publish(controller, { configError: truncateDisplayText(cleanAcpText(String(error)), 1_000) });
    return false;
  } finally {
    if (isCurrent()) {
      publish(controller, { configPending: false });
      scheduleQueueFlush(controller);
    }
  }
}

export function getAcpHandoff(id: string): string | undefined {
  const controller = controllers.get(id);
  const session = useSessionStore.getState().sessions.find((item) => item.id === id);
  if (controller?.view.phase !== "ready" || !session?.acpConversation) return;
  const lastUser = session.acpConversation.history.slice().reverse().find((entry) => entry.kind === "user");
  const knowsGoal = lastUser?.peerKey === controller.key && lastUser.revision <= controller.localRevision;
  const goal = lastUser?.text && !knowsGoal ? session.goal?.text : undefined;
  return acpHandoffContext(
    session.acpConversation.history, controller.seenRevision, goal,
    session.tasks?.map((task) => `${task.status}: ${task.text}`),
    { key: controller.key, revision: controller.localRevision },
  );
}

export function sendAcpPrompt(id: string, text: string, options?: {
  /** null：不附交接內容；字串：使用者確認過的交接內容；省略：附上目前待交接的內容。 */
  handoff?: string | null;
  files?: readonly AcpFileLink[];
  context?: readonly ContentBlock[];
  labels?: readonly string[];
  images?: readonly AcpImage[];
  onTurn?: (event: AcpTurnEvent) => void;
}): AcpSendResult {
  const controller = controllers.get(id);
  if (controller?.view.phase === "exited") return { ok: false, reason: "exited" };
  if (controller?.view.phase !== "ready" || !controller.sessionId) return { ok: false, reason: "not_ready" };
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return { ok: false, reason: "busy" };
  const store = useSessionStore.getState();
  const pending = getAcpHandoff(id);
  const slashCommand = isAcpSlashCommand(text, controller.view.transcript.availableCommands);
  const handoff = options?.handoff === null || slashCommand ? undefined : pending;
  if (!slashCommand && typeof options?.handoff === "string" && options.handoff !== handoff) {
    return { ok: false, reason: "handoff_changed" };
  }
  const files = options?.files ?? [];
  const context = options?.context ?? [];
  const labels = options?.labels ?? [];
  const images = (options?.images ?? []).map(imageBlock);
  if (images.length && !controller.view.imagePrompt) return { ok: false, reason: "image_unsupported" };
  const blocks: ContentBlock[] = [];
  if (handoff) blocks.push({ type: "text", text: handoff });
  if (text.trim() || (files.length === 0 && context.length === 0 && images.length === 0)) blocks.push({ type: "text", text });
  blocks.push(...context, ...files, ...images);
  if (images.length && promptTooLarge(blocks)) return { ok: false, reason: "too_large" };
  controller.revision += 1;
  const transcript = attributeAcpEntries(
    appendUserPrompt(controller.view.transcript, cleanAcpText(text), [...files, ...images], labels), controller.agent, controller.key, controller.revision,
  );
  const sent: NonNullable<Controller["sent"]> = { text, files: [...files] };
  controller.sent = sent;
  publish(controller, { transcript, restore: undefined, suggestions: undefined });
  persistConversation(controller);
  const summary = text.trim() ? text : [...labels, ...attachmentNames([...files, ...images])].join(", ");
  store.setGoal(id, cleanAcpText(summary), Date.now());
  controller.cancelRequested = false;
  const turnStartedAt = Date.now();
  // 追蹤者的錯誤不能影響回合收尾。
  const report = (event: AcpTurnEvent) => {
    try {
      options?.onTurn?.(event);
    } catch (error) {
      console.error("[helm] ACP turn listener failed:", error);
    }
  };
  report({ type: "started" });
  publish(controller, { lastTurnStats: undefined });
  syncTurn(controller, { type: "prompt-sent" });
  // 回合結束就放掉原文；只清自己這一輪的值。
  const release = () => {
    if (controller.sent === sent) controller.sent = undefined;
  };
  void controller.client.prompt(controller.sessionId, blocks).then((result) => {
    release();
    if (controller.view.phase !== "ready" || controllers.get(id) !== controller) {
      report({ type: "ended", outcome: "exited" });
      return;
    }
    if (result.outputTokens !== undefined) {
      publish(controller, { lastTurnStats: { outputTokens: result.outputTokens, durationMs: Date.now() - turnStartedAt } });
    }
    finishRootPermissions(controller);
    controller.elicitations.endTurn();
    if (result.stopReason !== "cancelled" || !handoff) {
      if (!pending || handoff) controller.seenRevision = controller.revision;
      controller.localRevision = controller.revision;
    }
    persistConversation(controller);
    store.setLastReply(id, lastAgentReply(controller.view.transcript), Date.now());
    syncTurn(controller, { type: "prompt-finished", stopReason: result.stopReason });
    if (sent.cancelRequested && result.stopReason === "cancelled") {
      publish(controller, { restore: { text: sent.text, files: sent.files } });
    }
    if (controller.turn.errorMessage) notice(controller, { key: "acp.turnError", detail: controller.turn.errorMessage });
    // 要在放行排隊的下一則之前：這時對話紀錄的結尾還是這一輪。
    report({
      type: "ended",
      outcome: controller.cancelRequested || result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "end_turn" ? "done" : "error",
    });
    settleQueue(controller, { type: "finished", stopReason: result.stopReason });
  }, (error) => {
    release();
    if (controller.view.phase !== "ready" || controllers.get(id) !== controller) {
      report({ type: "ended", outcome: "exited" });
      return;
    }
    finishRootPermissions(controller);
    controller.elicitations.endTurn();
    persistConversation(controller);
    const message = truncateDisplayText(cleanAcpText(String(error)), 1_000);
    syncTurn(controller, { type: "prompt-failed", message });
    notice(controller, { key: "acp.turnError", detail: message });
    report({ type: "ended", outcome: "error" });
    settleQueue(controller, { type: "failed" });
  });
  return { ok: true };
}

/** 回合結束後主 session 的審批不再有人等；子 agent 可能還在背景執行，它的請求保留。 */
function finishRootPermissions(controller: Controller): void {
  for (const permission of [...controller.permissions]) {
    if (permission.sessionId === controller.sessionId) permission.finish(CANCELLED);
  }
}

/** 取消一個子 agent 目前的工作，不影響主回合。只有它宣告了 cancel 能力時才會送出。 */
export function cancelAcpSubagent(id: string, childId: string): boolean {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || !controller.subagents.requestCancel(childId)) return false;
  controller.client.cancel(childId);
  return true;
}

export function dismissAcpSessionNotice(id: string, noticeId: number): void {
  const controller = controllers.get(id);
  const notices = controller?.view.sessionNotices;
  if (!controller || !notices?.some((item) => item.id === noticeId)) return;
  publish(controller, { sessionNotices: notices.filter((item) => item.id !== noticeId) });
}

/** 「上一輪」審閱的資料來源：主對話加上本輪子 agent 的工具呼叫。 */
export function getAcpTurnEntries(id: string): Transcript["entries"] {
  const { transcript, subagents } = getAcpView(id);
  return withSubagentTools(transcript.entries, subagents, controllers.get(id)?.revision ?? 0);
}

export function cancelAcpTurn(id: string): void {
  const controller = controllers.get(id);
  if (!controller?.view.busy || !controller.sessionId) return;
  controller.cancelRequested = true;
  if (controller.sent) controller.sent.cancelRequested = true;
  controller.client.cancel(controller.sessionId);
}

/** 已取消的提示只交出一次，重新渲染或重新掛載都不會再放回。 */
export function takeAcpRestore(id: string): RecalledPrompt | undefined {
  const controller = controllers.get(id);
  const restore = controller?.view.restore;
  if (controller && restore) publish(controller, { restore: undefined });
  return restore;
}

/**
 * /clear: open a fresh session on the running adapter and drop everything tied to the old one —
 * transcript, saved history (so no handoff replays it), other peers' session IDs (switching back
 * must not resume a conversation that was cleared), and the brief and usage derived from it.
 */
export async function clearAcpConversation(id: string): Promise<boolean> {
  const controller = controllers.get(id);
  const cwd = controller?.view.cwd;
  if (controller?.view.phase !== "ready" || !controller.sessionId || !cwd) return false;
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return false;
  const isCurrent = () => controllers.get(id) === controller && !controller.closing && controller.view.phase === "ready";
  controller.clearing = true;
  controller.setupUpdates = [];
  publish(controller, { configPending: true, configError: undefined });
  try {
    const result = await controller.client.newSession(cwd, controller.mcpServers ?? []);
    if (!isCurrent()) return false;
    const previous = controller.view.transcript;
    let transcript: Transcript = {
      ...createTranscript(result),
      configOptions: result.configOptions ?? previous.configOptions,
      modes: result.modes ?? previous.modes,
      currentModeId: result.modes?.currentModeId ?? previous.currentModeId,
      availableCommands: previous.availableCommands,
    };
    for (const message of controller.setupUpdates) {
      if (message.sessionId === result.sessionId) transcript = applyUpdate(transcript, message.update);
    }
    // 舊對話的背景子 agent 之後看不到也管不到：能停的先停，再收掉它們的審批。
    for (const child of controller.subagents.tree.children.values()) cancelAcpSubagent(id, child.id);
    for (const permission of [...controller.permissions]) permission.finish(CANCELLED);
    const early = controller.setupUpdates;
    controller.sessionId = result.sessionId;
    controller.subagents.reset(result.sessionId, false);
    controller.seenRevision = controller.revision;
    controller.localRevision = controller.revision;
    if (controller.previousAgent) {
      controller.previousAgent = {
        ...controller.previousAgent,
        launch: { ...controller.previousAgent.launch, sessionId: undefined },
      };
    }
    controller.turn = initialTurnState;
    clearTimeout(controller.quietTimer);
    controller.quietTimer = undefined;
    controller.lateTools.clear();
    paneTerminals(id).clear();
    const store = useSessionStore.getState();
    store.setAcpSessionId(id, result.sessionId);
    store.resetAcpConversation(id, { ...EMPTY_CONVERSATION, activeKey: controller.key, revision: controller.revision });
    store.clearApproval(id);
    publish(controller, { transcript, working: false, notices: [], sessionNotices: [], connection: "new", turnStartedAt: undefined, replayGap: undefined });
    for (const { sessionId, update } of early) if (update.sessionUpdate === "notice") receiveUpdate(controller, sessionId, update);
    controller.elicitations.keepSession(result.sessionId);
    persistConversation(controller);
    return true;
  } catch (error) {
    if (isCurrent()) notice(controller, { key: "acp.clearError", detail: truncateDisplayText(cleanAcpText(String(error)), 1_000) });
    return false;
  } finally {
    controller.clearing = false;
    controller.setupUpdates = [];
    if (isCurrent()) {
      publish(controller, { configPending: false });
      scheduleQueueFlush(controller);
    }
  }
}

// ───────────────────────── 輸入框：排隊、插話、shell、快速切換 ─────────────────────────

/** 目前能不能立刻送出（不能時 Enter 改為排隊）。 */
function canSendNow(controller: Controller): boolean {
  const { phase, busy, permission, configPending } = controller.view;
  return phase === "ready" && !busy && !permission && !configPending && !controller.clearing && !controller.closing;
}

function scheduleQueueFlush(controller: Controller): void {
  if (!controller.view.queued || controller.view.queued.held) return;
  queueMicrotask(() => flushQueue(controller));
}

function holdQueued(controller: Controller, queued: QueuedPrompt, reason: QueueHoldReason): void {
  publish(controller, { queued: { ...queued, held: true, heldReason: reason } });
}

/** 一輪結束時（prompt-finished／prompt-failed）決定排隊的訊息要放行還是保留，只判斷這一次。 */
function settleQueue(controller: Controller, outcome: TurnOutcome): void {
  const queued = controller.view.queued;
  if (!queued || queued.held) return;
  const decision = queueReleaseAfterTurn(queued.interject, outcome, controller.cancelRequested === true);
  if (decision.release) scheduleQueueFlush(controller);
  else holdQueued(controller, queued, decision.reason);
}

/** 送出排隊的訊息：先送，成功才清掉；失敗時保留並標成 held，內容不會消失。 */
function flushQueue(controller: Controller, force = false): void {
  const queued = controller.view.queued;
  if (!queued || (queued.held && !force) || controllers.get(controller.id) !== controller || !canSendNow(controller)) return;
  if (isAcpClearCommand(queued.text) && !queued.files.length && !queued.context.length && !queued.images?.length) {
    // /clear 是非同步的，期間 finally 會再觸發 flush；先移出排隊格，失敗再放回（標成 held）。
    publish(controller, { queued: undefined });
    void clearAcpConversation(controller.id).then((cleared) => {
      if (!cleared && controllers.get(controller.id) === controller && !controller.view.queued) {
        holdQueued(controller, queued, "sendFailed");
      }
    });
    return;
  }
  const result = sendAcpPrompt(controller.id, queued.text, {
    files: queued.files, context: queued.context, labels: queued.labels, images: queued.images, onTurn: queued.onTurn,
  });
  if (controller.view.queued !== queued) return;
  if (result.ok) publish(controller, { queued: undefined });
  else holdQueued(controller, queued, "sendFailed");
}

/**
 * 執行中送出：放進唯一的排隊格（取代原本那則），本輪正常結束後自動送出。
 * `interject`（Ctrl+Enter）另外要求取消本輪，取消完成後立刻送出。
 */
export function queueAcpPrompt(id: string, prompt: AcpPromptPayload, interject = false): boolean {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || controller.closing) return false;
  publish(controller, { queued: { ...prompt, interject } });
  if (interject) cancelAcpTurn(id);
  scheduleQueueFlush(controller);
  return true;
}

/**
 * 使用者對保留的訊息按「送出」：可以送就立刻送；代理程式仍在處理時解除保留，
 * 變回一般排隊（本輪正常結束後送出）。
 */
export function sendAcpQueued(id: string): void {
  const controller = controllers.get(id);
  const queued = controller?.view.queued;
  if (!controller || !queued) return;
  if (canSendNow(controller)) {
    flushQueue(controller, true);
    return;
  }
  publish(controller, { queued: { ...queued, held: undefined, heldReason: undefined } });
}

/** 取消排隊的訊息，回傳被取消的內容（讓輸入框可以放回草稿）。 */
export function clearAcpQueue(id: string): QueuedPrompt | undefined {
  const controller = controllers.get(id);
  const queued = controller?.view.queued;
  if (controller && queued) publish(controller, { queued: undefined });
  return queued;
}

/** 在對話紀錄加入一筆執行中的本機 shell 項目，回傳它的 id。 */
export function addAcpShellEntry(id: string, command: string, cwd: string): string | undefined {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready") return;
  const shellId = crypto.randomUUID();
  const transcript = appendShellEntry(controller.view.transcript, {
    shellId, command, cwd, agent: undefined, peerKey: controller.key, revision: controller.revision,
  });
  publish(controller, { transcript });
  return shellId;
}

export function finishAcpShellEntry(
  id: string,
  shellId: string,
  result: Pick<ShellEntry, "exitCode" | "output" | "truncated" | "timedOut"> & { failed?: boolean },
): void {
  const controller = controllers.get(id);
  if (!controller) return;
  const transcript = finishShellEntry(controller.view.transcript, shellId, result);
  if (transcript !== controller.view.transcript) publish(controller, { transcript });
}

type SelectOption = Extract<ConfigOption, { type: "select" }>;

function selectChoices(option: SelectOption) {
  return option.options.flatMap((item) => "options" in item ? item.options : [item]);
}

function modelOption(options: readonly ConfigOption[] | undefined): SelectOption | undefined {
  return options?.find((item): item is SelectOption =>
    item.type === "select" && item.category === "model" && selectChoices(item).length > 0);
}

const RECENT_MODELS_KEY = "helm.acpRecentModels";
const RECENT_MODEL_KEYS = 64;

function readRecentModels(): Record<string, string[]> {
  try {
    return parseRecentModels(localStorage.getItem(RECENT_MODELS_KEY));
  } catch {
    return {};
  }
}

/** 每個 agent／launcher（controller.key）各存一份最近使用的模型，最多 5 個。 */
function recordRecentModel(key: string, value: string): void {
  const all = readRecentModels();
  const list = pushRecent(all[key] ?? [], value);
  delete all[key];
  all[key] = list;
  try {
    localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-RECENT_MODEL_KEYS))));
  } catch {
    // localStorage 寫不進去（配額、隱私模式）時只是少了最近清單。
  }
}

export type AcpCycleResult = { ok: true; name: string } | { ok: false; reason: "unavailable" | "busy" | "failed" };

/** F2：切到「最近用過的模型」的下一個；不足 2 個時循環全部模型。 */
export async function cycleAcpModel(id: string): Promise<AcpCycleResult> {
  const controller = controllers.get(id);
  const option = modelOption(controller?.view.transcript.configOptions);
  if (!controller || !option) return { ok: false, reason: "unavailable" };
  const choices = selectChoices(option);
  const next = nextRecentModel(readRecentModels()[controller.key] ?? [], choices.map(({ value }) => value), option.currentValue);
  if (next === undefined) return { ok: false, reason: "unavailable" };
  if (!canSendNow(controller)) return { ok: false, reason: "busy" };
  const changed = await setAcpSessionConfig(id, option.id, next, { recordRecent: false });
  const name = choices.find(({ value }) => value === next)?.name ?? next;
  return changed ? { ok: true, name: cleanAcpText(name) } : { ok: false, reason: "failed" };
}

/** 可循環的 agent 模式（config option 的 mode 類別優先，其次是 session modes）。 */
export function acpModeChoices(id: string): { values: string[]; names: string[]; current?: string } {
  const transcript = controllers.get(id)?.view.transcript;
  const config = transcript?.configOptions?.find((item): item is SelectOption => item.type === "select" && item.category === "mode");
  if (config) {
    const choices = selectChoices(config);
    return { values: choices.map(({ value }) => value), names: choices.map(({ name }) => name), current: config.currentValue };
  }
  const modes = transcript?.modes?.availableModes ?? [];
  return { values: modes.map(({ id }) => id), names: modes.map(({ name }) => name), current: transcript?.currentModeId ?? transcript?.modes?.currentModeId };
}

/** Shift+Tab：循環切換 agent 模式。 */
export async function cycleAcpMode(id: string, step = 1): Promise<AcpCycleResult> {
  const controller = controllers.get(id);
  const { values, names, current } = acpModeChoices(id);
  if (!controller || values.length < 2) return { ok: false, reason: "unavailable" };
  if (!canSendNow(controller)) return { ok: false, reason: "busy" };
  const index = values.indexOf(current ?? "");
  const nextIndex = index < 0 ? 0 : (index + step + values.length) % values.length;
  const next = values[nextIndex];
  const config = controller.view.transcript.configOptions?.find((item) => item.type === "select" && item.category === "mode");
  let changed: boolean;
  if (config) {
    changed = await setAcpSessionConfig(id, config.id, next);
  } else {
    await setAcpSessionMode(id, next);
    changed = controllers.get(id)?.view.transcript.currentModeId === next;
  }
  return changed ? { ok: true, name: cleanAcpText(names[nextIndex] ?? next) } : { ok: false, reason: "failed" };
}

export function selectAcpPermission(id: string, permission: PermissionView, optionId: string): boolean {
  const pending = controllers.get(id)?.permissions[0];
  if (!pending || pending.view !== permission || !permission.options.some((option) => option.optionId === optionId)) {
    return false;
  }
  pending.finish({ outcome: "selected", optionId });
  return true;
}

/** `promptId`：只回答這一個請求；目前等待的已經換了就不送出。`optionId`：只選這個選項。 */
export function respondAcpPermission(id: string, action: "approve" | "reject", promptId?: string, optionId?: string): boolean {
  if (promptId !== undefined && controllers.get(id)?.permissions[0]?.promptId !== promptId) return false;
  const permission = controllers.get(id)?.view.permission;
  const kind = action === "approve" ? "allow_once" : "reject_once";
  const option = permission?.options.find((item) => item.kind === kind && (optionId === undefined || item.optionId === optionId));
  return !!permission && !!option && selectAcpPermission(id, permission, option.optionId);
}

function notificationOptions(permission: PermissionView): PermissionOption[] {
  const allow = permission.options.find((option) => option.kind === "allow_once");
  const reject = permission.options.find((option) => option.kind === "reject_once");
  return [allow, reject].filter((option) => option !== undefined);
}

export function acpPermissionButtons(id: string) {
  const pending = controllers.get(id)?.permissions[0];
  if (!pending) return undefined;
  const labels = notificationOptions(pending.view).map((option) => cleanAcpText(option.name));
  return {
    body: pending.view.summary,
    buttons: labels.length ? { promptId: pending.promptId, labels } : undefined,
  };
}

/** 手機審批用：目前等待的請求與它未經截短的輸入。 */
export function acpPermissionRequest(id: string) {
  const pending = controllers.get(id)?.permissions[0];
  if (!pending) return undefined;
  const { title, from, complete } = pending.view;
  return { promptId: pending.promptId, title, from, complete, rawInput: pending.rawInput, offer: pending.offer };
}

export function chooseAcpPermission({ sessionId, promptId, index }: PromptSelection): boolean {
  const pending = controllers.get(sessionId)?.permissions[0];
  if (!pending || pending.promptId !== promptId || !Number.isInteger(index)) return false;
  const option = notificationOptions(pending.view)[index];
  return !!option && selectAcpPermission(sessionId, pending.view, option.optionId);
}

function disposeController(controller: Controller): Promise<void> {
  clearTimeout(controller.quietTimer);
  stopAcpHeartbeat(controller.id);
  if (controller.cleanup) return controller.cleanup;
  controller.client.dispose();
  controller.cleanup = controller.spawning
    ? controller.spawning.catch(() => {}).then(() => acpKill(controller.id)).catch(() => {})
    : Promise.resolve();
  return controller.cleanup;
}

export function stopAcp(id: string): void {
  requiredReconnects.delete(id);
  useAcpAutoApprove.getState().set(id, false);
  dropPaneTerminals(id);
  dropTraffic(id);
  const controller = controllers.get(id);
  if (!controller) return;
  controllers.delete(id);
  controller.closing = true;
  void disposeController(controller);
}
