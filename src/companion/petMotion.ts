// Companion 寵物的逐幀運動（純函式，時間由呼叫端注入；node 測試可直接載入）。
//
// 為什麼不用 CSS keyframes：換動作時元素得重新掛載、keyframes 從頭播，寵物會從
// 散步的半路瞬間跳回停留點、或一下子跳到甲板最左邊；忙碌數一變、播放時長在動畫
// 進行中被改掉，瀏覽器會用新時長重算進度，位置與影格也跟著跳。這裡改成每一幀
// 從「現在在哪、現在播到第幾格」往前推，任何切換都從當下狀態接續：要回停留點
// 就走回去、要散步就從所在位置出發、只有換了動畫列才從第一格開始。
import type { Behavior, Motion } from "./behavior.ts";
import { FRAME_MS, PET_ANIMS, type PetAnim } from "./petAnimation.ts";

/** 散步（stroll）橫越甲板一次的時間，不受速度影響。 */
export const STROLL_CROSS_MS = 7_000;
/** 走回停留點 / 進場 / 退場橫越整個甲板的時間（與 store 的 TRAVEL_MS 相同）。 */
export const WALK_CROSS_MS = 1_200;
/** 從隱藏或半透明回到完全顯示的淡入時間。 */
const FADE_IN_MS = 240;

export interface PetMotionState {
  /** 甲板上的位置，0 = 最左、1 = 最右（以可移動寬度為單位）；退場時會小於 0。 */
  x: number;
  dir: 1 | -1;
  /** 目前畫面上播的動畫列（走路時會蓋掉 behavior.anim）。 */
  anim: PetAnim;
  /** 影格位置（含小數），取整數部分顯示。 */
  frame: number;
  motion: Motion;
  opacity: number;
}

export interface PetMotionInput {
  behavior: Pick<Behavior, "anim" | "motion" | "speed">;
  /** 停留點（使用者拖放過的 deckX）。 */
  home: number;
  /** 拖曳中的位置；null = 沒在拖。 */
  dragX: number | null;
  /** 滑鼠停在牠身上：影格暫停（像在看你），位置照常。 */
  paused: boolean;
  /** prefers-reduced-motion：只顯示每個狀態的第一格，不位移。 */
  reduced: boolean;
}

export function initialPetMotion(home: number, behavior: Pick<Behavior, "anim" | "motion">): PetMotionState {
  return {
    x: behavior.motion === "enter" ? 1 : home,
    dir: -1,
    anim: behavior.anim,
    frame: 0,
    motion: behavior.motion,
    opacity: behavior.motion === "enter" || behavior.motion === "hidden" ? 0 : 1,
  };
}

/** 往 target 走一步；回傳新位置與是否已抵達。 */
function walk(x: number, target: number, rate: number, dt: number): { x: number; arrived: boolean } {
  const step = rate * dt;
  if (Math.abs(target - x) <= step) return { x: target, arrived: true };
  return { x: x + Math.sign(target - x) * step, arrived: false };
}

function runAnim(dir: 1 | -1): PetAnim {
  return dir > 0 ? "running-right" : "running-left";
}

/** 推進 dt 毫秒。dt 由呼叫端夾住上限（分頁切走回來時不會一步跨過整個甲板）。 */
export function stepPetMotion(s: PetMotionState, input: PetMotionInput, dt: number): PetMotionState {
  const { behavior, home, dragX } = input;
  let { x, dir, opacity } = s;
  let motion: Motion = behavior.motion;
  let anim: PetAnim = behavior.anim;
  let frameRate = behavior.speed;

  // 換動作的那一刻：只有「進場」需要重新起跑（從甲板右緣、透明開始）。
  if (motion !== s.motion && motion === "enter") {
    x = 1;
    opacity = 0;
  }

  if (dragX !== null) {
    x = dragX;
    anim = "failed";
    motion = "stay";
  } else if (input.reduced) {
    x = home;
  } else if (motion === "stroll") {
    const rate = 1 / STROLL_CROSS_MS;
    // 退場後回來、或被拖到界外時先夾回甲板內，再從那裡出發。
    x = Math.min(1, Math.max(0, x)) + dir * rate * dt;
    if (x >= 1) {
      x = 1 - (x - 1);
      dir = -1;
    } else if (x <= 0) {
      x = -x;
      dir = 1;
    }
    x = Math.min(1, Math.max(0, x));
    anim = runAnim(dir);
  } else if (motion === "exit") {
    dir = -1;
    x -= dt / WALK_CROSS_MS;
    anim = "running-left";
    frameRate = 1;
  } else if (motion === "stay" || motion === "enter") {
    const w = walk(x, home, 1 / WALK_CROSS_MS, dt);
    if (!w.arrived) {
      dir = home > x ? 1 : -1;
      anim = runAnim(dir);
      frameRate = 1;
    }
    x = w.x;
  }
  // here / hold-last / hidden：原地不動。

  // 透明度：退場淡出（與走出甲板同步）、隱藏時歸零，其餘淡入到完全顯示。
  if (motion === "hidden") opacity = 0;
  else if (motion === "exit") opacity = Math.max(0, opacity - dt / WALK_CROSS_MS);
  else opacity = Math.min(1, opacity + dt / FADE_IN_MS);

  // 影格：換了動畫列才從第一格開始；速度變了只改推進速率，不會跳格。
  const frames = PET_ANIMS[anim].frames;
  let frame = anim === s.anim ? s.frame : 0;
  if (input.reduced) frame = 0;
  else if (!input.paused) frame += (dt * (frameRate > 0 ? frameRate : 1)) / FRAME_MS;
  if (motion === "hold-last" && dragX === null) frame = Math.min(frame, frames - 1);
  else frame %= frames;

  return { x, dir, anim, frame, motion, opacity };
}

/**
 * 距離下一次畫面會變還有多久；s 是以同一份 input 推進過的狀態。
 * 0 = 正在連續變化（位置、透明度、拖曳），下一幀就要更新；null = 輸入沒變就
 * 永遠不會變；其他 = 下一格影格到期的毫秒數。
 *
 * 回傳非 0 時，拿同一份 input 推進再久也只有影格會動，呼叫端睡醒後可以把整段
 * 經過時間一次補上，不必夾上限。
 */
export function nextUpdateIn(s: PetMotionState, input: PetMotionInput): number | null {
  if (input.dragX !== null) return 0;
  if (s.opacity !== (s.motion === "hidden" || s.motion === "exit" ? 0 : 1)) return 0;
  if (!input.reduced) {
    // exit 淡完後 x 仍在往外走，整段都算連續，免得睡醒一次補太多。
    if (s.motion === "stroll" || s.motion === "exit") return 0;
    if ((s.motion === "stay" || s.motion === "enter") && s.x !== input.home) return 0;
  }
  if (s.motion === "hidden" || s.motion === "exit" || input.reduced || input.paused) return null;
  if (s.motion === "hold-last" && s.frame >= PET_ANIMS[s.anim].frames - 1) return null;
  const speed = input.behavior.speed > 0 ? input.behavior.speed : 1;
  return ((Math.floor(s.frame) + 1 - s.frame) * FRAME_MS) / speed;
}

/** 這一刻要顯示的格（欄號）。 */
export function frameColumn(s: PetMotionState): number {
  return Math.floor(s.frame) % PET_ANIMS[s.anim].frames;
}

/** 甲板在螢幕上的水平範圍（px），只需要 getBoundingClientRect 的 left / width。 */
export interface DeckSpan {
  left: number;
  width: number;
}

/**
 * 甲板被擠寬擠窄時（旁邊的 fleet chip、用量表出現或消失），把 x 換算成新甲板
 * 上的值，讓寵物在螢幕上留在原處。x 是「可移動寬度」的比例，甲板一變寬窄，
 * 同一個 x 就落在不同的 px —— 不換算的話寵物會瞬間跳一下。之後要不要走回
 * 停留點，交給 stepPetMotion 照平常的速度走。
 *
 * 甲板外的 x（退場途中 < 0、進場起點 1 以外）原樣保留：那是動畫的一部分，
 * 不是版面造成的位置。新甲板放不下寵物時也原樣保留，等版面恢復再說。
 */
export function rebaseDeckX(x: number, from: DeckSpan, to: DeckSpan, petWidth: number): number {
  if (x < 0 || x > 1) return x;
  const fromSpan = from.width - petWidth;
  const toSpan = to.width - petWidth;
  if (fromSpan <= 0 || toSpan <= 0) return x;
  const px = from.left + fromSpan * x;
  return Math.min(1, Math.max(0, (px - to.left) / toSpan));
}
