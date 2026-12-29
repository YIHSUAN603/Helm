/** 這個長度以下解析一次只要幾毫秒，每個畫面格都解析也無妨。 */
const IMMEDIATE_CHARS = 2_000;

/**
 * 串流中的 Markdown 兩次解析至少相隔幾毫秒。解析時間約與長度成正比（64KB 約 107ms），
 * 間隔跟著長度放大，解析只占主執行緒一小部分（約兩成以下）。
 */
export function renderInterval(length: number): number {
  return length <= IMMEDIATE_CHARS ? 0 : length / 100;
}

export interface ThrottleState {
  /** 上一次收到的原文。 */
  received: string;
  /** 目前拿去解析的文字。 */
  shown: string;
}

/** 收到 `text` 之後該顯示什麼；不是接在上次收到的原文後面就是替換，立即顯示。 */
export function receiveText(state: ThrottleState, text: string): ThrottleState {
  if (text === state.received) return state;
  const delay = text.startsWith(state.received) && renderInterval(text.length) > 0;
  return { received: text, shown: delay ? state.shown : text };
}
