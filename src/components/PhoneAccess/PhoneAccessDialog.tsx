// 單一 session 的手機權限（docs/mobile-chat-design.md §1.2）。由該 session 的
// PaneLabel 掛載：pane 一律掛載（側欄收起時也是），再 portal 到 .app 取得主題變數。
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSessionStore, type Session } from "../../store/sessions";
import type { PhoneAccess } from "../../store/sessionSnapshotSchema";
import { useUiStore } from "../../store/ui";
import { startPhoneStatus, usePhoneStatus } from "../../phone/status";
import { needsIntegration, operateBlock, PHONE_ERROR_KEYS, phoneErrorCode } from "../../phone/access";
import { telegramConfirmOperator, type TelegramErrorCode } from "../../ipc/telegram";
import { integrationStatus, type IntegrationStatus } from "../../ipc/integrations";
import { focusActiveTerminal, handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import { PhoneUser } from "./PhoneUser";
import "./PhoneAccess.css";

const OPTIONS = ["off", "notify", "operate"] as const;
type Option = PhoneAccess | "off";
/** 第一次設為「可操作」時說明內容會經過 Telegram。 */
const EXPLAINED_KEY = "helm.phoneOperateExplained";

export function PhoneAccessDialog({ session }: { session: Session }) {
  const t = useT();
  const status = usePhoneStatus((s) => s.status);
  const close = useUiStore((s) => s.setPhoneAccessSessionId);
  const [integrations, setIntegrations] = useState<IntegrationStatus | null>();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TelegramErrorCode | null>(null);
  const [opener] = useState(() => document.activeElement);
  const dialogRef = useRef<HTMLDivElement>(null);
  // 進行中確認的編號；取消、關閉、卸載或配對對象改變就遞增，舊回覆一律作廢。
  const request = useRef(0);
  const paired = status.paired;
  const current: Option = session.phoneAccess ?? "off";
  const block = operateBlock(session, integrations);

  const cancelConfirm = () => {
    request.current++;
    setBusy(false);
    setConfirming(false);
  };

  useEffect(() => {
    let live = true;
    const pending = request;
    void startPhoneStatus();
    void integrationStatus().then((result) => live && setIntegrations(result));
    const unsubscribe = usePhoneStatus.subscribe((next, prev) => {
      if (next.status.paired?.id === prev.status.paired?.id) return;
      pending.current++;
      setBusy(false);
      setConfirming(false);
    });
    return () => {
      live = false;
      pending.current++;
      unsubscribe();
    };
  }, []);

  // 進入或離開確認步驟時，原本聚焦的按鈕會消失，焦點要留在對話框內。
  useEffect(() => {
    dialogRef.current
      ?.querySelector<HTMLElement>(confirming ? "[data-confirm-cancel]" : '[role="radio"][tabindex="0"]')
      ?.focus();
  }, [confirming]);

  const dismiss = () => {
    request.current++; // 進行中的確認不可在關閉後套用
    close(null);
    if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) opener.focus();
    else focusActiveTerminal();
  };

  const apply = (option: Option) => {
    useSessionStore.getState().setPhoneAccess(session.id, option === "off" ? undefined : option);
    dismiss();
  };

  const choose = (option: Option) => {
    if (option !== "operate") return apply(option);
    if (block) return;
    if (current === "operate" && status.operatorConfirmed) return dismiss();
    if (status.operatorConfirmed && localStorage.getItem(EXPLAINED_KEY)) return apply(option);
    setError(null);
    setConfirming(true);
  };

  const confirm = async () => {
    if (!paired || busy) return;
    const id = ++request.current;
    setBusy(true);
    setError(null);
    try {
      if (!status.operatorConfirmed) {
        const next = await telegramConfirmOperator(paired.id);
        // 過期的回覆帶的是舊快照，寫進 store 會把目前的配對蓋掉。
        if (id !== request.current) return;
        if (next.paired?.id !== paired.id || usePhoneStatus.getState().status.paired?.id !== paired.id) {
          cancelConfirm();
          return;
        }
        usePhoneStatus.getState().setStatus(next);
      }
      if (id !== request.current) return;
      // 等待期間 agent 可能已結束、配對可能已換人：套用前以最新狀態再查一次。
      const latest = useSessionStore.getState().sessions.find((s) => s.id === session.id);
      if (!latest || operateBlock(latest, integrations) || usePhoneStatus.getState().status.paired?.id !== paired.id) {
        cancelConfirm();
        return;
      }
      localStorage.setItem(EXPLAINED_KEY, "1");
      apply("operate");
    } catch (e) {
      if (id === request.current) setError(phoneErrorCode(e));
    } finally {
      if (id === request.current) setBusy(false);
    }
  };

  const openSettings = (tab: string) => {
    dismiss(); // 先還原焦點，設定對話框關閉時才回得到原處
    useUiStore.getState().openSettingsTab(tab);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (handleDismissKey(e, dismiss)) return;
    if (e.key === "Tab" && dialogRef.current) return trapTabKey(e, dialogRef.current);
    if (hasNonShiftModifier(e) || confirming) return;
    if (handleListKey(e.key, dialogRef.current, '[role="radio"]')) e.preventDefault();
  };

  // portal 的合成事件仍會沿 React 樹冒泡到 Pane（mousedown 會切換 active），在此截住。
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  const tabStop: Option = paired ? current : "off";
  return createPortal(
    <div className="phone-overlay" onMouseDown={stop} onPointerDown={stop} onClick={stop} onContextMenu={stop}>
      <div className="phone-backdrop" onClick={dismiss} />
      <div ref={dialogRef} className="phone-dialog" role="dialog" aria-modal="true"
        aria-label={t("phone.access.title", { title: session.title })} tabIndex={-1} onKeyDown={onKeyDown}>
        <h2>{t("phone.access.title", { title: session.title })}</h2>
        {confirming && paired ? (
          <>
            {!status.operatorConfirmed && <p>{t("phone.confirm.who")}</p>}
            <PhoneUser user={paired} />
            <p>{t("phone.confirm.privacy")}</p>
            <div className="phone-actions">
              <button type="button" className="phone-button" data-confirm-cancel onClick={cancelConfirm}>
                {t("phone.confirm.cancel")}
              </button>
              <button type="button" className="phone-button phone-button-primary" aria-disabled={busy || Boolean(block)}
                onClick={() => !block && void confirm()}>
                {t("phone.confirm.yes")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div role="radiogroup" aria-label={t("phone.access.button")} className="phone-options">
              {OPTIONS.map((option) => {
                const disabled = !paired || (option === "operate" && block !== null);
                return (
                  <button key={option} type="button" role="radio" className="phone-option"
                    aria-checked={current === option} aria-disabled={disabled || undefined}
                    tabIndex={tabStop === option ? 0 : -1} onClick={() => !disabled && choose(option)}>
                    <span>{t(`phone.access.${option}`)}</span>
                    <span className="phone-hint">{t(`phone.access.${option}Hint`)}</span>
                  </button>
                );
              })}
            </div>
            {!paired ? (
              <>
                <p>{t("phone.access.unpaired")}</p>
                <button type="button" className="phone-button phone-button-primary" onClick={() => openSettings("phone")}>
                  {t("phone.access.openPhone")}
                </button>
              </>
            ) : block && (
              <>
                <p>{t(`phone.block.${block}`)}</p>
                {needsIntegration(block) && (
                  <button type="button" className="phone-button" onClick={() => openSettings("integrations")}>
                    {t("phone.access.openIntegrations")}
                  </button>
                )}
              </>
            )}
            <div className="phone-actions">
              <button type="button" className="phone-button" onClick={dismiss}>
                {t("phone.access.close")}
              </button>
            </div>
          </>
        )}
        <div aria-live="polite">
          {error && <p className="phone-error">{t(PHONE_ERROR_KEYS[error])}</p>}
        </div>
      </div>
    </div>,
    document.querySelector(".app") ?? document.body,
  );
}
