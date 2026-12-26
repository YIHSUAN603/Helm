import { useEffect, useState } from "react";
import { cleanAcpText } from "../../acp/decode";
import { useT } from "../../i18n";

/** 訊息右上角的複製按鈕：滑過或鍵盤聚焦時出現。圖示用 SVG，不讓按鈕文字混進訊息內容。 */
export function CopyMessageButton({ label, text }: { label: string; text: () => string }) {
  const t = useT();
  const [result, setResult] = useState<{ key: string }>();
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(cleanAcpText(text()));
      setResult({ key: "acp.copied" });
    } catch {
      setResult({ key: "acp.copyFailed" });
    }
  }

  const name = t(label);
  return <button type="button" className="acp-message-copy" aria-label={name} title={name}
    data-result={result ? true : undefined} onClick={() => void copy()}>
    <span aria-live="polite">{result ? t(result.key) : ""}</span>
    {!result && <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
      {label === "acp.copyReply"
        ? <path d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7M8 8.5h2M8 11h2" />
        : <path d="M5.5 5.5h7v8h-7zM3.5 10.5v-8h7" />}
    </svg>}
  </button>;
}
