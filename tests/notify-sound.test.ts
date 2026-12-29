// 通知音效的純函式測試（不需 GUI / Tauri / 瀏覽器）。
// Run: node --experimental-strip-types tests/notify-sound.test.ts
import assert from "node:assert";
import {
  isFocusSuppressed,
  shouldDesktopNotify,
  shouldPlayAlertSound,
  clearNotifyDedupe,
  NOTIFY_COOLDOWN_MS,
  type DesktopNotifyContext,
} from "../src/store/notificationRouter.ts";
import type { NotifyKind } from "../src/store/notificationCenter.ts";
import {
  DEFAULT_SOUND_CHOICES,
  PRESET_IDS,
  SOUND_KINDS,
  SOUND_PRESETS,
  clampVolume,
  decodeChoice,
  encodeChoice,
  isSoundKind,
  mimeForSoundPath,
  parseSoundChoices,
  serializeSoundChoices,
} from "../src/sound/soundChoice.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
}

const ctx = (o: Partial<DesktopNotifyContext> = {}): DesktopNotifyContext => ({
  enabled: true,
  windowFocused: false,
  inFocusedWorkspace: false,
  paneVisible: false,
  notifyHiddenPanes: true,
  ...o,
});

// ---- 聚焦抑制（桌面通知與音效共用）----
check("未聚焦 → 不抑制", !isFocusSuppressed("done", ctx()));
check("聚焦 done → 抑制", isFocusSuppressed("done", ctx({ windowFocused: true })));
check(
  "聚焦 approval pane 在畫面上 → 抑制",
  isFocusSuppressed("approval", ctx({ windowFocused: true, paneVisible: true })),
);
check(
  "聚焦 approval pane 在畫面外 → 不抑制",
  !isFocusSuppressed("approval", ctx({ windowFocused: true, paneVisible: false })),
);
check(
  "聚焦 error pane 在畫面外 → 不抑制",
  !isFocusSuppressed("error", ctx({ windowFocused: true, paneVisible: false })),
);
check(
  "notifyHiddenPanes 關：error 聚焦即抑制",
  isFocusSuppressed("error", ctx({ windowFocused: true, notifyHiddenPanes: false })),
);
check(
  "notifyHiddenPanes 關：waiting 看聚焦 workspace",
  isFocusSuppressed(
    "question",
    ctx({ windowFocused: true, notifyHiddenPanes: false, inFocusedWorkspace: true }),
  ),
);

// ---- 音效閘門 ----
const T0 = 1_000_000;
check("音效：通過", shouldPlayAlertSound("s1", "approval", "x", ctx(), T0));
check("音效：冷卻內相同內容不重播", !shouldPlayAlertSound("s1", "approval", "x", ctx(), T0 + 1000));
check("音效：內容不同可再播", shouldPlayAlertSound("s1", "approval", "y", ctx(), T0 + 1000));
check(
  "音效：冷卻過後可再播",
  shouldPlayAlertSound("s1", "approval", "y", ctx(), T0 + 1000 + NOTIFY_COOLDOWN_MS),
);
check("音效：不同 session 各自去重", shouldPlayAlertSound("s2", "approval", "x", ctx(), T0));
check("音效：不同 kind 各自去重", shouldPlayAlertSound("s1", "done", "", ctx(), T0));
check("音效：enabled=false 不播", !shouldPlayAlertSound("s3", "done", "", ctx({ enabled: false }), T0));
check(
  "音效：聚焦抑制不留去重紀錄（失焦後仍可播）",
  !shouldPlayAlertSound("s4", "done", "", ctx({ windowFocused: true }), T0) &&
    shouldPlayAlertSound("s4", "done", "", ctx(), T0 + 1),
);
check("音效：script 永不播", !shouldPlayAlertSound("s5", "script", "", ctx(), T0));

// 與桌面通知互相獨立：各記各的冷卻、各用各的 enabled
check("桌面通知先發不消耗音效冷卻", (() => {
  const a = shouldDesktopNotify("s6", "error", "", ctx(), T0);
  const b = shouldPlayAlertSound("s6", "error", "", ctx(), T0);
  return a && b;
})());
check("音效先播不消耗桌面通知冷卻", (() => {
  const b = shouldPlayAlertSound("s7", "error", "", ctx(), T0);
  const a = shouldDesktopNotify("s7", "error", "", ctx(), T0);
  return a && b;
})());
check(
  "桌面通知關閉不影響音效",
  !shouldDesktopNotify("s8", "done", "", ctx({ enabled: false }), T0) &&
    shouldPlayAlertSound("s8", "done", "", ctx({ enabled: true }), T0),
);
clearNotifyDedupe("s1");
check("clearNotifyDedupe 一併清音效冷卻", shouldPlayAlertSound("s1", "approval", "y", ctx(), T0 + 2000));

// ---- 選擇的編碼 / 解析 ----
check("decode off", decodeChoice("off")?.type === "off");
check("decode preset", JSON.stringify(decodeChoice("preset:bell")) === '{"type":"preset","id":"bell"}');
check("decode 未知 preset → null", decodeChoice("preset:nope") === null);
check("decode 原型鏈 key → null", decodeChoice("preset:toString") === null);
check("decode file", JSON.stringify(decodeChoice("file:C:\\a b\\x.wav")) === '{"type":"file","path":"C:\\\\a b\\\\x.wav"}');
check("decode 空路徑 → null", decodeChoice("file:") === null);
check("decode 非字串 → null", decodeChoice(42) === null);
for (const c of [
  { type: "off" as const },
  { type: "preset" as const, id: "chime" as const },
  { type: "file" as const, path: "/tmp/a:b.ogg" },
]) {
  check(`round trip ${encodeChoice(c)}`, JSON.stringify(decodeChoice(encodeChoice(c))) === JSON.stringify(c));
}

// ---- 持久化 ----
check("null → 預設", JSON.stringify(parseSoundChoices(null)) === JSON.stringify(DEFAULT_SOUND_CHOICES));
check("壞 JSON → 預設", JSON.stringify(parseSoundChoices("{oops")) === JSON.stringify(DEFAULT_SOUND_CHOICES));
check("非物件 → 預設", JSON.stringify(parseSoundChoices("123")) === JSON.stringify(DEFAULT_SOUND_CHOICES));
{
  const c = parseSoundChoices(JSON.stringify({ done: "off", error: "garbage", plan: "file:/x.mp3" }));
  check("單欄還原", c.done.type === "off" && c.plan.type === "file");
  check("壞欄位退回預設", JSON.stringify(c.error) === JSON.stringify(DEFAULT_SOUND_CHOICES.error));
  check("缺欄位用預設", JSON.stringify(c.approval) === JSON.stringify(DEFAULT_SOUND_CHOICES.approval));
  const again = parseSoundChoices(serializeSoundChoices(c));
  check("serialize round trip", JSON.stringify(again) === JSON.stringify(c));
}

// ---- 種類 / 預設 ----
const allKinds: NotifyKind[] = [
  "approval", "question", "plan", "done", "error", "interrupted", "stalled", "script", "phone",
];
check("script 與 phone 不是 SoundKind", !isSoundKind("script") && !isSoundKind("phone"));
check("其餘都是 SoundKind", allKinds.filter((k) => k !== "script" && k !== "phone").every(isSoundKind));
check("SOUND_KINDS 涵蓋 7 種", SOUND_KINDS.length === 7);
check("每種都有預設", SOUND_KINDS.every((k) => DEFAULT_SOUND_CHOICES[k] !== undefined));
check(
  "預設 choice 的 preset 都存在",
  SOUND_KINDS.every((k) => {
    const c = DEFAULT_SOUND_CHOICES[k];
    return c.type !== "preset" || c.id in SOUND_PRESETS;
  }),
);

// ---- 內建音色 ----
check("至少 4 種音色", PRESET_IDS.length >= 4);
const sigs = new Set(
  PRESET_IDS.map((id) =>
    JSON.stringify(SOUND_PRESETS[id].map((n) => [n.freq, n.start, n.dur, n.wave])),
  ),
);
check("音色配方彼此不同", sigs.size === PRESET_IDS.length);
for (const id of PRESET_IDS) {
  const notes = SOUND_PRESETS[id];
  check(`${id}: 有音符`, notes.length > 0);
  check(
    `${id}: 參數合理`,
    notes.every(
      (n) => n.freq >= 80 && n.freq <= 4000 && n.start >= 0 && n.dur > 0.02 && n.gain > 0 && n.gain <= 1,
    ),
  );
  check(`${id}: 總長 ≤ 1.5 秒`, Math.max(...notes.map((n) => n.start + n.dur)) <= 1.5);
}

// ---- 音量 / MIME ----
check("音量夾 0-100", clampVolume(-5) === 0 && clampVolume(150) === 100 && clampVolume(42.6) === 43);
check("音量 NaN → 預設 70", clampVolume(NaN) === 70);
check("mime wav", mimeForSoundPath("C:\\a\\B.WAV") === "audio/wav");
check("mime mp3", mimeForSoundPath("/a/b.mp3") === "audio/mpeg");
check("mime ogg", mimeForSoundPath("x.ogg") === "audio/ogg");
check("mime 不支援", mimeForSoundPath("x.exe") === null && mimeForSoundPath("noext") === null);

console.log(`notify-sound: ${passed} checks passed`);
