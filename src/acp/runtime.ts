import { homeDir, isAbsolute, resolve } from "@tauri-apps/api/path";
import { acpKill, acpSpawn, acpStderr, acpWrite } from "../ipc/acp";
import { clearNotifyDedupe } from "../store/notificationRouter";
import type { PromptSelection } from "../store/promptNotifications";
import { getAcpWorkspaceMcp, listLaunchers } from "../agents/registry";
import type { AcpLaunchSpec, AgentLauncher } from "../agents/types";
import { useSessionStore, type Session } from "../store/sessions";
import { useSettingsStore } from "../store/settings";
import { AcpClient, AcpRequestError, type PermissionContext } from "./client";
import {
  acpHandoffContext, acpLauncherKey, archiveAcpEntries, attributeAcpEntries, EMPTY_CONVERSATION,
  matchesAcpLauncher, restoreAcpHistory, saveAcpHistory, reconcileAcpReplay, updateAcpPeer,
} from "./conversation";
import { createAcpLaunch } from "./launch";
import { selectWorkspaceMcp, type AcpMcpServer } from "./mcp";
import { isAcpSlashCommand, type AcpFileLink } from "./promptInput";
import { AcpStartupTimeout, classifyAcpStartupFailure, isAcpSessionMissing, type AcpStartupFailure } from "./startup";
import { cleanAcpText, truncateDisplayText } from "./decode";
import { deriveAcpAgentState, initialTurnState, reduceTurn, shouldMarkInterrupted, type TurnEvent } from "./stateMap";
import {
  appendUserPrompt, applyUpdate, changedFilesFromTool, contextLeftPercent, createTranscript,
  lastAgentReply, planToTasks, TRANSCRIPT_ENTRY_CAP, usdCost, type Transcript,
} from "./transcript";
import type { AgentAuthMethod, ContentBlock, PermissionOption, PermissionOutcome, PermissionRequest, SessionUpdate } from "./types";

interface AcpNotice {
  key: string;
  detail?: string;
  hint?: string;
}

interface PermissionView {
  title: string;
  summary: string;
  details: string;
  locations: readonly string[];
  options: readonly PermissionOption[];
}

interface AcpViewState {
  phase: "idle" | "starting" | "ready" | "exited";
  busy: boolean;
  canRetry?: boolean;
  canSwitchBack?: boolean;
  connection?: "new" | "reconnected" | "replaced";
  startupFailure?: AcpStartupFailure;
  configPending?: boolean;
  configError?: string;
  turnStartedAt?: number;
  transcript: Transcript;
  notices: readonly AcpNotice[];
  cwd?: string;
  permission?: PermissionView;
}

interface PendingPermission {
  promptId: string;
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
  replay?: { sessionId: string; transcript: Transcript };
  setupUpdates: { sessionId: string; update: SessionUpdate }[];
  key: string;
  agent: string;
  revision: number;
  seenRevision: number;
  localRevision: number;
  previousAgent?: PreviousAgent;
  authMethods?: readonly AgentAuthMethod[];
  loginMethodId?: string;
  loginInProgress?: boolean;
  /** MCP servers the adapter accepted at setup; /clear passes the same set to the fresh session. */
  mcpServers?: readonly AcpMcpServer[];
  /** Set while /clear waits for session/new, so the new session's early updates are buffered. */
  clearing?: boolean;
}

const blank: AcpViewState = { phase: "idle", busy: false, transcript: createTranscript(), notices: [] };
const controllers = new Map<string, Controller>();
const listeners = new Map<string, Set<() => void>>();
const CANCELLED = { outcome: "cancelled" } as const;
const STARTUP_TIMEOUT_MS = 30_000;
const REGISTRY_STARTUP_TIMEOUT_MS = 120_000;
const AUTHENTICATION_TIMEOUT_MS = 5 * 60_000;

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

function syncTurn(controller: Controller, event: TurnEvent): void {
  controller.turn = reduceTurn(controller.turn, event);
  const permission = controller.permissions[0]?.view;
  const busy = controller.turn.phase === "running";
  if (controller.view.busy !== busy || controller.view.permission !== permission) {
    const turnStartedAt = busy ? controller.view.turnStartedAt ?? Date.now() : undefined;
    publish(controller, { busy, permission, turnStartedAt });
  }
  const store = useSessionStore.getState();
  const state = deriveAcpAgentState(controller.turn);
  if (state === "waiting" && permission) {
    store.setAgentState(controller.id, "waiting", permission.title, "approval", permission.summary);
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
  const transcript = attributeAcpEntries(applyUpdate(controller.view.transcript, update), controller.agent, controller.key, controller.revision);
  publish(controller, { transcript });
  const store = useSessionStore.getState();
  switch (update.sessionUpdate) {
    case "tool_call":
    case "tool_call_update": {
      syncTurn(controller, { type: "update", update });
      const tool = transcript.entries.find((entry) => entry.kind === "tool" && !entry.archived && entry.tool.toolCallId === update.toolCallId);
      if (tool?.kind === "tool") {
        for (const file of changedFilesFromTool(tool.tool)) store.addChangedFile(id, file);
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

function requestPermission(
  controller: Controller,
  request: PermissionRequest,
  { id, signal }: PermissionContext,
): Promise<PermissionOutcome> {
  if (signal.aborted || request.sessionId !== controller.sessionId || !controller.view.busy) {
    return Promise.resolve(CANCELLED);
  }
  const title = cleanAcpText(request.toolCall.title ?? "") || request.toolCall.toolCallId;
  const rawInput = request.toolCall.rawInput;
  const input = cleanAcpText(typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput) ?? "");
  const locations = (request.toolCall.locations ?? []).slice(0, 16).map(({ path, line }) =>
    truncateDisplayText(cleanAcpText(line === undefined ? path : `${path}:${line}`), 1_000),
  );
  const summary = truncateDisplayText([title, input || locations[0]].filter(Boolean).join("\n"), 480);
  return new Promise((resolvePermission) => {
    const abort = () => pending.finish(CANCELLED);
    const pending: PendingPermission = {
      promptId: crypto.randomUUID(),
      view: { title, summary, details: truncateDisplayText(input, 3_000), locations, options: request.options },
      finish(outcome) {
        signal.removeEventListener("abort", abort);
        const wasFirst = controller.permissions[0] === pending;
        controller.permissions = controller.permissions.filter((item) => item !== pending);
        if (wasFirst && controller.view.phase === "ready" && controllers.get(controller.id) === controller) {
          useSessionStore.getState().clearApproval(controller.id);
          clearNotifyDedupe(controller.id);
        }
        if (controller.view.phase === "ready" && controllers.get(controller.id) === controller) {
          syncTurn(controller, { type: "permission-resolved", id });
        }
        resolvePermission(outcome);
      },
    };
    controller.permissions.push(pending);
    signal.addEventListener("abort", abort, { once: true });
    syncTurn(controller, { type: "permission-requested", id });
  });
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
  controller.turn = reduceTurn(controller.turn, { type: "process-exited" });
  publish(controller, {
    phase: "exited", busy: false, configPending: false, permission: undefined, turnStartedAt: undefined,
  });
  controller.client.dispose(message);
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
      timer = setTimeout(() => reject(new AcpStartupTimeout()), limit);
    });
    const { session: result, reconnected } = await Promise.race([
      setupSession(controller, session, cwd),
      timeout,
    ]);
    if (controllers.get(id) !== controller || controller.closing || getAcpView(id).phase === "exited") return;
    controller.sessionId = result.sessionId;
    useSessionStore.getState().setAcpSessionId(id, result.sessionId);
    const replay = controller.replay?.transcript;
    controller.replay = undefined;
    let entries = controller.view.transcript.entries;
    const recovered = replay && reconcileAcpReplay(entries, replay.entries, controller.key);
    if (recovered?.confirmedRevision !== undefined) {
      // Replay can confirm the user's prompt without proving that a handoff was included.
      controller.localRevision = Math.max(controller.localRevision, recovered.confirmedRevision);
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
    controller.setupUpdates = [];
    const connection = reconnected ? "reconnected" : session.acp.sessionId ? "replaced" : "new";
    publish(controller, { phase: "ready", transcript, connection });
    persistConversation(controller);
  } catch (error) {
    await endProcess(controller, error);
  } finally {
    clearTimeout(timer);
  }
}

async function setupSession(controller: Controller, session: Session, cwd: string) {
  const { agentCapabilities, authMethods } = await controller.client.initialize();
  controller.authMethods = authMethods;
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
  const methods: ("session/load" | "session/resume")[] = [];
  if (agentCapabilities.loadSession) methods.push("session/load");
  if (agentCapabilities.sessionCapabilities?.resume) methods.push("session/resume");
  for (const method of methods) {
    if (!previous) break;
    controller.replay = { sessionId: previous, transcript: createTranscript() };
    try {
      return { session: await controller.client.reconnectSession(method, previous, cwd, supported), reconnected: true };
    } catch (error) {
      controller.replay = undefined;
      // Retry transport and auth failures with the saved ID. Only a missing method
      // or missing session can use the current connection to create a fresh ID.
      if (!(error instanceof AcpRequestError)) throw error;
      if (error.code === -32601) continue;
      if (!isAcpSessionMissing(error, previous)) throw error;
      break;
    }
  }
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

function currentLauncherKey(session: Session): string {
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
      void acpWrite(id, line).catch((error) => endProcess(controller, error));
    },
    {
      onSessionUpdate(sessionId, update) {
        if (controller.replay?.sessionId === sessionId) {
          controller.replay.transcript = applyUpdate(controller.replay.transcript, update);
        } else if (controller.sessionId === sessionId) {
          updateSession(controller, update);
        } else if ((controller.view.phase === "starting" || controller.clearing) && (
          update.sessionUpdate === "available_commands_update" ||
          update.sessionUpdate === "config_option_update" ||
          update.sessionUpdate === "current_mode_update"
        )) {
          controller.setupUpdates = [...controller.setupUpdates.slice(-31), { sessionId, update }];
        }
      },
      onPermissionRequest: (request, context) => requestPermission(controller, request, context),
      onProtocolError: (detail) => notice(controller, { key: "acp.protocolError", detail }),
    },
  );
  const entries = priorEntries ? archiveAcpEntries(priorEntries) : restoreAcpHistory(conversation.history);
  const controller: Controller = {
    id, client, key, agent, revision: conversation.revision, seenRevision, localRevision, previousAgent, loginMethodId,
    view: { ...blank, transcript: { ...createTranscript(), entries } },
    turn: initialTurnState, permissions: [], setupUpdates: [],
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

export type AcpSendResult = { ok: true } | { ok: false; reason: "not_ready" | "busy" | "exited" | "handoff_changed" };

export async function setAcpSessionConfig(id: string, configId: string, value: string): Promise<boolean> {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || !controller.sessionId) return false;
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return false;
  const option = controller.view.transcript.configOptions?.find((item) => item.id === configId);
  if (option?.type !== "select") return false;
  if (option.currentValue === value) return true;
  if (!option.options.some((item) => "options" in item
    ? item.options.some((choice) => choice.value === value)
    : item.value === value)) return false;

  const sessionId = controller.sessionId;
  return applyConfigChange(controller, async () => {
    const result = await controller.client.setConfigOption(sessionId, configId, value);
    return { sessionUpdate: "config_option_update", configOptions: result.configOptions };
  });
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
    if (isCurrent()) publish(controller, { configPending: false });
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
  handoff: string | null;
  files?: readonly AcpFileLink[];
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
  const blocks: ContentBlock[] = [];
  if (handoff) blocks.push({ type: "text", text: handoff });
  if (text.trim() || files.length === 0) blocks.push({ type: "text", text });
  blocks.push(...files);
  controller.revision += 1;
  const transcript = attributeAcpEntries(
    appendUserPrompt(controller.view.transcript, cleanAcpText(text), files), controller.agent, controller.key, controller.revision,
  );
  publish(controller, { transcript });
  persistConversation(controller);
  store.setGoal(id, cleanAcpText(text.trim() ? text : files.map((file) => file.name).join(", ")), Date.now());
  syncTurn(controller, { type: "prompt-sent" });
  void controller.client.prompt(controller.sessionId, blocks).then((result) => {
    if (controller.view.phase !== "ready" || controllers.get(id) !== controller) return;
    for (const permission of [...controller.permissions]) permission.finish(CANCELLED);
    if (result.stopReason !== "cancelled" || !handoff) {
      if (!pending || handoff) controller.seenRevision = controller.revision;
      controller.localRevision = controller.revision;
    }
    persistConversation(controller);
    store.setLastReply(id, lastAgentReply(controller.view.transcript), Date.now());
    syncTurn(controller, { type: "prompt-finished", stopReason: result.stopReason });
    if (controller.turn.errorMessage) notice(controller, { key: "acp.turnError", detail: controller.turn.errorMessage });
  }, (error) => {
    if (controller.view.phase !== "ready" || controllers.get(id) !== controller) return;
    for (const permission of [...controller.permissions]) permission.finish(CANCELLED);
    persistConversation(controller);
    const message = truncateDisplayText(cleanAcpText(String(error)), 1_000);
    syncTurn(controller, { type: "prompt-failed", message });
    notice(controller, { key: "acp.turnError", detail: message });
  });
  return { ok: true };
}

export function cancelAcpTurn(id: string): void {
  const controller = controllers.get(id);
  if (controller?.view.busy && controller.sessionId) controller.client.cancel(controller.sessionId);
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
    controller.sessionId = result.sessionId;
    controller.seenRevision = controller.revision;
    controller.localRevision = controller.revision;
    if (controller.previousAgent) {
      controller.previousAgent = {
        ...controller.previousAgent,
        launch: { ...controller.previousAgent.launch, sessionId: undefined },
      };
    }
    controller.turn = initialTurnState;
    const store = useSessionStore.getState();
    store.setAcpSessionId(id, result.sessionId);
    store.resetAcpConversation(id, { ...EMPTY_CONVERSATION, activeKey: controller.key, revision: controller.revision });
    store.clearApproval(id);
    publish(controller, { transcript, notices: [], connection: "new", turnStartedAt: undefined });
    persistConversation(controller);
    return true;
  } catch (error) {
    if (isCurrent()) notice(controller, { key: "acp.clearError", detail: truncateDisplayText(cleanAcpText(String(error)), 1_000) });
    return false;
  } finally {
    controller.clearing = false;
    controller.setupUpdates = [];
    if (isCurrent()) publish(controller, { configPending: false });
  }
}

export function selectAcpPermission(id: string, permission: PermissionView, optionId: string): boolean {
  const pending = controllers.get(id)?.permissions[0];
  if (!pending || pending.view !== permission || !permission.options.some((option) => option.optionId === optionId)) {
    return false;
  }
  pending.finish({ outcome: "selected", optionId });
  return true;
}

export function respondAcpPermission(id: string, action: "approve" | "reject"): boolean {
  const permission = controllers.get(id)?.view.permission;
  const kind = action === "approve" ? "allow_once" : "reject_once";
  const option = permission?.options.find((item) => item.kind === kind);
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

export function chooseAcpPermission({ sessionId, promptId, index }: PromptSelection): boolean {
  const pending = controllers.get(sessionId)?.permissions[0];
  if (!pending || pending.promptId !== promptId || !Number.isInteger(index)) return false;
  const option = notificationOptions(pending.view)[index];
  return !!option && selectAcpPermission(sessionId, pending.view, option.optionId);
}

function disposeController(controller: Controller): Promise<void> {
  if (controller.cleanup) return controller.cleanup;
  controller.client.dispose();
  controller.cleanup = controller.spawning
    ? controller.spawning.catch(() => {}).then(() => acpKill(controller.id)).catch(() => {})
    : Promise.resolve();
  return controller.cleanup;
}

export function stopAcp(id: string): void {
  const controller = controllers.get(id);
  if (!controller) return;
  controllers.delete(id);
  controller.closing = true;
  void disposeController(controller);
}
