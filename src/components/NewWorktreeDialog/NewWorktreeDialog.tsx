// 「在新的 git worktree 中開啟」：建立新分支與新工作樹，再以它為 cwd 開 session。
// Helm 只負責建立，不會刪除 worktree、安裝相依套件或複製未版控檔案。
import { useEffect, useRef, useState } from "react";
import { listLaunchers } from "../../agents/registry";
import { openWorktreeSession, worktreeBaseDir } from "../../commands/actions";
import { focusActiveTerminal, handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import {
  gitWorktreeAdd,
  gitWorktreeCheck,
  gitWorktrees,
  gitWorktreeStatus,
  type GitWorktreeProblem,
  type GitWorktreesResult,
} from "../../ipc/git";
import { useUiStore } from "../../store/ui";
import { defaultWorktreeBranch, defaultWorktreePath, worktreeSlug } from "../../worktree/naming";
import "./NewWorktreeDialog.css";

/** 預檢的防抖時間（ms）。 */
const CHECK_DELAY_MS = 250;

export function NewWorktreeDialog({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const dialog = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const [baseDir] = useState(() => useUiStore.getState().worktreeDialogBaseDir ?? worktreeBaseDir(workspaceId));
  const [launchers] = useState(listLaunchers);
  const [repo, setRepo] = useState<GitWorktreesResult | "noFolder" | null>(baseDir ? null : "noFolder");
  const [dirty, setDirty] = useState(false);
  const [name, setName] = useState("");
  // null = 跟著名稱推導；使用者改過就固定。
  const [branchEdit, setBranchEdit] = useState<string | null>(null);
  const [pathEdit, setPathEdit] = useState<string | null>(null);
  const [launcher, setLauncher] = useState("");
  const [start, setStart] = useState("");
  const [checked, setChecked] = useState<{ key: string; problem?: GitWorktreeProblem | null }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  // worktree 已建立但 session 沒開成：不可再按一次建立。
  const [created, setCreated] = useState(false);

  const ok = repo !== null && repo !== "noFolder" && repo.status === "ok" ? repo : null;
  const mainRoot = ok?.worktrees.find((tree) => tree.isMain)?.path;
  const current = ok?.worktrees.find((tree) => tree.path === ok.currentRoot);
  const mainBranch = ok?.primaryBranch && ok.branches.includes(ok.primaryBranch) &&
    ok.primaryBranch !== current?.branch ? ok.primaryBranch : undefined;
  const slug = worktreeSlug(name);
  const branch = branchEdit ?? defaultWorktreeBranch(slug);
  const path = pathEdit ?? (mainRoot ? defaultWorktreePath(mainRoot, slug) : "");
  const complete = Boolean(ok && name.trim() && branch && path);
  const key = JSON.stringify([branch, path, start]);
  const problem = checked?.key === key ? checked.problem : undefined;
  const ready = complete && checked?.key === key && !problem && !created;

  const close = () => {
    if (submitting.current) return;
    useUiStore.getState().setWorktreeWorkspaceId(null);
    requestAnimationFrame(() => {
      if (opener?.isConnected && opener !== document.body) opener.focus();
      else focusActiveTerminal();
    });
  };

  useEffect(() => {
    if (!baseDir) return;
    let live = true;
    void gitWorktrees(baseDir).then(async (result) => {
      if (!live) return;
      setRepo(result);
      if (result.status !== "ok") return;
      const status = await gitWorktreeStatus(result.currentRoot);
      if (live && status.status === "ok") setDirty(status.files.length > 0);
    });
    return () => { live = false; };
  }, [baseDir]);

  useEffect(() => {
    if (!complete || !baseDir) return;
    let live = true;
    const timer = setTimeout(() => {
      void gitWorktreeCheck({ baseDir, branch, path, start: start || undefined }).then((result) => {
        if (live) setChecked({ key, problem: result });
      });
    }, CHECK_DELAY_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [complete, baseDir, branch, path, start, key]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || !baseDir || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    let worktree: string;
    try {
      worktree = await gitWorktreeAdd({ baseDir, branch, path, start: start || undefined });
    } catch (reason) {
      submitting.current = false;
      setBusy(false);
      setError(String(reason));
      return;
    }
    submitting.current = false;
    setBusy(false);
    try {
      openWorktreeSession(launcher === "" ? undefined : launchers[Number(launcher)], workspaceId, {
        cwd: worktree,
        title: name.trim(),
        worktreeBranch: branch,
      });
    } catch (reason) {
      setCreated(true);
      setError(`${t("worktree.sessionFailed", { path: worktree })} ${String(reason)}`);
      return;
    }
    useUiStore.getState().setWorktreeWorkspaceId(null);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (handleDismissKey(event, close)) return;
    if (event.key === "Tab" && dialog.current) trapTabKey(event, dialog.current);
  };

  let unavailable = "";
  if (repo === null) unavailable = t("worktree.loading");
  else if (repo === "noFolder") unavailable = t("worktree.noFolder");
  else if (repo.status === "notARepo") unavailable = t("worktree.notARepo", { path: baseDir ?? "" });
  else if (repo.status === "noGit") unavailable = t("worktree.noGit");
  else if (repo.status === "error") unavailable = repo.message ?? t("worktree.noGit");

  return (
    <div className="worktree-overlay">
      <div className="worktree-backdrop" onClick={close} />
      <div
        ref={dialog}
        className="worktree-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("worktree.title")}
        onKeyDown={onKeyDown}
      >
        <form onSubmit={(event) => void submit(event)}>
          <div className="worktree-header">
            <h2>{t("worktree.title")}</h2>
            {mainRoot && <p className="worktree-hint">{t("worktree.repo", { path: mainRoot })}</p>}
          </div>
          <div className="worktree-body">
            {unavailable && <p className="worktree-unavailable" role="status">{unavailable}</p>}
            <label>
              <span>{t("worktree.name")}</span>
              <input autoFocus value={name} readOnly={busy} spellCheck={false} autoComplete="off"
                placeholder={t("worktree.namePlaceholder")} onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              <span>{t("worktree.launcher")}</span>
              <select value={launcher} onChange={(e) => setLauncher(e.target.value)}>
                <option value="">{t("worktree.shell")}</option>
                {launchers.map((item, index) => (
                  <option key={`${item.label}-${index}`} value={index}>
                    {item.label}{item.acp && !item.label.includes("ACP") ? " (ACP)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("worktree.start")}</span>
              <select value={start} onChange={(e) => setStart(e.target.value)}>
                <option value="">
                  {t("worktree.startHead", { branch: current?.branch ?? current?.head?.slice(0, 7) ?? "HEAD" })}
                </option>
                {mainBranch && <option value={mainBranch}>{t("worktree.startMain", { branch: mainBranch })}</option>}
              </select>
            </label>
            <label>
              <span>{t("worktree.branch")}</span>
              <input value={branch} readOnly={busy} spellCheck={false} autoComplete="off"
                aria-invalid={problem && !problem.startsWith("path") ? true : undefined}
                onChange={(e) => setBranchEdit(e.target.value)} />
            </label>
            <label>
              <span>{t("worktree.path")}</span>
              <input value={path} readOnly={busy} spellCheck={false} autoComplete="off"
                aria-invalid={problem?.startsWith("path") ? true : undefined}
                onChange={(e) => setPathEdit(e.target.value)} />
            </label>
            {name.trim() && !slug && <p className="worktree-error">{t("worktree.badName")}</p>}
            {problem && <p className="worktree-error" role="alert">{t(`worktree.problem.${problem}`)}</p>}
            {dirty && <p className="worktree-warning">{t("worktree.dirty")}</p>}
            <p className="worktree-hint">{t("worktree.cleanup")}</p>
            {busy && <p className="worktree-hint" role="status">{t("worktree.creating")}</p>}
            {error && <p className="worktree-error" role="alert">{error}</p>}
          </div>
          <div className="worktree-footer">
            <button type="button" aria-disabled={busy || undefined} onClick={close}>{t("worktree.cancel")}</button>
            {/* aria-disabled 而非 disabled：進行中焦點要留在對話框內。 */}
            <button type="submit" className="primary" aria-disabled={!ready || busy || undefined}>
              {t("worktree.create")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
