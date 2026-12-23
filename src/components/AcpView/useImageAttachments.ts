// 輸入框的圖片附件：貼上、上限檢查與錯誤狀態。上限與格式規則在 src/acp/images.ts。
import { useRef, useState } from "react";
import type { ClipboardEvent } from "react";
import { imageRejection, MAX_IMAGE_BYTES, type AcpImage, type ImageRejection } from "../../acp/images";

export type ImageError = ImageRejection | "unsupported" | "shell" | "busy" | "read" | "promptTooLarge";

function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function useImageAttachments() {
  const [images, setImages] = useState<AcpImage[]>([]);
  const [error, setError] = useState<ImageError>();
  // 讀檔是非同步的；讀完之前不能送出，否則圖片會落到下一則訊息。
  const [reading, setReading] = useState(0);
  const latest = useRef<AcpImage[]>([]);

  function update(next: AcpImage[]) {
    latest.current = next;
    setImages(next);
  }

  async function add(files: readonly File[]) {
    setReading((count) => count + 1);
    try {
      for (const file of files) {
        // 先用檔案大小擋掉，避免把超大圖片讀進記憶體；讀完再以最新清單檢查一次。
        let reason = imageRejection(latest.current, file.type, file.size);
        if (!reason) {
          const data = await readBase64(file);
          reason = imageRejection(latest.current, file.type, file.size);
          if (!reason) update([...latest.current, { id: crypto.randomUUID(), mimeType: file.type, data }]);
        }
        if (reason) setError(reason);
      }
    } catch {
      setError("read");
    } finally {
      setReading((count) => count - 1);
    }
  }

  /**
   * 剪貼簿只有圖片時加成附件。同時帶有文字時（Excel、Word 複製的內容會附一張預覽圖）只貼文字。
   */
  function paste(event: ClipboardEvent, state: { supported: boolean; shellMode: boolean; locked: boolean }) {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .flatMap((item) => item.getAsFile() ?? []);
    if (!files.length || event.clipboardData.getData("text/plain")) return;
    event.preventDefault();
    const blocked = state.shellMode ? "shell" : !state.supported ? "unsupported" : state.locked ? "busy" : undefined;
    setError(blocked);
    if (!blocked) void add(files);
  }

  return {
    images,
    error,
    reading: reading > 0,
    maxMegabytes: MAX_IMAGE_BYTES / 1024 / 1024,
    setError,
    paste,
    remove(id: string) {
      setError(undefined);
      update(latest.current.filter((image) => image.id !== id));
    },
    /** 「放回草稿」：超過上限也全部保留，送出時再擋，不默默丟掉。 */
    restore(queued: readonly AcpImage[]) {
      update([...queued, ...latest.current]);
    },
    reset() {
      setError(undefined);
      update([]);
    },
  };
}
