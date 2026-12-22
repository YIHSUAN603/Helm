// `@` 檔案提及的候選清單快取：以 cwd 為 key，短暫保留，避免每打一個字就跑一次 git ls-files。
import { composerListFiles, type ComposerFileList } from "../ipc/composer";

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; promise: Promise<ComposerFileList> }>();

export function listComposerFiles(cwd: string): Promise<ComposerFileList> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  const entry = { at: Date.now(), promise: composerListFiles(cwd) };
  cache.set(cwd, entry);
  // 失敗不快取：下一次再試（例如目錄剛建立、git 暫時被鎖住）。
  entry.promise.catch(() => {
    if (cache.get(cwd) === entry) cache.delete(cwd);
  });
  return entry.promise;
}
