import { useT } from "../../i18n";
import type { PhoneAccess } from "../../store/sessionSnapshotSchema";

/** 只通知＝空心手機；可操作＝實心手機加打勾；對話＝實心手機加對話框（以形狀區分，不只靠顏色）。不給 access 時為裝飾用。 */
export function PhoneIcon({ access }: { access?: PhoneAccess }) {
  const t = useT();
  const label = access && t({ notify: "phone.access.iconNotify", operate: "phone.access.iconOperate", chat: "phone.access.iconChat" }[access]);
  return (
    <svg className="phone-icon" viewBox="0 0 16 16" width="12" height="12" data-access={access}
      role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {access === "chat" ? (
        <>
          <rect x="1" y="2" width="9" height="13.5" rx="2" fill="currentColor" />
          <path d="M7 .5h8.500v8h-4L8 11.500v-3H7Z" fill="currentColor" stroke="var(--sidebar-bg)" strokeWidth="1" />
        </>
      ) : access === "operate" ? (
        <>
          <rect x="3" y="0.5" width="10" height="15" rx="2" fill="currentColor" />
          <path d="M5.2 8.2l2 2 3.6-4" fill="none" stroke="var(--sidebar-bg)" strokeWidth="1.8" />
        </>
      ) : (
        <path d="M4 2.5C4 1.7 4.7 1 5.5 1h5c.8 0 1.5.7 1.5 1.5v11c0 .8-.7 1.5-1.5 1.5h-5C4.7 15 4 14.300 4 13.500ZM6.500 12.500h3"
          fill="none" stroke="currentColor" strokeWidth="1.4" />
      )}
    </svg>
  );
}
