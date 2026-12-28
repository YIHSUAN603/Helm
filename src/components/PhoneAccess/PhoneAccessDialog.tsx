// 單一 session 的手機權限（docs/mobile-chat-design.md §1.2）。由該 session 的
// PaneLabel 掛載：pane 一律掛載（側欄收起時也是），再 portal 到 .app 取得主題變數。
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSessionStore, type Session } from "../../store/sessions";
import type { PhoneAccess } from "../../store/sessionSnapshotSchema";
import { useUiStore } from "../../store/ui";
import { isAcpAutoApprove, useAcpAutoApprove } from "../../store/acpAutoApprove";
import { startPhoneStatus, usePhoneStatus } from "../../phone/status";
import { chatBlock, needsIntegration, operateBlock, PHONE_ERROR_KEYS, phoneErrorCode } from "../../phone/access";
import { telegramConfirmOperator, type TelegramErrorCode } from "../../ipc/telegram";
import { integrationStatus, type IntegrationStatus } from "../../ipc/integrations";
import { focusActiveTerminal, handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import { PhoneUser } from "./PhoneUser";
import "./PhoneAccess.css";

const OPTIONS = ["off", "notify", "operate", "chat"] as const;
type Option = PhoneAccess | "off";
/** 第一次設為「可操作」或「對話」時要先說明；兩者風險不同，分開記。 */
const EXPLAINED_KEYS = { operate: "helm.phoneOperateExplained", chat: "helm.phoneChatExplained" };
type Elevated = keyof typeof EXPLAINED_KEYS;

export function PhoneAccessDialog({ session }: { session: Session }) {
  const t = useT();
  const status = usePhoneStatus((s) => s.status);
  const close = useUiStore((s) => s.setPhoneAccessSessionId);
  const [integrations, setIntegrations] = useState<IntegrationStatus | null>();
  const [confirming, setConfirming] = useState<Elevated | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TelegramErrorCode | null>(null);
  const [opener] = useState(() => document.activeElement);
  const dialogRef = useRef<HTMLDivElement>(null);
  // 進行中確認的編號；取消、關閉、卸載或配對對象改變就遞增，舊回覆一律作廢。
  const request = useRef(0);
  const paired = status.paired;
  const current: Option = session.phoneAccess ?? "off";
  const autoApprove = useAcpAutoApprove((s) => !!s.ids[session.id]);
  // 各選項不能選的原因；「對話」的原因不影響「可操作」。
  const blocks = { off: null, notify: null, operate: operateBlock(session, integrations), chat: chatBlock(session, autoApprove) };
  const block = blocks.operate;
  const confirmBlock = confirming && (block ?? blocks[confirming]);

  const cancelConfirm = () => {
    request.current++;
    setBusy(false);
    setConfirming(null);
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
      setConfirming(null);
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
    if (option !== "operate" && option !== "chat") return apply(option);
    if (blocks[option]) return;
    if (current === option && status.operatorConfirmed) return dismiss();
    if (status.operatorConfirmed && localStorage.getItem(EXPLAINED_KEYS[option])) return apply(option);
    setError(null);
    setConfirming(option);
  };

  const confirm = async () => {
    const option = confirming;
    if (!option || !paired || busy) return;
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
      // 等待期間 agent 可能已結束、配對可能已換人、自動核准可能已開啟：套用前以最新狀態再查一次。
      const latest = useSessionStore.getState().sessions.find((s) => s.id === session.id);
      if (!latest || operateBlock(latest, integrations)
        || (option === "chat" && chatBlock(latest, isAcpAutoApprove(latest.id)))
        || usePhoneStatus.getState().status.paired?.id !== paired.id) {
        cancelConfirm();
        return;
      }
      localStorage.setItem(EXPLAINED_KEYS[option], "1");
      apply(option);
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
            {confirming === "chat" && <p>{t("phone.confirm.chatPrivacy")}</p>}
            <div aria-live="polite">{confirmBlock && <p>{t(`phone.block.${confirmBlock}`)}</p>}</div>
            <div className="phone-actions">
              <button type="button" className="phone-button" data-confirm-cancel onClick={cancelConfirm}>
                {t("phone.confirm.cancel")}
              </button>
              <button type="button" className="phone-button phone-button-primary" aria-disabled={busy || Boolean(confirmBlock)}
                onClick={() => !confirmBlock && void confirm()}>
                {t("phone.confirm.yes")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div role="radiogroup" aria-label={t("phone.access.button")} className="phone-options">
              {OPTIONS.map((option) => {
                // 未配對時仍顯示「對話」自己的限制：配對後也不會消失。
                const reason = paired || option === "chat" ? blocks[option] : null;
                const disabled = !paired || reason !== null;
                const id = `phone-option-${option}`;
                return (
                  <button key={option} type="button" role="radio" className="phone-option"
                    aria-checked={current === option} aria-disabled={disabled || undefined}
                    aria-labelledby={id} aria-describedby={reason ? `${id}-hint ${id}-reason` : `${id}-hint`}
                    tabIndex={tabStop === option ? 0 : -1} onClick={() => !disabled && choose(option)}>
                    <span id={id}>{t(`phone.access.${option}`)}</span>
                    <span id={`${id}-hint`} className="phone-hint">{t(`phone.access.${option}Hint`)}</span>
                    {reason && <span id={`${id}-reason`} className="phone-reason">{t(`phone.block.${reason}`)}</span>}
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
            ) : needsIntegration(block) && (
              <button type="button" className="phone-button" onClick={() => openSettings("integrations")}>
                {t("phone.access.openIntegrations")}
              </button>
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
