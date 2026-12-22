// 通知音效播放：內建音色走 Web Audio 即時合成，自選檔走 Rust 讀位元組 → Blob URL。
// 同一時間只播一個：新的播放會先停掉舊的（打斷而非疊加）。
import { readSoundFile } from "../ipc/sound";
import { SOUND_PRESETS, clampVolume, mimeForSoundPath, type SoundChoice } from "./soundChoice";

let ctx: AudioContext | null = null;
// 目前播放中的停止函式。
let stopCurrent: (() => void) | null = null;
// 遞增序號：自選檔是非同步讀取，讀完時若已有更新的播放請求就放棄，避免舊音效蓋過新的。
let seq = 0;

/** 主音量上限：合成波形的 1.0 已很大聲，留餘裕避免削波。 */
const MASTER_GAIN = 0.4;

function audioContext(): AudioContext {
  ctx ??= new AudioContext();
  return ctx;
}

export function stopSound(): void {
  stopCurrent?.();
  stopCurrent = null;
}

function playPreset(id: keyof typeof SOUND_PRESETS, volume: number): void {
  const ac = audioContext();
  if (ac.state === "suspended") void ac.resume();
  const master = ac.createGain();
  master.gain.value = (volume / 100) * MASTER_GAIN;
  master.connect(ac.destination);
  const t0 = ac.currentTime + 0.01;
  const oscs: OscillatorNode[] = [];
  for (const n of SOUND_PRESETS[id]) {
    const osc = ac.createOscillator();
    const g = ac.createGain();
    osc.type = n.wave;
    osc.frequency.value = n.freq;
    const s = t0 + n.start;
    // 包絡：5ms 起音，之後指數衰減到近乎 0，避免爆音。
    g.gain.setValueAtTime(0.0001, s);
    g.gain.linearRampToValueAtTime(n.gain, s + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, s + n.dur);
    osc.connect(g).connect(master);
    osc.start(s);
    osc.stop(s + n.dur + 0.02);
    oscs.push(osc);
  }
  stopCurrent = () => {
    for (const o of oscs) {
      try {
        o.stop();
      } catch {
        // 已經停了。
      }
    }
    master.disconnect();
  };
}

async function playFile(path: string, volume: number, mySeq: number): Promise<void> {
  const mime = mimeForSoundPath(path);
  if (!mime) throw new Error("unsupported sound file");
  const bytes = await readSoundFile(path);
  if (mySeq !== seq) return; // 讀取期間已有更新的播放請求
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const audio = new Audio(url);
  audio.volume = volume / 100;
  const cleanup = () => URL.revokeObjectURL(url);
  audio.addEventListener("ended", cleanup, { once: true });
  audio.addEventListener("error", cleanup, { once: true });
  stopCurrent = () => {
    audio.pause();
    cleanup();
  };
  await audio.play();
}

/**
 * 播放選擇的音效。回傳 Promise 只為了讓試聽按鈕能顯示失敗；正式提醒路徑
 * 呼叫端應 `.catch(() => {})`：音效壞掉不能影響通知流程。
 */
export async function playSound(choice: SoundChoice, volumePercent: number): Promise<void> {
  const mySeq = ++seq;
  stopSound();
  if (choice.type === "off") return;
  const volume = clampVolume(volumePercent);
  if (choice.type === "preset") {
    playPreset(choice.id, volume);
    return;
  }
  await playFile(choice.path, volume, mySeq);
}
