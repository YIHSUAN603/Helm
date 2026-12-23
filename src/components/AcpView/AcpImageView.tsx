import { memo } from "react";
import { imageDataUrl } from "../../acp/images";
import { useT } from "../../i18n";

/**
 * 內嵌顯示一張圖片。只用 data URL（CSP 的 img-src 已允許），絕不載入遠端 uri。
 * memo：輸入框每次按鍵都會重繪，不能每次都重新檢查並比對數 MB 的 base64。
 */
export const AcpImageView = memo(function AcpImageView({ block }: { block: { mimeType: string; data: string } }) {
  const t = useT();
  const src = imageDataUrl(block);
  if (!src) return <div className="acp-image-placeholder">{t(block.data ? "acp.imageUnavailable" : "acp.imageDropped")}</div>;
  return <img className="acp-image" src={src} alt={t("acp.imageAlt")} />;
});
