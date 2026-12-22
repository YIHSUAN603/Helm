// 設定 → 通知音效：總開關、音量、每種事件各自的音色（關閉／內建／自選檔）與試聽。
// 音效與桌面通知的開關互相獨立。
import { useState } from "react";
import { useSettingsStore } from "../../store/settings";
import { pickSoundFile } from "../../ipc/dialog";
import { playSound } from "../../sound/player";
import {
  PRESET_IDS,
  SOUND_KINDS,
  decodeChoice,
  encodeChoice,
  type SoundChoice,
  type SoundKind,
} from "../../sound/soundChoice";
import { useT } from "../../i18n";

const PICK_VALUE = "__pick__";

function basename(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

export function SoundSection() {
  const t = useT();
  const enabled = useSettingsStore((s) => s.soundEnabled);
  const volume = useSettingsStore((s) => s.soundVolume);
  const choices = useSettingsStore((s) => s.soundChoices);
  const setEnabled = useSettingsStore((s) => s.setSoundEnabled);
  const setVolume = useSettingsStore((s) => s.setSoundVolume);
  const setChoice = useSettingsStore((s) => s.setSoundChoice);
  const [error, setError] = useState<string | null>(null);

  const preview = (choice: SoundChoice) => {
    setError(null);
    playSound(choice, volume).catch((e) => setError(String(e)));
  };

  const onSelect = async (kind: SoundKind, value: string) => {
    if (value === PICK_VALUE) {
      const path = await pickSoundFile();
      if (!path) return;
      const choice: SoundChoice = { type: "file", path };
      setChoice(kind, choice);
      preview(choice);
      return;
    }
    const choice = decodeChoice(value);
    if (!choice) return;
    setChoice(kind, choice);
    preview(choice);
  };

  return (
    <section className="settings-group" aria-labelledby="settings-sound-title">
      <h2 className="settings-group-title" id="settings-sound-title">
        {t("settings.sound")}
      </h2>
      <label className="settings-row">
        <span>{t("settings.soundEnabled")}</span>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
      </label>
      <fieldset className="settings-notification-events" disabled={!enabled}>
        <label className="settings-row settings-subrow settings-sound-volume">
          <span>{t("settings.soundVolume")}</span>
          <input
            type="range"
            min={0}
            max={100}
            value={volume}
            aria-label={t("settings.soundVolume")}
            onChange={(e) => setVolume(Number(e.target.value))}
          />
          <span className="settings-sound-percent">{volume}%</span>
        </label>
        {SOUND_KINDS.map((kind) => {
          const choice = choices[kind];
          return (
            <div className="settings-row settings-sound-row" key={kind} data-sound-kind={kind}>
              <span>{t(`settings.soundKind.${kind}`)}</span>
              <select
                value={encodeChoice(choice)}
                aria-label={t(`settings.soundKind.${kind}`)}
                onChange={(e) => void onSelect(kind, e.target.value)}
              >
                <option value="off">{t("settings.soundOff")}</option>
                {PRESET_IDS.map((id) => (
                  <option key={id} value={`preset:${id}`}>
                    {t(`settings.soundPreset.${id}`)}
                  </option>
                ))}
                {choice.type === "file" && (
                  <option value={encodeChoice(choice)}>{basename(choice.path)}</option>
                )}
                <option value={PICK_VALUE}>{t("settings.soundPickFile")}</option>
              </select>
              <button
                type="button"
                className="settings-secondary"
                disabled={choice.type === "off"}
                onClick={() => preview(choice)}
              >
                {t("settings.soundPreview")}
              </button>
            </div>
          );
        })}
        {error && (
          <div className="settings-error" role="alert">
            {t("settings.soundError", { error })}
          </div>
        )}
      </fieldset>
    </section>
  );
}
