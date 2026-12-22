// 每秒輸出 token 數（純函式，node 測試）。
// 只用轉接器在 session/prompt 回應的 usage.outputTokens 與這一輪的實際耗時相除；
// 轉接器沒回報就沒有數字，不做估算。耗時包含工具執行與等待審批，所以這是整輪的平均值。

export interface TurnStats {
  outputTokens: number;
  durationMs: number;
}

export function tokensPerSecond(stats: TurnStats | undefined): number | undefined {
  if (!stats || !Number.isFinite(stats.outputTokens) || stats.outputTokens <= 0) return undefined;
  if (!Number.isFinite(stats.durationMs) || stats.durationMs < 500) return undefined;
  return stats.outputTokens / (stats.durationMs / 1000);
}

export function formatTokensPerSecond(value: number): string {
  return value >= 100 ? String(Math.round(value)) : value.toFixed(1);
}
