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

// Agent 整合分頁：查詢/一鍵安裝 Claude Code hooks 與 statusline 轉發，
// Codex 顯示可複製的 hooks 片段。查無狀態時顯示提示。
// 狀態與審批不需要這裡的任何項目（兩者都以 OSC 7501 自行回報），所以每一項都
// 標成選用，並寫明裝了多得到什麼。
export function IntegrationSection() {
  const t = useT();
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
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

  async function copyCodexHooks() {
    setError(null);
    setCopied(false);
    try {
      const snippet = await codexHooksSnippet();
      setHooksSnippet(snippet);
      if (!snippet) {
        setStatus(await integrationStatus());
        return;
      }
      await navigator.clipboard.writeText(snippet.snippet);
      setCopied(true);
    } catch (error) {
      setError(String(error));
    }
  }

  return (
    <>
      <p className="settings-hint">{t("settings.integrationsHint")}</p>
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
        <p className="settings-hint">{t("settings.integrationClaudeHooksAdds")}</p>

        {/* 只有手機操作需要；已裝的整合仍算完整，所以另列一項、只講手機。 */}
        {status.claudeHooks && !status.claudePermissionHook && (
          <>
            <div className="settings-row">
              <span>{t("settings.integrationClaudePhoneHook")}</span>
              <button
                className="settings-secondary"
                title={t("settings.integrationClaudeHooksHint")}
                onClick={(e) => {
                  // 裝好後這顆按鈕會消失；焦點掉到 body 時對話框的 Esc 會失效。
                  e.currentTarget.closest<HTMLElement>('[role="tabpanel"]')?.focus();
                  install(async () => {
                    await installClaudeHooks();
                    if (!(await integrationStatus())?.claudePermissionHook) {
                      throw t("settings.integrationClaudePhoneHookFailed");
                    }
                  });
                }}
              >
                {t("settings.integrationClaudePhoneHookAdd")}
              </button>
            </div>
            <p className="settings-hint">{t("settings.integrationClaudePhoneHookAdds")}</p>
          </>
        )}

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
        <p className="settings-hint">{t("settings.integrationClaudeStatuslineAdds")}</p>
        {(!status.claudeHooks || status.claudeStatusline === "none") && (
          <p className="settings-hint">{t("settings.integrationClaudeHooksHint")}</p>
        )}
      </section>

      <section className="settings-group" aria-labelledby="settings-integration-codex">
        <h2 id="settings-integration-codex" className="settings-group-title">Codex</h2>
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
              onClick={() => void copyCodexHooks()}
            >
              {copied ? t("settings.integrationCopied") : t("settings.integrationCopy")}
            </button>
          )}
        </div>
        <p className="settings-hint">{t("settings.integrationCodexHooksAdds")}</p>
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
