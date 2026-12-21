// Agent registry：合併內建 profiles/launchers 與使用者 agents.json。
import { invoke } from "@tauri-apps/api/core";
import { catalogLauncher, savedCatalogAgents } from "./acpCatalog.ts";
// .ts 副檔名：讓 node 測試（strip-types 模式）能直接載入本模組。
import { BUILTIN_LAUNCHERS, BUILTIN_PROFILES, GENERIC_PROFILE } from "./builtins.ts";
import { deriveNotifySignal } from "./engine.ts";
import { normalizeResume } from "./resume.ts";
import { normalizeAcpLaunch } from "../acp/launch.ts";
import { normalizeWorkspaceMcp } from "../acp/mcp.ts";
import type { AcpInstallGuide, AgentConfig, AgentLauncher, AgentProfile } from "./types";

let profiles = new Map<string, AgentProfile>();
let launchers: AgentLauncher[] = [];
let acpWorkspaceMcp = new Map<string, unknown>();
// detectOutput 的編譯快取（null = 無效 regex）：detectProfile 在尚未偵測到
// agent 的 session 每次 scan 都會跑，不能每次重編。profiles 變動時重建。
let detectRegexes = new Map<string, RegExp | null>();

function compileDetectRegexes() {
  detectRegexes = new Map(
    [...profiles.values()].map((p) => {
      if (!p.detectOutput) return [p.id, null] as const;
      try {
        // g：detectProfile 要找最後一次出現的位置（見下方）。
        return [p.id, new RegExp(p.detectOutput, "gi")] as const;
      } catch {
        return [p.id, null] as const; // 無效 regex 忽略
      }
    }),
  );
}

function reset() {
  profiles = new Map(BUILTIN_PROFILES.map((p) => [p.id, p]));
  launchers = [...BUILTIN_LAUNCHERS];
  acpWorkspaceMcp = new Map();
  compileDetectRegexes();
}
reset();

/**
 * 使用者 profile 的欄位正規化。pattern 類欄位一律照原樣採用（無效 regex 在
 * 使用點各自吞掉），但 resume 例外：它會被寫進 PTY 去執行，半殘的樣板可能接到
 * 錯的對話，所以在這裡就收斂成「可用」或「沒有」（見 resume.normalizeResume）。
 */
export function normalizeProfile(p: AgentProfile): AgentProfile {
  return { ...p, resume: normalizeResume(p.resume) };
}

function normalizeInstallGuide(raw: unknown): AcpInstallGuide | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { command, docs } = raw as AcpInstallGuide;
  const install = typeof command === "string" && command.length <= 1_000 ? command : undefined;
  const link = typeof docs === "string" && /^https:\/\//i.test(docs) ? docs : undefined;
  return install || link ? { command: install, docs: link } : undefined;
}

export function normalizeLauncher(raw: unknown): AgentLauncher | null {
  if (!raw || typeof raw !== "object") return null;
  const { label, command, profileId, acp } = raw as Record<string, unknown>;
  if (typeof label !== "string" || !label.trim() || typeof command !== "string") return null;
  if (profileId !== null && typeof profileId !== "string") return null;
  if (acp === undefined) return { label, command, profileId };
  const spec = normalizeAcpLaunch(acp);
  if (!spec || command !== "") return null;
  const { id: rawId, install: rawInstall } = acp as { id?: unknown; install?: unknown };
  const id = typeof rawId === "string" && /^[a-zA-Z0-9._-]{1,100}$/.test(rawId) ? rawId : undefined;
  const install = normalizeInstallGuide(rawInstall);
  return { label, command, profileId, acp: { command: spec.command, args: spec.args, env: spec.env, ...(id && { id }), ...(install && { install }) } };
}

export function normalizeConfiguredLaunchers(raw: unknown): AgentLauncher[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set<string>();
  return raw.flatMap((entry) => {
    const launcher = normalizeLauncher(entry);
    if (!launcher) return [];
    const id = launcher.acp?.id;
    if (id) {
      if (ids.has(id)) return [];
      ids.add(id);
    }
    return [launcher];
  });
}

/** 啟動時載入使用者設定。自訂 launcher 可以覆寫同名、同 profile 的內建選項。 */
export async function initRegistry(): Promise<void> {
  reset();
  try {
    const raw = await invoke<string | null>("read_agents_config");
    if (!raw) return;
    const cfg = JSON.parse(raw) as AgentConfig;
    if (cfg.acpWorkspaceMcp && typeof cfg.acpWorkspaceMcp === "object" && !Array.isArray(cfg.acpWorkspaceMcp)) {
      acpWorkspaceMcp = new Map(Object.entries(cfg.acpWorkspaceMcp));
    }
    for (const p of cfg.profiles ?? []) profiles.set(p.id, normalizeProfile(p));
    const configured = normalizeConfiguredLaunchers(cfg.launchers);
    launchers = [
      ...launchers.filter((launcher) => !configured.some((custom) =>
        (launcher.acp?.id && custom.acp?.id === launcher.acp.id) ||
        (custom.label === launcher.label && custom.profileId === launcher.profileId),
      )),
      ...configured,
    ];
    compileDetectRegexes();
  } catch {
    // 設定不存在或格式錯誤時，靜默沿用內建。
  }
}

export function getProfile(id: string | null | undefined): AgentProfile {
  if (id && profiles.has(id)) return profiles.get(id)!;
  return GENERIC_PROFILE;
}

export function listLaunchers(): AgentLauncher[] {
  const configuredIds = new Set(launchers.map((launcher) => launcher.acp?.id));
  return [...launchers, ...savedCatalogAgents().flatMap((agent) => {
    const launcher = catalogLauncher(agent);
    return launcher?.acp && !configuredIds.has(launcher.acp.id) ? [launcher] : [];
  })];
}

export function getAcpWorkspaceMcp(workspaceId: string) {
  return normalizeWorkspaceMcp(acpWorkspaceMcp.get(workspaceId));
}

// 最後一次命中的位置（-1 = 沒命中）。空字串命中時手動前進，避免無窮迴圈。
function lastMatchIndex(re: RegExp, text: string): number {
  re.lastIndex = 0;
  let last = -1;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    last = m.index;
    if (m[0] === "") re.lastIndex++;
  }
  return last;
}

/**
 * 從輸出被動偵測 agent（供在 shell 內手動啟動的情形）。畫面上同時有兩個 agent
 * 的字樣時（前一個 agent 結束後的殘留畫面 + 剛啟動的下一個），取最後出現的，
 * 也就是最新的那個。
 */
export function detectProfile(text: string): AgentProfile | null {
  let best: AgentProfile | null = null;
  let bestIndex = -1;
  for (const p of profiles.values()) {
    const re = detectRegexes.get(p.id);
    if (!re) continue;
    const index = lastMatchIndex(re, text);
    if (index > bestIndex) {
      best = p;
      bestIndex = index;
    }
  }
  return best;
}

/** 從 OSC 7501 回報的 `app=` 偵測 agent（完全相等比對）。 */
export function detectProgramStatusProfile(app: string | undefined): AgentProfile | null {
  if (!app) return null;
  for (const p of profiles.values()) {
    if (p.programStatus?.app === app) return p;
  }
  return null;
}

/**
 * 從 OSC 9 通知訊息偵測 agent：waiting 前綴（如 "Approval requested"）夠
 * 特異，可兼作尚未偵測 session 的辨識；其他通知訊息（任意文字）不做偵測。
 */
export function detectNotifyProfile(message: string): AgentProfile | null {
  for (const p of profiles.values()) {
    if (deriveNotifySignal(p, message)?.state === "waiting") return p;
  }
  return null;
}
