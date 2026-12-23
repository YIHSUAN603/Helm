// 對話內搜尋的比對（純函式，node 測試）。一個 block 是畫面上的一段文字（段落、清單項目、
// 程式碼區塊…），由多個文字節點組成；跨節點的字串（粗體、語法上色）也要找得到。

export const SEARCH_MATCH_CAP = 1000;

export interface SearchMatch {
  block: number;
  startNode: number;
  startOffset: number;
  endNode: number;
  endOffset: number;
}

/** 不分大小寫，且保證長度不變（少數字元轉小寫後會變長，位移會跑掉）。 */
export function foldCase(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return Array.from(text, (char) => {
    const folded = char.toLowerCase();
    return folded.length === char.length ? folded : char;
  }).join("");
}

export function findMatches(
  blocks: readonly (readonly string[])[],
  query: string,
  limit = SEARCH_MATCH_CAP,
): SearchMatch[] {
  const needle = foldCase(query);
  const matches: SearchMatch[] = [];
  if (!needle) return matches;
  for (let block = 0; block < blocks.length; block++) {
    const nodes = blocks[block];
    const haystack = foldCase(nodes.join(""));
    let node = 0;
    let nodeStart = 0;
    for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) {
      while (at >= nodeStart + nodes[node].length) nodeStart += nodes[node++].length;
      const startNode = node;
      const startOffset = at - nodeStart;
      const end = at + needle.length;
      let endNode = node;
      let endStart = nodeStart;
      while (end > endStart + nodes[endNode].length) endStart += nodes[endNode++].length;
      matches.push({ block, startNode, startOffset, endNode, endOffset: end - endStart });
      if (matches.length >= limit) return matches;
    }
  }
  return matches;
}
