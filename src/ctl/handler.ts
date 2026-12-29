// helm-ctl 請求的處理（副作用那一半）：驗證 → 解析 target → 授權（preflight.ts，
// 純函式）→ 執行 → ctlReply。
//
// 不變量：每個請求一定得到回覆。任何例外都轉成 ok:false 回去 —— 前端不回，Rust
// 只能等到期限才回 unavailable，腳本會誤以為 Helm 沒在跑。
import { useSessionStore, type Session } from "../store/sessions";
import { acpTurnError, holdAcpWait, sendAcpPrompt } from "../acp/runtime";
import { getProgramStatus } from "../store/scanState";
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
import type { CtlFailure, CtlRequest, CtlResponse } from "./protocol";
import { preflight } from "./preflight";
import { checkApprovalState } from "./authorize";
import { findLauncher, findWorkspace } from "./lookup";
import { notFoundFailure } from "./resolveTarget";
import { toPublicSession, type PublicSession } from "./sessionView";
import {
  cannotFinish,
  evaluateChildren,
  evaluateChildrenSince,
  goneMatches,
  matchesWait,
  type WaitView,
} from "./waitFor";
import { encodeKeys } from "./keys";
import { onTerminalOutput, terminalOutput } from "./terminalOutput";
import { sendAuditEntry } from "./auditFormat";
import { recordCtlAudit } from "./audit";
import { nameTakenFailure } from "./names";
import { childrenOf, moveToEnd, treeLeafFirst } from "./lineage";
import { launcherForCommand, PROMPT_TIMEOUT_DEFAULT_MS } from "./firstMessage";
import { startFirstMessageJob } from "./firstMessageJob";
import {
  currentInfluence,
  currentNames,
  currentSpawnedBy,
  currentTick,
  endedAtOf,
  exitCodeOf,
  firstMessageOf,
  nameOf,
  onCtlRuntimeChange,
  promptSeqOf,
  recentlyClosedIds,
  recentlyClosedNames,
  recordSendInfluence,
  recordSpawn,
  sharedIds,
  spawnedByOf,
  startCtlRuntime,
  stateBookOf,
} from "./runtime";
import { typeText, type TypeResult } from "./typeText";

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
    firstMessage: firstMessageOf(s.id),
    error: acpTurnError(s.id) ?? null,
    shared: sharedIds().has(s.id),
    exitCode: exitCodeOf(s.id),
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

/** 以此刻的狀態檢查請求。中間有 await 時要重做一次，不能沿用先前的授權結果。 */
function check(callerId: string, cmd: unknown, args: unknown) {
  const { sessions, activeId } = useSessionStore.getState();
  const settings = useSettingsStore.getState();
  return preflight(cmd, args, {
    sessions,
    activeId,
    callerId,
    permissions: {
      ctlAllowControl: settings.ctlAllowControl,
      ctlAllowApproval: settings.ctlAllowApproval,
      ctlAllowRead: settings.ctlAllowRead,
    },
    influence: currentInfluence(),
    closedIds: recentlyClosedIds(),
    names: currentNames(),
    closedNames: recentlyClosedNames(),
    spawnedBy: currentSpawnedBy(),
    sharedIds: sharedIds(),
  });
}

async function execute(callerId: string, cmd: unknown, args: unknown): Promise<CtlResponse> {
  let pre = check(callerId, cmd, args);
  if (pre.ok && pre.targetId !== null && (pre.req.cmd === "send" || pre.req.cmd === "keys")) {
    // 先讓送出前的輸出進緩衝區，回傳的 outputCursor 才不會把它們算成送出後的。
    await terminalOutput(pre.targetId)?.settle();
    pre = check(callerId, cmd, args);
  }
  if (!pre.ok) return fail(pre.failure);
  const { req, targetId } = pre;

  if (req.cmd === "wait") {
    // 等 worker 的期間呼叫者仍算工作中。等自己時不算，否則永遠等不到 done。
    const release = targetId === callerId ? () => {} : holdAcpWait(callerId);
    const waiting =
      "children" in req
        ? runWaitChildren(req, callerId)
        : "output" in req
          ? runWaitOutput(req, targetId!)
          : runWait(req, targetId!, pre.gone);
    return waiting.finally(release);
  }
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
    case "keys":
      return runKeys(req, target, callerId);
    case "read":
      return runRead(req, target, callerId);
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
    case "close":
      return runClose(target, req.tree, callerId);
    case "approve":
    case "reject": {
      const blocked = checkApprovalState(target, req.seq, promptSeqOf(target.id));
      if (blocked) return fail(blocked);
      const prompt = target.pendingApproval ?? "";
      // 直接走 ApprovalPanel 同一個函式：markApprovalAnswered、clearNotifyDedupe
      // 等副作用和使用者親手按完全一樣。
      if (!respondApproval(target.id, target.agentId, req.cmd === "approve")) {
        return fail({ code: "invalid_state", message: "The requested approval option is unavailable" });
      }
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
  const launcher: ReturnType<typeof resolveLauncher> =
    req.command !== undefined
      ? { ok: true, launcher: launcherForCommand(req.command) }
      : resolveLauncher(req.launcher);
  if (!launcher.ok) return fail(launcher.failure);
  if (req.cwd !== undefined && !(await dirExists(req.cwd))) {
    // 不像還原流程那樣退回 $HOME：腳本應該明確失敗，而不是讓 agent 在錯的 repo 啟動。
    return fail({ code: "bad_request", message: `Directory does not exist: ${req.cwd}` });
  }
  // 上面的 await 期間目標 Space 可能已被刪除：拒絕，而不是開到別的地方。
  // 只比對 id：findWorkspace 也比對名稱，同名的另一個 Space 會讓它誤放行。
  if (workspaceId !== undefined &&
      !useWorkspaceStore.getState().workspaces.some((w) => w.id === workspaceId)) {
    return fail({ code: "not_found", message: `No workspace matches ${workspaceId}` });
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
  recordSpawn(callerId, id, req.name, req.shared);
  recordCtlAudit({
    action: "new",
    callerTitle: callerTitle(callerId),
    target: { id, title: findSession(id)?.title ?? id.slice(0, 8) },
  });
  if (req.prompt !== undefined) {
    startFirstMessageJob(callerId, id, req.prompt, req.promptTimeoutMs ?? PROMPT_TIMEOUT_DEFAULT_MS);
  }
  // 0 = 從頭算起：終端機還沒掛載，之後的輸出全都在它後面。
  return ok({ id, name: req.name ?? null, firstMessage: firstMessageOf(id), outputCursor: outputCursorOf(id) });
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
  return ok({ id, name: req.name ?? null, outputCursor: outputCursorOf(id) });
}

/** 目前輸出結尾的游標；ACP 沒有終端機輸出，為 null。 */
function outputCursorOf(id: string): number | null {
  if (findSession(id)?.kind === "acp") return null;
  return terminalOutput(id)?.mark() ?? 0;
}

const NO_TERMINAL: CtlFailure = { code: "invalid_state", message: "An ACP session has no terminal" };

async function runKeys(
  req: Extract<CtlRequest, { cmd: "keys" }>,
  target: Session,
  callerId: string,
): Promise<CtlResponse> {
  if (target.kind === "acp") return fail(NO_TERMINAL);
  if (target.status === "exited") {
    return fail({ code: "invalid_state", message: "This session has exited" });
  }
  const data = encodeKeys(req.keys, terminalOutput(target.id)?.applicationCursorKeys() ?? false);
  if (data === null) return fail({ code: "bad_request", message: "Invalid argument: keys" });
  const before = stateBookOf(target.id).seq;
  const outputCursor = outputCursorOf(target.id);
  await ptyWrite(target.id, data, true);
  recordSendInfluence(callerId, target.id);
  recordCtlAudit({
    action: "keys",
    callerTitle: callerTitle(callerId),
    target: { id: target.id, title: target.title },
    count: req.keys.length,
  });
  return ok({ id: target.id, stateSeq: before, outputCursor });
}

async function runRead(
  req: Extract<CtlRequest, { cmd: "read" }>,
  target: Session,
  callerId: string,
): Promise<CtlResponse> {
  if (target.kind === "acp") return fail(NO_TERMINAL);
  const terminal = terminalOutput(target.id);
  await terminal?.settle();
  const text = terminal?.tail(req.lines) ?? "";
  recordCtlAudit({
    action: "read",
    callerTitle: callerTitle(callerId),
    target: { id: target.id, title: target.title },
    count: text === "" ? 0 : text.split("\n").length,
  });
  return ok({ id: target.id, text });
}

async function runSend(
  req: Extract<CtlRequest, { cmd: "send" }>,
  target: Session,
  callerId: string,
): Promise<CtlResponse> {
  if (target.status === "exited") {
    return fail({ code: "invalid_state", message: "This session has exited" });
  }
  // 寫入「之前」的值：`send --wait done` 拿它當 after，比對的是送出之後才發生的
  // 邊緣，送出當下殘留的上一輪 done 不會讓 wait 立刻返回。
  const before = stateBookOf(target.id).seq;
  const outputCursor = outputCursorOf(target.id);
  let typed: TypeResult = "ok";
  if (target.kind === "acp") {
    if (target.agentState === "waiting") {
      return fail({ code: "invalid_state", message: "The ACP agent is waiting for a decision or an answer in Helm" });
    }
    const result = sendAcpPrompt(target.id, req.text);
    if (!result.ok) {
      const messages = {
        not_ready: "The ACP agent is still waiting to start",
        busy: "The ACP agent is already handling a prompt",
        exited: "The ACP agent has exited",
        handoff_changed: "The ACP handoff changed before sending",
        image_unsupported: "The ACP agent does not accept images",
        too_large: "The ACP prompt is too large",
      };
      return fail({ code: "invalid_state", message: messages[result.reason] });
    }
  } else {
    typed = await typeText(target.id, req.text, req.paste, req.enter);
  }
  recordSendInfluence(callerId, target.id);
  // 稽核只記長度：送出的文字可能是密碼，不能留在通知中心與 events.jsonl。
  recordCtlAudit(
    sendAuditEntry(req, callerTitle(callerId), { id: target.id, title: target.title }),
  );
  if (typed !== "ok") {
    return fail({
      code: "invalid_state",
      message: typed === "exited"
        ? "This session exited before Enter was pressed"
        : "A prompt appeared before Enter was pressed; the text was typed but not submitted",
    });
  }
  // id 是解析後的完整 session id：CLI 的 `send --wait` 拿它去等，`@active` 這類
  // 參照才不會在送出與等待之間被重新解析成另一個 session。
  return ok({ id: target.id, stateSeq: before, outputCursor });
}

/**
 * 關閉 session（和側欄 / pane 標題列的關閉鈕同一條路徑：移出 store → Pane 卸載 →
 * Terminal cleanup 呼叫 ptyKill，PTY 確實被結束）。tree 時連同子孫由葉往根關，
 * 呼叫者若在其中就最後關 —— 先關掉自己，後面的就關不完了（§12.3 ③）。
 */
function runClose(target: Session, tree: boolean, callerId: string): CtlResponse {
  // 先記名稱再關：close @self 時呼叫者就是 target，關掉之後就查不到了。
  const caller = callerTitle(callerId);
  const alive = useSessionStore.getState().sessions.map((s) => s.id);
  const order = tree
    ? moveToEnd(treeLeafFirst(currentSpawnedBy(), alive, target.id), callerId)
    : [target.id];
  const closed: string[] = [];
  for (const id of order) {
    const sess = findSession(id);
    if (!sess) continue;
    useSessionStore.getState().closeSession(id);
    closed.push(id);
    recordCtlAudit({ action: "close", callerTitle: caller, target: { id, title: sess.title } });
  }
  return ok({ closed });
}

function waitViewOf(s: Session): WaitView {
  const book = stateBookOf(s.id);
  return {
    state: s.agentState,
    stateSeq: book.seq,
    lastEntered: book.lastEntered,
    exited: s.status === "exited",
    failed: s.agentState === "error" && (s.kind === "acp" || getProgramStatus(s.id)?.state === "error"),
    firstMessage: firstMessageOf(s.id),
  };
}

/** `wait --until done` 等不到了。訊息只能用 ASCII（見 §11.5）；完整原因在 `get --json` 的 error。 */
function failedResponse(failed: readonly Session[]): CtlResponse {
  const details = failed.map((s) => {
    const label = nameOf(s.id) ?? s.id;
    if (s.status === "exited") return `Session ${label} exited before it was done`;
    const reason = acpTurnError(s.id)?.replace(/\s+/g, " ").replace(/[^\x20-\x7e]+/g, "?");
    return `Session ${label} stopped with an error${reason ? `: ${reason}` : ""}`;
  });
  return fail({ code: "failed", message: details.join("; ") });
}

/**
 * 長輪詢的共用骨架：每次執行期記帳更新時呼叫 `check`，回傳非 null 就以它回覆；
 * pollMs 到期時以 `onTimeout()` 回覆。check 丟出的例外轉成 internal。
 */
function longPoll(
  pollMs: number,
  check: () => CtlResponse | null,
  onTimeout: () => CtlResponse,
  subscribe: (wake: () => void) => () => void = onCtlRuntimeChange,
): Promise<CtlResponse> {
  return new Promise((resolve) => {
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
    const run = (fn: () => CtlResponse | null) => {
      try {
        const response = fn();
        if (response) finish(response);
      } catch (e) {
        finish(internal(String(e)));
      }
    };

    unsubscribe = subscribe(() => run(check));
    timer = setTimeout(() => run(onTimeout), pollMs);
    run(check);
  });
}

/**
 * 長輪詢：條件成立或 pollMs 到期時回覆（到期回 matched:false，CLI 帶同一個
 * after 續等）。session 消失時 exit / finished 算成立，其他條件回 gone。
 */
function runWait(
  req: Extract<CtlRequest, { cmd: "wait"; target: string; until: unknown }>,
  targetId: string,
  goneAtStart: boolean,
): Promise<CtlResponse> {
  const endsOnGone = goneMatches(req.until);
  const goneResponse = (seq: number): CtlResponse =>
    endsOnGone
      ? ok({ matched: true, session: null, stateSeq: seq })
      : fail({ code: "gone", message: `Session ${req.target} has been closed` });
  if (goneAtStart) return Promise.resolve(goneResponse(0));

  let lastSeq = stateBookOf(targetId).seq;
  return longPoll(
    req.pollMs,
    () => {
      const sess = findSession(targetId);
      if (!sess) return goneResponse(lastSeq);
      const view = waitViewOf(sess);
      lastSeq = view.stateSeq;
      if (matchesWait(req.until, view, req.after)) {
        return ok({ matched: true, session: viewOf(sess), stateSeq: view.stateSeq });
      }
      return cannotFinish(req.until, view, req.after) ? failedResponse([sess]) : null;
    },
    () => {
      const sess = findSession(targetId);
      if (!sess) return goneResponse(lastSeq);
      return ok({ matched: false, session: viewOf(sess), stateSeq: stateBookOf(targetId).seq });
    },
  );
}

/** `wait --output` 重新比對的最短間隔：輸出很密時不必每個 chunk 都掃一次緩衝區。 */
const OUTPUT_CHECK_MS = 100;

/**
 * `wait --output`（§12.4 ④）：等游標之後出現指定文字。終端機還沒掛載時照樣等。
 * 程式結束而文字沒出現就立刻回 failed，不等到逾時。
 */
async function runWaitOutput(
  req: Extract<CtlRequest, { cmd: "wait"; output: string }>,
  targetId: string,
): Promise<CtlResponse> {
  const gone = () => fail({ code: "gone", message: `Session ${req.target} has been closed` });
  if (findSession(targetId)?.kind === "acp") return fail(NO_TERMINAL);
  await terminalOutput(targetId)?.settle();
  const since = req.since ?? terminalOutput(targetId)?.mark() ?? 0;
  let drained = false;
  const checkOutput = (wake?: () => void): CtlResponse | null => {
    const sess = findSession(targetId);
    if (!sess) return gone();
    const terminal = terminalOutput(targetId);
    const found = terminal?.find(since, req.output) ?? null;
    if (found === "stale") {
      return fail({ code: "stale", message: "The output cursor is no longer valid; wait again without --since" });
    }
    if (found !== null) {
      return ok({ matched: true, session: viewOf(sess), stateSeq: stateBookOf(targetId).seq, outputCursor: found });
    }
    if (sess.status !== "exited") return null;
    if (!drained && terminal && wake) {
      // 結束事件比最後一批輸出早處理完，先等它們進緩衝區再下結論。
      void terminal.settle().then(() => {
        drained = true;
        wake();
      });
      return null;
    }
    return fail({ code: "failed", message: `Session ${nameOf(targetId) ?? targetId} exited before the output appeared` });
  };
  let wake = () => {};
  return longPoll(
    req.pollMs,
    () => checkOutput(() => wake()),
    () => {
      const sess = findSession(targetId);
      return checkOutput(() => {}) ??
        ok({ matched: false, session: viewOf(sess!), stateSeq: stateBookOf(targetId).seq, outputCursor: since });
    },
    (run) => {
      wake = run;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const later = () => {
        timer ??= setTimeout(() => {
          timer = null;
          run();
        }, OUTPUT_CHECK_MS);
      };
      const stops = [onCtlRuntimeChange(later), onTerminalOutput(targetId, later)];
      return () => {
        if (timer !== null) clearTimeout(timer);
        for (const stop of stops) stop();
      };
    },
  );
}

/**
 * `wait --children`（§12.3 ③）。子 session 的範圍：第一次輪詢（沒有 after）取
 * 呼叫者此刻的子 session；之後以 CLI 帶回的 after 表的鍵為準，只保留確實是呼叫者
 * 開出來的（after 表由腳本端傳來，不能拿它去等別人的 session —— 雖然 wait 本來就
 * 是唯讀，但「我的子 session」這個語意不能被一張表改掉）。
 *
 * 回傳 stateSeqs：第一次輪詢時各子 session 的 seq，CLI 在之後每次輪詢原樣帶回。
 * 另外回傳 cursor：呼叫端下次以 `--since` 帶回，就只看這次之後的變化。
 */
function runWaitChildren(
  req: Extract<CtlRequest, { cmd: "wait"; children: "any" | "all" }>,
  callerId: string,
): Promise<CtlResponse> {
  if (req.since !== undefined) return runWaitChildrenSince(req, req.since, callerId);
  const spawnedBy = currentSpawnedBy();
  const snapshot =
    req.after !== undefined
      ? Object.keys(req.after).filter((id) => spawnedBy.get(id) === callerId)
      : childrenOf(spawnedBy, useSessionStore.getState().sessions.map((s) => s.id), callerId);
  if (snapshot.length === 0) {
    return Promise.resolve(
      fail({ code: "not_found", message: "This session has no child sessions to wait for" }),
    );
  }
  const stateSeqs: Record<string, number> =
    req.after !== undefined
      ? Object.fromEntries(snapshot.map((id) => [id, req.after![id]]))
      : Object.fromEntries(snapshot.map((id) => [id, stateBookOf(id).seq]));

  const evaluate = () => {
    const views = new Map<string, WaitView>();
    const sessions = new Map<string, Session>();
    for (const id of snapshot) {
      const sess = findSession(id);
      if (!sess) continue;
      sessions.set(id, sess);
      views.set(id, waitViewOf(sess));
    }
    const verdict = evaluateChildren(req.until, req.children, snapshot, views, req.after);
    return { verdict, sessions };
  };
  const response = (matched: boolean, v: ReturnType<typeof evaluate>): CtlResponse =>
    ok({
      matched,
      changed: v.verdict.matchedIds.map((id) => viewOf(v.sessions.get(id)!)),
      gone: v.verdict.goneIds,
      stateSeqs,
      cursor: currentTick(),
    });

  return longPoll(
    req.pollMs,
    () => {
      const v = evaluate();
      if (v.verdict.matched) return response(true, v);
      if (v.verdict.impossible && v.verdict.failedIds.length > 0) {
        return failedResponse(v.verdict.failedIds.map((id) => v.sessions.get(id)!));
      }
      if (v.verdict.impossible) {
        return fail({
          code: "gone",
          message:
            req.children === "all"
              ? "A child session was closed before reaching the state"
              : "Every child session was closed before reaching the state",
        });
      }
      return null;
    },
    () => response(false, evaluate()),
  );
}

/** `wait --children --any --since`：每次檢查都重新列出子 session，之後才開的也算。 */
function runWaitChildrenSince(
  req: Extract<CtlRequest, { cmd: "wait"; children: "any" | "all" }>,
  since: number,
  callerId: string,
): Promise<CtlResponse> {
  const evaluate = () => {
    const spawnedBy = currentSpawnedBy();
    const alive = childrenOf(spawnedBy, useSessionStore.getState().sessions.map((s) => s.id), callerId);
    const closed = childrenOf(spawnedBy, recentlyClosedIds(), callerId);
    const children = [...alive, ...closed].map((id) => {
      const sess = findSession(id);
      const book = stateBookOf(id);
      return {
        id,
        view: sess ? { ...waitViewOf(sess), stateSeq: book.changedAt, lastEntered: book.enteredAt } : null,
        endedAt: endedAtOf(id),
      };
    });
    return evaluateChildrenSince(req.until, children, since);
  };
  const response = (matched: boolean, v: ReturnType<typeof evaluate>) =>
    ok({
      matched,
      changed: v.matchedIds.map((id) => viewOf(findSession(id)!)),
      gone: v.goneIds,
      cursor: currentTick(),
    });
  return longPoll(
    req.pollMs,
    () => {
      const v = evaluate();
      if (v.matched) return response(true, v);
      if (!v.impossible) return null;
      if (v.failedIds.length > 0) return failedResponse(v.failedIds.map((id) => findSession(id)!));
      return fail({ code: "gone", message: "No running child session is left to wait for" });
    },
    () => response(false, evaluate()),
  );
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
