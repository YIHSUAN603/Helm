// 設定 → Agent 整合 → 「腳本控制」區塊（helm-ctl，docs/scripting-design.md §5）。
// 各開關的生效時機不同，說明文字必須講清楚：總開關只在 PTY spawn 時讀（已在
// 跑的終端機不受影響），控制、讀取與審批則在每次收到請求時讀（改了立即生效）。
import { useSettingsStore } from "../../store/settings";
import { useT } from "../../i18n";

export function ScriptControlSection() {
  const t = useT();
  const ctlEnabled = useSettingsStore((s) => s.ctlEnabled);
  const ctlAllowControl = useSettingsStore((s) => s.ctlAllowControl);
  const ctlAllowApproval = useSettingsStore((s) => s.ctlAllowApproval);
  const ctlAllowRead = useSettingsStore((s) => s.ctlAllowRead);
  const setCtlEnabled = useSettingsStore((s) => s.setCtlEnabled);
  const setCtlAllowControl = useSettingsStore((s) => s.setCtlAllowControl);
  const setCtlAllowApproval = useSettingsStore((s) => s.setCtlAllowApproval);
  const setCtlAllowRead = useSettingsStore((s) => s.setCtlAllowRead);

  return (
    <section className="settings-group" aria-labelledby="settings-script-control">
      <h2 id="settings-script-control" className="settings-group-title">
        {t("settings.ctlSection")}
      </h2>
      <p className="settings-hint">{t("settings.ctlHint")}</p>
      <label className="settings-row settings-subrow">
        <span>{t("settings.ctlEnabled")}</span>
        <input
          type="checkbox"
          checked={ctlEnabled}
          onChange={(e) => setCtlEnabled(e.target.checked)}
        />
      </label>
      <p className="settings-hint">{t("settings.ctlEnabledHint")}</p>
      <label className="settings-row settings-subrow">
        <span>{t("settings.ctlAllowControl")}</span>
        <input
          type="checkbox"
          checked={ctlAllowControl}
          onChange={(e) => setCtlAllowControl(e.target.checked)}
        />
      </label>
      <p className="settings-hint">{t("settings.ctlAllowControlHint")}</p>
      <label className="settings-row settings-subrow">
        <span>{t("settings.ctlAllowRead")}</span>
        <input
          type="checkbox"
          checked={ctlAllowRead}
          onChange={(e) => setCtlAllowRead(e.target.checked)}
        />
      </label>
      <p className="settings-hint">{t("settings.ctlAllowReadHint")}</p>
      <label className="settings-row settings-subrow">
        <span>{t("settings.ctlAllowApproval")}</span>
        <input
          type="checkbox"
          checked={ctlAllowApproval}
          onChange={(e) => setCtlAllowApproval(e.target.checked)}
        />
      </label>
      <p className="settings-hint">{t("settings.ctlAllowApprovalHint")}</p>
    </section>
  );
}
