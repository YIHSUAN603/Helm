import { useEffect, useState } from "react";
import {
  installClaudeHooks,
  installClaudeStatusline,
  integrationStatus,
  codexHooksSnippet,
  type CodexHooksSnippet,
  type IntegrationStatus,
} from "../../ipc/integrations";
import { useT } from "../../i18n";

// Codex 開啟 OSC 9 通知所需的 config.toml 片段（Helm 不自動改寫 TOML，
// 由使用者複製貼上；預設 auto 只對白名單終端發 OSC 9、且 focused 時不發）。
const CODEX_OSC9_SNIPPET = `[tui]
notifications = true
notification_method = "osc9"
notification_condition = "always"`;

// Agent 整合分頁：查詢/一鍵安裝 Claude Code hooks 與 statusline 轉發，
// Codex 顯示可複製的 config / hooks 片段。查無狀態時顯示提示。
export function IntegrationSection() {
  const t = useT();
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"osc9" | "hooks" | null>(null);
  const [hooksSnippet, setHooksSnippet] = useState<CodexHooksSnippet | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void integrationStatus().then((result) => {
      setStatus(result);
      setLoading(false);
    });
  }, []);

  if (!status) {
    return (
      <p className="settings-hint" role="status">
        {t(loading ? "settings.integrationLoading" : "settings.integrationUnavailable")}
      </p>
    );
  }

  const install = (fn: () => Promise<void>) => {
    setError(null);
    fn()
      .then(() => integrationStatus().then(setStatus))
      .catch((e) => setError(String(e)));
  };

  async function copyCodexSettings(kind: "osc9" | "hooks") {
    setError(null);
    setCopied(null);
    try {
      let text = CODEX_OSC9_SNIPPET;
      if (kind === "hooks") {
        const snippet = await codexHooksSnippet();
        setHooksSnippet(snippet);
        if (!snippet) {
          setStatus(await integrationStatus());
          return;
        }
        text = snippet.snippet;
      }
      await navigator.clipboard.writeText(text);
      setCopied(kind);
    } catch (error) {
      setError(String(error));
    }
  }

  return (
    <>
      <section className="settings-group" aria-labelledby="settings-integration-claude">
        <h2 id="settings-integration-claude" className="settings-group-title">Claude Code</h2>

        <div className="settings-row">
          <span>{t("settings.integrationClaudeHooks")}</span>
          {status.claudeHooks ? (
            <span>{t("settings.integrationInstalled")}</span>
          ) : (
            <button
              className="settings-update-install"
              title={t("settings.integrationClaudeHooksHint")}
              onClick={() => install(installClaudeHooks)}
            >
              {t("settings.integrationInstall")}
            </button>
          )}
        </div>

        <div className="settings-row">
          <span>{t("settings.integrationClaudeStatusline")}</span>
          {status.claudeStatusline === "helm" ? (
            <span>{t("settings.integrationInstalled")}</span>
          ) : status.claudeStatusline === "other" ? (
            <span>{t("settings.integrationManual")}</span>
          ) : (
            <button
              className="settings-update-install"
              title={t("settings.integrationClaudeHooksHint")}
              onClick={() => install(installClaudeStatusline)}
            >
              {t("settings.integrationInstall")}
            </button>
          )}
        </div>
        {(!status.claudeHooks || status.claudeStatusline === "none") && (
          <p className="settings-hint">{t("settings.integrationClaudeHooksHint")}</p>
        )}
      </section>

      <section className="settings-group" aria-labelledby="settings-integration-codex">
        <h2 id="settings-integration-codex" className="settings-group-title">Codex</h2>
        <div className="settings-row">
          <span>{t("settings.integrationCodexOsc9")}</span>
          {status.codexOsc9 ? (
            <span>{t("settings.integrationConfigured")}</span>
          ) : (
            <button
              className="settings-update-install"
              onClick={() => void copyCodexSettings("osc9")}
            >
              {copied === "osc9" ? t("settings.integrationCopied") : t("settings.integrationCopy")}
            </button>
          )}
        </div>
        {!status.codexOsc9 && (
          <>
            <p className="settings-hint">
              {t("settings.integrationCodexHint", {
                path: status.codexConfigPath ?? "~/.codex/config.toml",
              })}
            </p>
            <details className="settings-disclosure">
              <summary>{t("settings.integrationShowConfig")}</summary>
              <pre className="settings-snippet">{CODEX_OSC9_SNIPPET}</pre>
            </details>
          </>
        )}

        {/* Codex hooks：片段由 Rust 產生（Windows 要先寫轉發腳本、指令裡含它的路徑），
            產生時順便複製。Codex 另有 hook 信任審核，Helm 讀不到，只能提示。 */}
        <div className="settings-row">
          <span>{t("settings.integrationCodexHooks")}</span>
          {status.codexHooks ? (
            <span>
              {t(status.codexHooksDisabled
                ? "settings.integrationCodexHooksDisabledLabel"
                : "settings.integrationConfigured")}
            </span>
          ) : (
            <button
              className="settings-update-install"
              onClick={() => void copyCodexSettings("hooks")}
            >
              {copied === "hooks" ? t("settings.integrationCopied") : t("settings.integrationCopy")}
            </button>
          )}
        </div>
        {!status.codexHooks && !hooksSnippet && (
          <p className="settings-hint">{t("settings.integrationCodexHooksDestination")}</p>
        )}
        {!status.codexHooks && hooksSnippet && (
          <>
            <p className="settings-hint">
              {t("settings.integrationCodexHooksHint", { path: hooksSnippet.path })}
            </p>
            <details className="settings-disclosure">
              <summary>{t("settings.integrationShowConfig")}</summary>
              <pre className="settings-snippet">{hooksSnippet.snippet}</pre>
            </details>
          </>
        )}
        {status.codexHooksDisabled && (
          <p className="settings-hint">{t("settings.integrationCodexHooksDisabled")}</p>
        )}
        {(status.codexHooks || hooksSnippet) && (
          <p className="settings-hint">{t("settings.integrationCodexHooksTrust")}</p>
        )}
      </section>

      {error && <p className="settings-error" role="alert">{error}</p>}
    </>
  );
}
