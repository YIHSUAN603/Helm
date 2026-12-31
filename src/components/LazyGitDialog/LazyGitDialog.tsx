import { useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { displayFolderPath } from "../../store/launchFolder";
import { Terminal } from "../Terminal/Terminal";
import "./LazyGitDialog.css";

interface LazyGitDialogProps {
  id: string;
  path?: string;
  message?: string;
  onClose: () => void;
}

export function LazyGitDialog({ id, path, message, onClose }: LazyGitDialogProps) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [failure, setFailure] = useState<"spawn" | number | null>(null);
  const running = !!path && failure === null;

  // Make the background inert and give xterm a measurable grid before it opens.
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useLayoutEffect(() => {
    if (!running) closeButton.current?.focus();
  }, [running]);

  return (
    <dialog
      ref={dialog}
      className="lazygit-dialog"
      aria-label="LazyGit"
      data-toggle-command="git:open-lazygit"
      data-pty-id={id}
      onCancel={(event) => {
        // Escape belongs to the running TUI, including its nested dialogs.
        event.preventDefault();
        if (!running) onClose();
      }}
      onMouseDown={(event) => {
        // A backdrop click must neither terminate LazyGit nor blur its input.
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
      <header onMouseDown={(event) => event.preventDefault()}>
        <strong>LazyGit</strong>
        <span className="lazygit-path" title={path}>{path && displayFolderPath(path, 72)}</span>
        {typeof failure === "number" && (
          <span className="lazygit-exit" role="alert">{t("lazygit.exited", { code: failure })}</span>
        )}
        <button
          ref={closeButton}
          type="button"
          className="icon-btn"
          aria-label={t("lazygit.close")}
          title={t("lazygit.close")}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      {path ? (
        <Terminal
          id={id}
          cwd={path}
          program="lazygit"
          focused={running}
          visible
          streamEnabled={false}
          onSpawnError={() => setFailure("spawn")}
          onExit={(code) => {
            // EOF can arrive before the native PTY has an exit status.
            if (code === 0 || code === null) onClose();
            else setFailure(code);
          }}
        />
      ) : (
        <div className="lazygit-message" role={message ? "alert" : "status"}>
          {message ?? t("files.loading")}
        </div>
      )}
    </dialog>
  );
}
