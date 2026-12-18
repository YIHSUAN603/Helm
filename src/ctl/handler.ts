// helm-ctl 請求的處理（副作用那一半）：驗證 → 解析 target → 授權（preflight.ts，
// 純函式）→ 執行 → ctlReply。
//
// 不變量：每個請求一定得到回覆。任何例外都轉成 ok:false 回去 —— 前端不回，Rust
// 只能等到期限才回 unavailable，腳本會誤以為 Helm 沒在跑。
import { useSessionStore, type Session } from "../store/sessions";
import { useSettingsStore } from "../store/settings";
import { useWorkspaceStore } from "../store/workspaces";
import { useLayoutStore } from "../store/layout";
import { listLaunchers } from "../agents/registry";
import {
  activateSession,
  newSession,
  respondApproval,
  splitPane,
} from "../commands/actions";
import { ptyWrite } from "../ipc/pty";
import { dirExists } from "../ipc/paths";
import { ctlReply, listenCtlRequest, type CtlRequestEvent } from "../ipc/ctl";
import type { AgentLauncher } from "../agents/types";
import { encodeSendData, type CtlFailure, type CtlRequest, type CtlResponse } from "./protocol";
import { preflight } from "./preflight";
import { checkApprovalState } from "./authorize";
import { findLauncher, findWorkspace } from "./lookup";
import { notFoundFailure } from "./resolveTarget";
import { toPublicSession, type PublicSession } from "./sessionView";
import { matchesWait } from "./waitFor";
import { sendAuditEntry } from "./auditFormat";
import { recordCtlAudit } from "./audit";
import { nameTakenFailure } from "./names";
import { childrenOf } from "./lineage";
import {
  currentInfluence,
  currentNames,
  currentSpawnedBy,
  nameOf,
  onCtlRuntimeChange,
  promptSeqOf,
  recentlyClosedIds,
  recentlyClosedNames,
  recordSendInfluence,
  recordSpawn,
  spawnedByOf,
  startCtlRuntime,
  stateBookOf,
} from "./runtime";

function ok(result: unknown): CtlResponse {
  return { ok: true, result };
}

// 訊息是固定英文（見 protocol.ts 開頭）：不依使用者的介面語言翻譯。
function fail(failure: CtlFailure): CtlResponse {
  return { ok: false, error: { code: failure.code, message: failure.message } };
}

function internal(detail: string): CtlResponse {
  return fail({ code: "internal", message: `Helm internal error: ${detail}` });
}

function findSession(id: string): Session | undefined {
  return useSessionStore.getState().sessions.find((s) => s.id === id);
}

function viewOf(s: Session): PublicSession {
  return toPublicSession(s, {
    activeId: useSessionStore.getState().activeId,
    workspaces: useWorkspaceStore.getState().workspaces,
    stateSeq: stateBookOf(s.id).seq,
    promptSeq: promptSeqOf(s.id),
    name: nameOf(s.id),
    spawnedBy: spawnedByOf(s.id),
  });
}

/** 稽核裡呼叫者的名稱。呼叫者可能已經不在（close @self），退回 id 前 8 碼。 */
function callerTitle(callerId: string): string {
  return findSession(callerId)?.title ?? callerId.slice(0, 8);
}

/** 解析 `--launcher`；沒給時回 undefined（純 shell / recipe 決定）。 */
function resolveLauncher(ref: string | undefined): { ok: true; launcher?: AgentLauncher } | { ok: false; failure: CtlFailure } {
  if (ref === undefined) return { ok: true };
  const found = findLauncher(listLaunchers(), ref);
  return found.ok ? { ok: true, launcher: found.value } : found;
}

async function execute(callerId: string, cmd: unknown, args: unknown): Promise<CtlResponse> {
  const { sessions, activeId } = useSessionStore.getState();
  const settings = useSettingsStore.getState();
  const pre = preflight(cmd, args, {
    sessions,
    activeId,
    callerId,
    permissions: {
      ctlAllowControl: settings.ctlAllowControl,
      ctlAllowApproval: settings.ctlAllowApproval,
    },
    influence: currentInfluence(),
    closedIds: recentlyClosedIds(),
    names: currentNames(),
    closedNames: recentlyClosedNames(),
  });
  if (!pre.ok) return fail(pre.failure);
  const { req, targetId } = pre;

  if (req.cmd === "wait") return runWait(req, targetId!, pre.gone);
  if (req.cmd === "list") return runList(req.workspace, req.children, callerId);
  if (req.cmd === "workspaces") {
    return ok({
      workspaces: useWorkspaceStore
        .getState()
        .workspaces.map((w) => ({ id: w.id, name: w.name, folder: w.folder || null })),
    });
  }
  if (req.cmd === "new") return runNew(req, callerId);

  // 以下指令都帶 target，preflight 已確認它存在。
  const target = findSession(targetId!);
  if (!target) return fail(notFoundFailure(targetId!));

  switch (req.cmd) {
    case "get":
      return ok({ session: viewOf(target) });
    case "split":
      return runSplit(req, target, callerId);
    case "send":
      return runSend(req, target, callerId);
    case "rename": {
      const oldTitle = target.title;
      useSessionStore.getState().renameSession(target.id, req.title);
      const renamed = findSession(target.id) ?? target;
      recordCtlAudit({
        action: "rename",
        callerTitle: callerTitle(callerId),
        target: { id: target.id, title: renamed.title },
        detail: oldTitle,
      });
      return ok({});
    }
    case "focus":
      activateSession(target.id);
      recordCtlAudit({
        action: "focus",
        callerTitle: callerTitle(callerId),
        target: { id: target.id, title: target.title },
      });
      return ok({});
    case "close": {
      // 先記名稱再關：close @self 時呼叫者就是 target，關掉之後就查不到了。
      const caller = callerTitle(callerId);
      // 和側欄 / pane 標題列的關閉鈕同一條路徑：移出 store → Pane 卸載 →
      // Terminal cleanup 呼叫 ptyKill，PTY 確實被結束。
      useSessionStore.getState().closeSession(target.id);
      recordCtlAudit({
        action: "close",
        callerTitle: caller,
        target: { id: target.id, title: target.title },
      });
      return ok({});
    }
    case "approve":
    case "reject": {
      const blocked = checkApprovalState(target, req.seq, promptSeqOf(target.id));
      if (blocked) return fail(blocked);
      const prompt = target.pendingApproval ?? "";
      // 直接走 ApprovalPanel 同一個函式：markApprovalAnswered、clearNotifyDedupe
      // 等副作用和使用者親手按完全一樣。
      respondApproval(target.id, target.agentId, req.cmd === "approve");
      recordCtlAudit({
        action: req.cmd,
        callerTitle: callerTitle(callerId),
        target: { id: target.id, title: target.title },
        detail: prompt,
      });
      return ok({});
    }
  }
  return internal("unhandled command");
}

function runList(workspaceRef: string | undefined, children: boolean, callerId: string): CtlResponse {
  let sessions = useSessionStore.getState().sessions;
  if (children) {
    const ids = new Set(childrenOf(currentSpawnedBy(), sessions.map((s) => s.id), callerId));
    sessions = sessions.filter((s) => ids.has(s.id));
  }
  if (workspaceRef !== undefined) {
    const ws = findWorkspace(useWorkspaceStore.getState().workspaces, workspaceRef);
    if (!ws.ok) return fail(ws.failure);
    sessions = sessions.filter((s) => s.workspaceId === ws.value.id);
  }
  return ok({ sessions: sessions.map(viewOf) });
}

async function runNew(req: Extract<CtlRequest, { cmd: "new" }>, callerId: string): Promise<CtlResponse> {
  let workspaceId: string | undefined;
  if (req.workspace !== undefined) {
    const ws = findWorkspace(useWorkspaceStore.getState().workspaces, req.workspace);
    if (!ws.ok) return fail(ws.failure);
    workspaceId = ws.value.id;
  } else {
    // 預設開在呼叫者所在的 workspace，而不是使用者此刻正在看的那個：腳本跑在
    // api 專案裡，開出來的 worker 卻跑到使用者剛切過去的 web 專案，會讓 recipe
    // 與資料夾都套錯。呼叫者不在時才退回 UI 的規則（聚焦的 workspace）。
    workspaceId = findSession(callerId)?.workspaceId;
  }
  const launcher = resolveLauncher(req.launcher);
  if (!launcher.ok) return fail(launcher.failure);
  if (req.cwd !== undefined && !(await dirExists(req.cwd))) {
    // 不像還原流程那樣退回 $HOME：腳本應該明確失敗，而不是讓 agent 在錯的 repo 啟動。
    return fail({ code: "bad_request", message: `Directory does not exist: ${req.cwd}` });
  }
  // preflight 查過一次，但上面的 await 期間可能有另一個請求拿走了同一個名稱。
  // 從這裡到 recordSpawn 之間沒有 await，所以不會再被搶。
  if (req.name !== undefined && currentNames().has(req.name)) {
    return fail(nameTakenFailure(req.name));
  }
  const id = newSession(launcher.launcher, workspaceId, {
    focus: req.focus,
    cwd: req.cwd,
    title: req.title,
    recipe: req.recipe,
  });
  recordSpawn(callerId, id, req.name);
  recordCtlAudit({
    action: "new",
    callerTitle: callerTitle(callerId),
    target: { id, title: findSession(id)?.title ?? id.slice(0, 8) },
  });
  return ok({ id, name: req.name ?? null });
}

function runSplit(
  req: Extract<CtlRequest, { cmd: "split" }>,
  target: Session,
  callerId: string,
): CtlResponse {
  const launcher = resolveLauncher(req.launcher);
  if (!launcher.ok) return fail(launcher.failure);
  const dir = req.dir === "right" ? "row" : "column";
  const invalid: CtlFailure = { code: "invalid_state", message: "The pane is too small to split" };
  if (!useLayoutStore.getState().canSplitPane(target.id, dir)) return fail(invalid);
  const id = splitPane(target.id, dir, launcher.launcher, { focus: req.focus });
  if (!id) return fail(invalid);
  recordSpawn(callerId, id, req.name);
  recordCtlAudit({
    action: "split",
    callerTitle: callerTitle(callerId),
    target: { id, title: findSession(id)?.title ?? id.slice(0, 8) },
  });
  return ok({ id, name: req.name ?? null });
}

async function runSend(
  req: Extract<CtlRequest, { cmd: "send" }>,
  target: Session,
  callerId: string,
): Promise<CtlResponse> {
  if (target.status === "exited") {
    return fail({ code: "invalid_state", message: "This session's terminal has exited" });
  }
  // 寫入「之前」的值：`send --wait done` 拿它當 after，比對的是送出之後才發生的
  // 邊緣，送出當下殘留的上一輪 done 不會讓 wait 立刻返回。
  const before = stateBookOf(target.id).seq;
  // isUserInput = true（§10 已決定）：等同使用者打字，剛開的空 session 也會因此
  // 被標成已使用，行為和真的打字一致。
  await ptyWrite(target.id, encodeSendData(req.text, req.paste, req.enter), true);
  recordSendInfluence(callerId, target.id);
  // 稽核只記長度：送出的文字可能是密碼，不能留在通知中心與 events.jsonl。
  recordCtlAudit(
    sendAuditEntry(req, callerTitle(callerId), { id: target.id, title: target.title }),
  );
  // id 是解析後的完整 session id：CLI 的 `send --wait` 拿它去等，`@active` 這類
  // 參照才不會在送出與等待之間被重新解析成另一個 session。
  return ok({ id: target.id, stateSeq: before });
}

/**
 * 長輪詢：條件成立或 pollMs 到期時回覆（到期回 matched:false，CLI 帶同一個
 * after 續等）。session 消失時 exit / finished 算成立，其他條件回 gone。
 */
function runWait(
  req: Extract<CtlRequest, { cmd: "wait" }>,
  targetId: string,
  goneAtStart: boolean,
): Promise<CtlResponse> {
  const endsOnGone = req.until === "exit" || req.until === "finished";
  const goneResponse = (seq: number): CtlResponse =>
    endsOnGone
      ? ok({ matched: true, session: null, stateSeq: seq })
      : fail({ code: "gone", message: `Session ${req.target} has been closed` });
  if (goneAtStart) return Promise.resolve(goneResponse(0));

  return new Promise((resolve) => {
    let lastSeq = stateBookOf(targetId).seq;
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (response: CtlResponse) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      unsubscribe?.();
      resolve(response);
    };

    const check = () => {
      try {
        const sess = findSession(targetId);
        if (!sess) {
          finish(goneResponse(lastSeq));
          return;
        }
        const book = stateBookOf(targetId);
        lastSeq = book.seq;
        const view = {
          state: sess.agentState,
          stateSeq: book.seq,
          lastEntered: book.lastEntered,
          exited: sess.status === "exited",
        };
        if (matchesWait(req.until, view, req.after)) {
          finish(ok({ matched: true, session: viewOf(sess), stateSeq: book.seq }));
        }
      } catch (e) {
        finish(internal(String(e)));
      }
    };

    unsubscribe = onCtlRuntimeChange(check);
    timer = setTimeout(() => {
      const sess = findSession(targetId);
      if (!sess) {
        finish(goneResponse(lastSeq));
        return;
      }
      finish(ok({ matched: false, session: viewOf(sess), stateSeq: stateBookOf(targetId).seq }));
    }, req.pollMs);
    check();
  });
}

/** 處理一個 `ctl://request`，保證回覆（除非 payload 連 reqId 都沒有，那就無從回起）。 */
export async function handleCtlRequest(event: CtlRequestEvent): Promise<void> {
  if (!event || typeof event.reqId !== "string") return;
  let response: CtlResponse;
  try {
    response =
      typeof event.caller === "string" && event.caller
        ? await execute(event.caller, event.cmd, event.args)
        : fail({ code: "bad_request", message: "Invalid argument: caller" });
  } catch (e) {
    console.error("[helm-ctl] request failed:", e);
    response = internal(String(e));
  }
  try {
    await ctlReply(event.reqId, response);
  } catch (e) {
    // 只剩 Rust 端不在（純瀏覽器）或 IPC 本身壞掉，這裡沒有別的路可以回了。
    console.error("[helm-ctl] ctl_reply failed:", e);
  }
}

/**
 * bootstrap 呼叫：開始記帳並監聽請求。整段 try/catch —— 純瀏覽器的
 * `npm run dev` 沒有 Tauri runtime，這裡出事絕不能擋到 session 的建立。
 */
export function startCtlBridge(): void {
  try {
    startCtlRuntime();
    listenCtlRequest((event) => void handleCtlRequest(event)).catch(() => {});
  } catch (e) {
    console.error("[helm-ctl] bridge failed to start:", e);
  }
}
