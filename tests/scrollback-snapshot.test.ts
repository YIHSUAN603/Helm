// 快照檔案格式的純函式測試：寫出/讀回的往返、版本不符整份丟棄、壞檔一律拒收、
// 讀進來的內容也套上限（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/scrollback-snapshot.test.ts
import assert from "node:assert";
import { test } from "node:test";
import {
  buildSnapshotLines,
  MAX_SNAPSHOT_CHARS,
  MAX_SNAPSHOT_LINES,
  parseSnapshot,
  readSnapshotRows,
  serializeSnapshot,
  SNAPSHOT_VERSION,
  type SnapshotRow,
} from "../src/components/Terminal/replay.ts";
import { scrollbackFileName, SCROLLBACK_PREFIX } from "../src/ipc/appStore.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

// ---- 從尾端擷取，與原本讀完整個 buffer 的結果比對 ----

function compareSnapshot(rows: SnapshotRow[], skip = 0) {
  let reads = 0;
  const tail = readSnapshotRows(rows.length, (i) => {
    assert.ok(i >= skip && i < rows.length);
    reads++;
    return rows[i];
  }, skip);
  assert.deepStrictEqual(buildSnapshotLines(tail), buildSnapshotLines(rows, skip));
  return reads;
}

const history = Array.from({ length: 100_000 }, (_, i) => ({ text: String(i), wrapped: false }));
check("十萬列一般輸出只讀最後一千列", compareSnapshot(history) === MAX_SNAPSHOT_LINES);
check("空 buffer 不讀取任何列", compareSnapshot([]) === 0);
check("重播標記超出範圍時不讀取任何列", compareSnapshot(history, history.length + 1) === 0);

const banner = { text: "── 上次啟動的畫面 ──", wrapped: false };
const wrap = { text: "續行", wrapped: true };
const blanks = Array.from({ length: 2000 }, (_, i) => ({ text: " \x00\t", wrapped: i % 2 === 1 }));
const recent = history.slice(1 - MAX_SNAPSHOT_LINES);
check(
  "裁掉尾端空白後仍讀到最早一行的行首，重接後才檢查框線",
  compareSnapshot([banner, wrap, ...recent, ...blanks]) === 2 + recent.length + blanks.length,
);
check(
  "被行數上限排除的框線不影響快照",
  compareSnapshot([banner, ...recent, wrap, wrap, { text: "末行", wrapped: false }]) === MAX_SNAPSHOT_LINES + 2,
);
check("重播標記落在續行時從該列開始", compareSnapshot([banner, wrap, wrap], 1) === 2);
const longRow = { text: "字".repeat(MAX_SNAPSHOT_CHARS), wrapped: true };
check("超長單行先裁字元再檢查框線", compareSnapshot([banner, longRow]) === 2);
check("超長單行尾端仍檢查框線", compareSnapshot([longRow, { ...banner, wrapped: true }]) === 2);

test("最後一個邏輯行保留全是空白的續行", () => {
  const rows = [{ text: "abc", wrapped: false }, { text: "     ", wrapped: true }];
  const tail = readSnapshotRows(rows.length, (i) => rows[i]);
  assert.deepStrictEqual(buildSnapshotLines(tail), ["abc     "]);
});

// 固定亂數種子，失敗時能重現相同的折行、空白、控制字元與重播位置。
let seed = 42;
function random(limit: number) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * limit);
}

test("隨機折行的快照與完整讀取一致，涵蓋行數上限", () => {
  // 框線另用固定案例驗證，避免隨機組合觸發整份快照丟棄。
  const fragments = ["", " ", "\x1b\x80", "  中", "abc", "──", "🙂", "x".repeat(256)];
  const trials = 100;
  let nonEmpty = 0;
  let atLimit = 0;
  for (let trial = 0; trial < trials; trial++) {
    const rows = Array.from({ length: random(5000) }, () => ({
      text: fragments[random(fragments.length)],
      wrapped: random(3) === 0,
    }));
    const skip = random(rows.length + 1);
    if (random(2) === 0) {
      rows.push({ text: "末行", wrapped: false }, { text: " ".repeat(1 + random(80)), wrapped: true });
    }
    const expected = buildSnapshotLines(rows, skip);
    if (expected.length > 0) nonEmpty++;
    if (expected.length === MAX_SNAPSHOT_LINES) atLimit++;
    const tail = readSnapshotRows(rows.length, (i) => rows[i], skip);
    assert.deepStrictEqual(buildSnapshotLines(tail), expected, `第 ${trial + 1} 組`);
  }
  assert.ok(nonEmpty > trials / 2, `只有 ${nonEmpty} 組快照有內容`);
  assert.ok(atLimit > 0, "至少一組快照應達到行數上限");
});

// ---- 往返 ----

const savedAt = 1_700_000_000_000;
const text = serializeSnapshot(["first", "second"], savedAt);
const round = parseSnapshot(text);

check("檔頭帶得出版本與時間", text.startsWith(`helm-scrollback ${SNAPSHOT_VERSION} ${savedAt}\n`));
check("寫出的內容以換行結尾", text.endsWith("\n"));
check("讀回同一份列", round !== null && JSON.stringify(round.lines) === '["first","second"]');
check("讀回 savedAt（footer 的「多久以前」靠它）", round?.savedAt === savedAt);
check("讀回的版本就是目前版本", round?.version === SNAPSHOT_VERSION);
check(
  "空白列在中間時不會被往返弄丟",
  JSON.stringify(parseSnapshot(serializeSnapshot(["a", "", "b"], savedAt))?.lines) ===
    '["a","","b"]',
);
check(
  "savedAt 是小數/負數 → 正規化成整數且不為負",
  serializeSnapshot(["a"], -12.7).startsWith(`helm-scrollback ${SNAPSHOT_VERSION} 0\n`),
);

// ---- 舊版 v2 JSON（升級前存下的檔案）：只取純文字歷史 ----
{
  const legacy = JSON.stringify({
    version: 2,
    savedAt,
    lines: ["old \u001b]52;c;eA==\u0007text", "second"],
    screen: { cols: 80, rows: 24, grid: [] },
  });
  const parsed = parseSnapshot(legacy);
  check("v2 JSON 讀得出 lines", JSON.stringify(parsed?.lines) === '["old ]52;c;eA==text","second"]');
  check("v2 JSON 的控制字元被濾掉", !parsed?.lines.join("").includes("\u001b"));
  check("v2 JSON 讀回後視為目前版本（下次寫回純文字）", parsed?.version === SNAPSHOT_VERSION && parsed.savedAt === savedAt);
  check("認不得的 JSON 版本 → null", parseSnapshot(JSON.stringify({ version: 3, savedAt, lines: ["a"] })) === null);
  check("截斷的 JSON → null", parseSnapshot("{") === null);
  check("lines 不是字串陣列 → null", parseSnapshot(JSON.stringify({ version: 2, savedAt, lines: [1] })) === null);
}

// ---- 版本不符：整份丟棄，不做部分相容 ----

check(
  "未來版本 → null",
  parseSnapshot(`helm-scrollback ${SNAPSHOT_VERSION + 1} ${savedAt}\nline\n`) === null,
);
check("版本 0 → null", parseSnapshot(`helm-scrollback 0 ${savedAt}\nline\n`) === null);

// ---- 壞檔一律拒收（症狀不能是把髒東西貼回畫面） ----

check("空字串 → null", parseSnapshot("") === null);
check("沒有換行 → null", parseSnapshot("helm-scrollback 1 123") === null);
check("檔頭魔法字串不對 → null", parseSnapshot("something-else 1 123\nline\n") === null);
check("檔頭少欄位 → null", parseSnapshot("helm-scrollback 1\nline\n") === null);
check("版本不是數字 → null", parseSnapshot("helm-scrollback x 123\nline\n") === null);
check(
  "只有檔頭、沒有內容 → null（沒東西可重播）",
  parseSnapshot(`helm-scrollback ${SNAPSHOT_VERSION} ${savedAt}\n`) === null,
);
check(
  "內容全是空白列 → null",
  parseSnapshot(`helm-scrollback ${SNAPSHOT_VERSION} ${savedAt}\n\n   \n`) === null,
);
check(
  "檔頭以 CRLF 結尾也讀得懂（被別的工具改過）",
  parseSnapshot(`helm-scrollback ${SNAPSHOT_VERSION} ${savedAt}\r\nline\n`) !== null,
);
check(
  "手動塞進來的控制字元在讀取時被消毒",
  parseSnapshot(`helm-scrollback ${SNAPSHOT_VERSION} ${savedAt}\n\x1b]0;title\x07x\n`)
    ?.lines[0] === "]0;titlex",
);

// ---- 讀進來的檔案也套上限（手動編輯/損壞的檔案不該變成一大坨重播） ----

const huge = serializeSnapshot(
  Array.from({ length: MAX_SNAPSHOT_LINES + 500 }, (_, i) => `L${i}`),
  savedAt,
);
const capped = parseSnapshot(huge);
check("超長檔案讀回時被裁到上限", capped?.lines.length === MAX_SNAPSHOT_LINES);
check(
  "而且留的是尾端（最近的畫面）",
  capped?.lines[capped.lines.length - 1] === `L${MAX_SNAPSHOT_LINES + 499}`,
);

// ---- 檔名：每個 session 一個檔，壞檔只損失一個 pane ----

check(
  "檔名帶 prefix 與 .txt",
  scrollbackFileName("abc-123").startsWith(SCROLLBACK_PREFIX) &&
    scrollbackFileName("abc-123").endsWith(".txt"),
);
check(
  "不同 session 得到不同檔名",
  scrollbackFileName("a") !== scrollbackFileName("b"),
);
check(
  "非法字元被濾掉（Rust 端的檔名白名單不會被撞到）",
  scrollbackFileName("../../etc/passwd") === `${SCROLLBACK_PREFIX}etcpasswd.txt`,
);

console.log(`\n${passed} checks passed`);
