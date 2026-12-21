import { homeDir, isAbsolute, resolve } from "@tauri-apps/api/path";
import { acpKill, acpSpawn, acpStderr, acpWrite } from "../ipc/acp";
import { clearNotifyDedupe } from "../store/notificationRouter";
import type { PromptSelection } from "../store/promptNotifications";
import { useSessionStore } from "../store/sessions";
import { useSettingsStore } from "../store/settings";
import { AcpClient, type PermissionContext } from "./client";
import { cleanAcpText, truncateDisplayText } from "./decode";
import { deriveAcpAgentState, initialTurnState, reduceTurn, shouldMarkInterrupted, type TurnEvent } from "./stateMap";
import {
  appendUserPrompt, applyUpdate, changedFilesFromTool, contextLeftPercent, createTranscript,
  lastAgentReply, planToTasks, usdCost, type Transcript,
} from "./transcript";
import type { PermissionOption, PermissionOutcome, PermissionRequest, SessionUpdate } from "./types";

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

interface Controller {
  id: string;
  client: AcpClient;
  view: AcpViewState;
  turn: typeof initialTurnState;
  permissions: PendingPermission[];
  spawning?: Promise<void>;
  sessionId?: string;
}

const blank: AcpViewState = { phase: "idle", busy: false, transcript: createTranscript(), notices: [] };
const controllers = new Map<string, Controller>();
const listeners = new Map<string, Set<() => void>>();
const CANCELLED = { outcome: "cancelled" } as const;
const STARTUP_TIMEOUT_MS = 30_000;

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

function updateSession(controller: Controller, update: SessionUpdate): void {
  const { id } = controller;
  const transcript = applyUpdate(controller.view.transcript, update);
  publish(controller, { transcript });
  const store = useSessionStore.getState();
  switch (update.sessionUpdate) {
    case "tool_call":
    case "tool_call_update": {
      syncTurn(controller, { type: "update", update });
      const tool = transcript.entries.find((entry) => entry.kind === "tool" && entry.tool.toolCallId === update.toolCallId);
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
  if (controllers.get(id) !== controller || controller.view.phase === "exited") return;
  const starting = controller.view.phase === "starting";
  const spawnError = starting && typeof error === "object" && error !== null && "kind" in error &&
    "message" in error ? error : undefined;
  const message = typeof spawnError?.message === "string" ? spawnError.message : String(error);
  const missingCommand = spawnError?.kind === "commandNotFound";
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
  const stderr = await acpStderr(id).catch(() => "");
  if (controllers.get(id) !== controller) return;
  const details = cleanAcpText([message, ...stderr.trim().split("\n").slice(-8)].join("\n")).trim();
  const needsAuth = /authenticat|unauthori[sz]ed|not logged in|sign in|login required/i.test(details);
  notice(controller, {
    key: starting ? "acp.startError" : "acp.processError",
    detail: truncateDisplayText(details, 3_000),
    hint: missingCommand ? "acp.hintInstall" : needsAuth ? "acp.hintAuth" : undefined,
  });
  await acpKill(id).catch(() => {});
  if (starting && controllers.get(id) === controller) publish(controller, { canRetry: true });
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
      if (controllers.get(id) !== controller || controller.view.phase === "exited") return;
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
    if (controllers.get(id) !== controller || controller.view.phase === "exited") return;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("ACP handshake timed out")), STARTUP_TIMEOUT_MS);
    });
    const result = await Promise.race([
      controller.client.initialize().then(() => controller.client.newSession(cwd)),
      timeout,
    ]);
    if (controllers.get(id) !== controller || getAcpView(id).phase === "exited") return;
    controller.sessionId = result.sessionId;
    useSessionStore.getState().setAcpSessionId(id, result.sessionId);
    publish(controller, { phase: "ready", transcript: createTranscript(result) });
  } catch (error) {
    await endProcess(controller, error);
  } finally {
    clearTimeout(timer);
  }
}

export function startAcp(id: string, retry = false): void {
  const store = useSessionStore.getState();
  const session = store.sessions.find((item) => item.id === id);
  const existing = controllers.get(id);
  if (retry ? !existing?.view.canRetry : existing) return;
  if (session?.kind !== "acp" || !session.acp) return;
  const client = new AcpClient(
    (line) => {
      void acpWrite(id, line).catch((error) => endProcess(controller, error));
    },
    {
      onSessionUpdate(sessionId, update) {
        if (controller.sessionId === sessionId) updateSession(controller, update);
      },
      onPermissionRequest: (request, context) => requestPermission(controller, request, context),
      onProtocolError: (detail) => notice(controller, { key: "acp.protocolError", detail }),
    },
  );
  const controller: Controller = { id, client, view: blank, turn: initialTurnState, permissions: [] };
  controllers.set(id, controller);
  store.setStatus(id, "idle");
  store.setAgentRunning(id, true);
  publish(controller, { phase: "starting" });
  void launch(controller);
}

export type AcpSendResult = { ok: true } | { ok: false; reason: "not_ready" | "busy" | "exited" };

export async function setAcpSessionConfig(id: string, configId: string, value: string): Promise<void> {
  const controller = controllers.get(id);
  if (controller?.view.phase !== "ready" || !controller.sessionId) return;
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return;
  const option = controller.view.transcript.configOptions?.find((item) => item.id === configId);
  if (option?.type !== "select" || option.currentValue === value) return;
  if (!option.options.some((item) => "options" in item
    ? item.options.some((choice) => choice.value === value)
    : item.value === value)) return;

  publish(controller, { configPending: true, configError: undefined });
  const isCurrent = () => controllers.get(id) === controller && controller.view.phase === "ready";
  try {
    const result = await controller.client.setConfigOption(controller.sessionId, configId, value);
    if (isCurrent()) {
      updateSession(controller, { sessionUpdate: "config_option_update", configOptions: result.configOptions });
    }
  } catch (error) {
    if (isCurrent()) publish(controller, { configError: truncateDisplayText(cleanAcpText(String(error)), 1_000) });
  } finally {
    if (isCurrent()) publish(controller, { configPending: false });
  }
}

export function sendAcpPrompt(id: string, text: string): AcpSendResult {
  const controller = controllers.get(id);
  if (controller?.view.phase === "exited") return { ok: false, reason: "exited" };
  if (controller?.view.phase !== "ready" || !controller.sessionId) return { ok: false, reason: "not_ready" };
  if (controller.view.busy || controller.view.permission || controller.view.configPending) return { ok: false, reason: "busy" };
  publish(controller, { transcript: appendUserPrompt(controller.view.transcript, cleanAcpText(text)) });
  const store = useSessionStore.getState();
  store.setGoal(id, cleanAcpText(text), Date.now());
  syncTurn(controller, { type: "prompt-sent" });
  void controller.client.prompt(controller.sessionId, [{ type: "text", text }]).then((result) => {
    if (controller.view.phase !== "ready" || controllers.get(id) !== controller) return;
    for (const permission of [...controller.permissions]) permission.finish(CANCELLED);
    store.setLastReply(id, lastAgentReply(controller.view.transcript), Date.now());
    syncTurn(controller, { type: "prompt-finished", stopReason: result.stopReason });
    if (controller.turn.errorMessage) notice(controller, { key: "acp.turnError", detail: controller.turn.errorMessage });
  }, (error) => {
    if (controller.view.phase !== "ready" || controllers.get(id) !== controller) return;
    for (const permission of [...controller.permissions]) permission.finish(CANCELLED);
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

export function stopAcp(id: string): void {
  const controller = controllers.get(id);
  if (!controller) return;
  controllers.delete(id);
  controller.client.dispose();
  // A close can overtake the invoke reply. Kill after spawn settles so that
  // even a process created just after close gets reaped.
  if (controller.spawning) {
    void controller.spawning.catch(() => {}).then(() => acpKill(id)).catch(() => {});
  }
}
