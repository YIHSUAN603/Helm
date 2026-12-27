import type { TelegramUser } from "../../ipc/telegram";
import { useT } from "../../i18n";

/** 配對對象的名稱、@username 與數字 ID，供使用者核對。 */
export function PhoneUser({ user }: { user: TelegramUser }) {
  const t = useT();
  return (
    <dl className="phone-user">
      <dt>{t("phone.user.name")}</dt>
      <dd>{user.name}</dd>
      {user.username && (
        <>
          <dt>{t("phone.user.username")}</dt>
          <dd>@{user.username}</dd>
        </>
      )}
      <dt>{t("phone.user.id")}</dt>
      <dd>{user.id}</dd>
    </dl>
  );
}
