// 設定 → 手機：連接 bot 與配對（docs/mobile-chat-design.md §1.1）。
// token 只在送出前暫存於元件狀態，不寫入任何 store、storage 或 log。
import { useEffect, useRef, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import { startPhoneStatus, usePhoneStatus } from "../../phone/status";
import { PHONE_ERROR_KEYS, phoneErrorCode } from "../../phone/access";
import {
  telegramBeginPairing,
  telegramConfirmPairing,
  telegramConnect,
  telegramDisconnect,
  telegramRejectPairing,
  telegramStatus,
  type TelegramErrorCode,
  type TelegramPairing,
  type TelegramStatus,
} from "../../ipc/telegram";
import { openExternalUrl } from "../../ipc/opener";
import { handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { PhoneUser } from "../PhoneAccess/PhoneUser";
import "../PhoneAccess/PhoneAccess.css";

function remaining(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function PhoneSection() {
  const t = useT();
  const hasAccess = useSessionStore((s) => s.sessions.some((session) => session.phoneAccess));
  const status = usePhoneStatus((s) => s.status);
  const setStatus = usePhoneStatus((s) => s.setStatus);
  const [token, setToken] = useState("");
  const [pairing, setPairing] = useState<TelegramPairing | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TelegramErrorCode | null>(null);
  const [copy, setCopy] = useState<"copied" | "copyFailed" | null>(null);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  // 連結逾期後，後端可能還沒清掉候選人，畫面不再顯示它，直到重新配對。
  const [expired, setExpired] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const hadFocus = useRef(false);

  // 每次掛載都重查：Rust 在查詢時清掉逾期的候選人，切分頁後本地的期限已經不在。
  useEffect(() => {
    void startPhoneStatus();
    const before = usePhoneStatus.getState().status;
    void telegramStatus().then((next) => {
      // 查詢期間收到的事件比較新，不能被蓋掉。
      if (usePhoneStatus.getState().status === before) setStatus(next);
    }, () => {});
  }, [setStatus]);

  useEffect(() => {
    if (!pairing) return;
    const tick = () => {
      setNow(Date.now());
      if (Date.now() >= pairing.expiresAt) {
        setPairing(null);
        setExpired(true);
        setError("pairing_expired");
        void telegramStatus().then(setStatus, () => {});
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [pairing, setStatus]);

  // 畫面切換後原本聚焦的控制項可能消失；焦點掉到 body 時 Esc 與 Tab 會失效。
  useEffect(() => {
    if (hadFocus.current && document.activeElement === document.body) rootRef.current?.focus();
  });

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setCopy(null);
    try {
      await action();
    } catch (e) {
      const code = phoneErrorCode(e);
      setError(code);
      if (code === "pairing_expired") {
        setPairing(null);
        setExpired(true);
      }
      // 例如配對對象換人：重新讀取現況，畫面才會顯示目前的人。
      try {
        setStatus(await telegramStatus());
      } catch {
        // 保留原畫面。
      }
    } finally {
      setBusy(false);
    }
  };

  const update = async (next: Promise<TelegramStatus>) => setStatus(await next);

  const connect = (e: React.FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value || busy) return;
    setToken("");
    void run(() => update(telegramConnect(value)));
  };

  const beginPairing = () => run(async () => {
    setPairing(await telegramBeginPairing());
    setExpired(false);
  });

  const disconnect = () => run(async () => {
    await update(telegramDisconnect());
    const store = useSessionStore.getState();
    for (const session of store.sessions) store.setPhoneAccess(session.id, undefined);
    setPairing(null);
    setConfirmingDisconnect(false);
  });

  const copyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setCopy("copied");
    } catch {
      setCopy("copyFailed");
    }
  };

  const candidate = expired ? null : status.candidate;
  const needsToken = status.phase === "off" && !status.bot && !status.paired;
  // 輪詢已停止的情況：重新貼上 token 即可恢復，不必解除配對。
  const tokenForm = needsToken || status.error === "unauthorized" || status.error === "conflict";
  // 連線錯誤與上一個操作的錯誤各自顯示，舊的操作錯誤不能蓋掉目前的連線狀態。
  const errors = [...new Set([status.error, error])].filter((code) => code !== null);

  const button = (label: string, onClick: () => void, primary = false) => (
    <button type="button" className={primary ? "settings-update-install" : "settings-secondary"}
      aria-disabled={busy} onClick={() => !busy && onClick()}>
      {t(label)}
    </button>
  );

  return (
    <section ref={rootRef} className="settings-group phone-settings" aria-labelledby="settings-phone-title"
      aria-busy={busy} tabIndex={-1}
      onFocus={() => (hadFocus.current = true)}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) hadFocus.current = false;
      }}>
      <h2 className="settings-group-title" id="settings-phone-title">{t("phone.settings.title")}</h2>
      <p className="settings-hint">{t("phone.settings.intro")}</p>
      <p className="settings-hint">{t("phone.settings.security")}</p>

      {status.phase !== "off" && (
        <div className="settings-row" role="status">
          <span>{t("phone.settings.connection")}</span>
          <span>{t(`phone.phase.${status.phase}`)}</span>
        </div>
      )}
      {status.bot && (
        <div className="settings-row">
          <span>{t("phone.settings.bot")}</span>
          <span>{status.bot.name} (@{status.bot.username})</span>
        </div>
      )}

      {tokenForm && (
        <form className="phone-token-form" onSubmit={connect}>
          <ol className="settings-hint">
            <li>{t("phone.settings.step1")}</li>
            <li>{t("phone.settings.step2")}</li>
            <li>{t("phone.settings.step3")}</li>
          </ol>
          <label className="settings-row">
            <span>{t("phone.settings.token")}</span>
            <input type="password" autoComplete="off" spellCheck={false} value={token} readOnly={busy}
              onChange={(e) => setToken(e.target.value)} />
          </label>
          <div className="settings-row settings-row-actions">
            <button type="submit" className="settings-update-install" aria-disabled={busy || !token.trim()}>
              {t(busy ? "phone.settings.connecting" : "phone.settings.connect")}
            </button>
          </div>
        </form>
      )}

      {candidate ? (
        <>
          <div role="status">
            <p className="settings-hint">{t("phone.settings.candidate")}</p>
            <PhoneUser user={candidate} />
            {hasAccess && candidate.id !== status.paired?.id && (
              <p className="settings-hint">{t("phone.settings.changeAccount")}</p>
            )}
          </div>
          <div className="settings-row settings-row-actions">
            {button("phone.settings.reject", () => void run(async () => {
              await update(telegramRejectPairing());
              setPairing(null);
            }))}
            {button("phone.settings.confirm", () => void run(async () => {
              await update(telegramConfirmPairing(candidate.id));
              setPairing(null);
            }), true)}
          </div>
        </>
      ) : pairing ? (
        <>
          <p className="settings-hint">{t("phone.settings.linkHint")}</p>
          <pre className="settings-snippet">{pairing.link}</pre>
          {/* 倒數不放進 live region，避免報讀器每秒唸一次。 */}
          <p className="settings-hint">{t("phone.settings.remaining", { time: remaining(pairing.expiresAt - now) })}</p>
          <div className="settings-row settings-row-actions">
            {button("phone.settings.back", () => setPairing(null))}
            {button("phone.settings.copy", () => void copyLink(pairing.link))}
            {button("phone.settings.open", () => void openExternalUrl(pairing.link), true)}
          </div>
        </>
      ) : status.paired ? (
        <>
          <p className="settings-hint">{t("phone.settings.paired")}</p>
          <PhoneUser user={status.paired} />
          <div className="settings-row settings-row-actions">
            {button("phone.settings.pairAgain", () => void beginPairing())}
          </div>
        </>
      ) : status.bot && !tokenForm && (
        <div className="settings-row settings-row-actions">
          {button("phone.settings.startPairing", () => void beginPairing(), true)}
        </div>
      )}

      {!needsToken && (
        <div className="settings-forget" onKeyDown={(e) => {
          if (confirmingDisconnect) handleDismissKey(e, () => setConfirmingDisconnect(false));
        }}>
          {confirmingDisconnect ? (
            <div className="settings-forget-confirmation" role="group" aria-labelledby="phone-disconnect-confirm">
              <p className="settings-hint" id="phone-disconnect-confirm">{t("phone.settings.disconnectConfirm")}</p>
              <div className="settings-row settings-row-actions">
                <button type="button" className="settings-secondary" autoFocus
                  onClick={() => setConfirmingDisconnect(false)}>
                  {t("phone.settings.disconnectNo")}
                </button>
                <button type="button" className="settings-secondary settings-danger" aria-disabled={busy}
                  onClick={() => void disconnect()}>
                  {t("phone.settings.disconnectYes")}
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-row settings-row-actions">
              <button type="button" className="settings-secondary settings-danger" aria-disabled={busy}
                onClick={() => !busy && setConfirmingDisconnect(true)}>
                {t("phone.settings.disconnect")}
              </button>
            </div>
          )}
        </div>
      )}

      <div aria-live="polite">
        {copy && <p className="settings-hint">{t(`phone.settings.${copy}`)}</p>}
        {errors.map((code) => <p key={code} className="settings-error">{t(PHONE_ERROR_KEYS[code])}</p>)}
      </div>
    </section>
  );
}
