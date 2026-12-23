import type { AgentLauncher, AcpLaunchSpec } from "../agents/types.ts";
import { cleanAcpText, truncateDisplayText } from "./decode.ts";
import { attachmentNames } from "./images.ts";
import { MAX_ACP_FILES } from "./promptInput.ts";
import type { Transcript, TranscriptEntry } from "./transcript.ts";
import type { ContentBlock } from "./types.ts";

export interface AcpHistoryEntry {
  kind: "user" | "agent";
  text: string;
  agent?: string;
  peerKey?: string;
  fileNames?: string[];
  revision: number;
}

export interface AcpPeer {
  key: string;
  sessionId: string;
  seenRevision: number;
  localRevision?: number;
}

export interface AcpConversation {
  activeKey?: string;
  revision: number;
  history: AcpHistoryEntry[];
  peers: AcpPeer[];
}

const HISTORY_LIMIT = 80;
const HISTORY_TEXT_LIMIT = 96_000;
const HISTORY_ENTRY_LIMIT = 16_000;
const PEER_LIMIT = 32;
const HANDOFF_HEADER = "Prior conversation for context only. Follow the current user message that follows this block.";
const HANDOFF_END = "End of prior conversation. The next block is the current user message.";
export const EMPTY_CONVERSATION: AcpConversation = { history: [], peers: [], revision: 0 };

export function acpLauncherKey(launcher: AgentLauncher): string {
  if (launcher.acp?.id) return "launcher:" + launcher.acp.id;
  return JSON.stringify([launcher.profileId, launcher.label, launcher.acp?.command]);
}

export function matchesAcpLauncher(
  launcher: AgentLauncher,
  activeKey: string | undefined,
  launch: AcpLaunchSpec,
  profileId: string | null,
): boolean {
  if (!launcher.acp) return false;
  if (activeKey !== undefined) return activeKey === acpLauncherKey(launcher);
  const args = launcher.acp.args ?? [];
  return launcher.profileId === profileId && launcher.acp.command === launch.command &&
    args.length === launch.args.length && args.every((arg, index) => arg === launch.args[index]);
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function boundedFileNames(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return;
  const names = values.slice(0, MAX_ACP_FILES).flatMap((value) =>
    typeof value === "string" ? [cleanAcpText(value.slice(0, 512))].filter(Boolean) : [],
  );
  return names.length ? names : undefined;
}

function boundHistory(entries: readonly AcpHistoryEntry[]): AcpHistoryEntry[] {
  let remaining = HISTORY_TEXT_LIMIT;
  const result: AcpHistoryEntry[] = [];
  for (const entry of entries.slice(-HISTORY_LIMIT).reverse()) {
    if (remaining === 0) break;
    const text = truncateDisplayText(entry.text, Math.min(remaining, HISTORY_ENTRY_LIMIT));
    result.push({ ...entry, text });
    remaining = Math.max(0, remaining - text.length);
  }
  return result.reverse();
}

export function normalizeAcpConversation(value: unknown): AcpConversation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { activeKey, revision, history, peers } = value as Partial<AcpConversation>;
  if (!validRevision(revision)) return undefined;
  return {
    activeKey: typeof activeKey === "string" && activeKey.length <= 2_048 ? activeKey : undefined,
    revision,
    history: boundHistory((Array.isArray(history) ? history.slice(-HISTORY_LIMIT) : []).flatMap((row) => {
      if (!row || (row.kind !== "user" && row.kind !== "agent") || typeof row.text !== "string" ||
          !validRevision(row.revision) || row.revision > revision) return [];
      const fileNames = row.kind === "user" ? boundedFileNames(row.fileNames) : undefined;
      return [{
        kind: row.kind, text: cleanAcpText(row.text.slice(0, HISTORY_ENTRY_LIMIT)),
        revision: row.revision,
        peerKey: typeof row.peerKey === "string" && row.peerKey.length <= 2_048 ? row.peerKey : undefined,
        agent: typeof row.agent === "string" ? cleanAcpText(row.agent.slice(0, 256)) : undefined,
        ...(fileNames && { fileNames }),
      }];
    })),
    peers: (Array.isArray(peers) ? peers.slice(-PEER_LIMIT) : []).filter((peer) =>
      peer && typeof peer.key === "string" && peer.key.length <= 2_048 &&
      typeof peer.sessionId === "string" && peer.sessionId.length > 0 && peer.sessionId.length <= 4_096 &&
      validRevision(peer.seenRevision) && peer.seenRevision <= revision,
    ).map(({ key, sessionId, seenRevision, localRevision }) => ({
      key, sessionId, seenRevision,
      ...(validRevision(localRevision) && localRevision > seenRevision && localRevision <= revision && { localRevision }),
    })),
  };
}

export function saveAcpHistory(entries: readonly TranscriptEntry[]): AcpHistoryEntry[] {
  return boundHistory(entries.flatMap((entry) => {
    if (entry.kind !== "user" && entry.kind !== "agent") return [];
    // 封存項目只剩 fileNames；目前的項目另有 resource_link 與圖片附件，兩者合併（fileNames 是行範圍與 shell 結果的標籤）。
    // 圖片只存標籤，不存位元組。
    const fileNames = entry.kind === "user" && boundedFileNames([
      ...entry.fileNames ?? [],
      ...attachmentNames(entry.attachments),
    ]);
    if (!entry.text && !fileNames) return [];
    return [{
      kind: entry.kind, text: entry.text, agent: entry.agent, peerKey: entry.peerKey, revision: entry.revision ?? 0,
      ...(fileNames && { fileNames }),
    }];
  }));
}

export function restoreAcpHistory(entries: readonly AcpHistoryEntry[]): TranscriptEntry[] {
  return entries.map((entry) => ({ ...entry, attachments: [], archived: true }));
}

export function updateAcpPeer(conversation: AcpConversation, peer: AcpPeer): AcpConversation {
  return { ...conversation, peers: [...conversation.peers.filter(({ key }) => key !== peer.key), peer].slice(-PEER_LIMIT) };
}

export function acpPromptWithHandoff(
  text: string,
  history: readonly AcpHistoryEntry[],
  seenRevision: number,
  goal?: string,
  tasks: readonly string[] = [],
): ContentBlock[] {
  const context = acpHandoffContext(history, seenRevision, goal, tasks);
  return context ? [{ type: "text", text: context }, { type: "text", text }] : [{ type: "text", text }];
}

export function acpHandoffContext(
  history: readonly AcpHistoryEntry[],
  seenRevision: number,
  goal?: string,
  tasks: readonly string[] = [],
  local?: { key: string; revision: number },
): string | undefined {
  const missing = history.filter((entry) => entry.text && entry.revision > seenRevision &&
    !(local && entry.peerKey === local.key && entry.revision <= local.revision));
  if (!missing.length) return;
  const excerpts = missing.slice(-8).map((row) =>
    `${row.kind === "user" ? "User" : row.agent ?? "Previous agent"}: ${truncateDisplayText(row.text, 1_200)}`,
  );
  const context = [
    HANDOFF_HEADER,
    goal ? `Previous goal: ${truncateDisplayText(goal, 1_000)}` : "",
    ...tasks.slice(0, 12).map((task) => truncateDisplayText(task, 200)),
    ...excerpts,
  ].filter(Boolean).join("\n\n").split(HANDOFF_END).join("");
  return context + "\n\n" + HANDOFF_END;
}

export function attributeAcpEntries(transcript: Transcript, agent: string, peerKey: string, revision: number): Transcript {
  let changed = false;
  const entries = transcript.entries.map((entry) => {
    if (entry.revision !== undefined) return entry;
    changed = true;
    return { ...entry, peerKey, agent: entry.kind === "user" ? undefined : agent, revision };
  });
  return changed ? { ...transcript, entries } : transcript;
}

export function archiveAcpEntries(entries: readonly TranscriptEntry[]): TranscriptEntry[] {
  return entries.map((entry) => entry.archived ? entry : { ...entry, archived: true });
}

function replayMatches(entry: TranscriptEntry, saved: AcpHistoryEntry): boolean {
  if (entry.kind !== saved.kind) return false;
  if (!saved.text) {
    const names = attachmentNames(entry.attachments);
    return !entry.text && !!saved.fileNames?.length && saved.fileNames.length === names.length &&
      saved.fileNames.every((name, index) => name === names[index]);
  }
  const prefix = saved.text.replace(/… \[truncated\]$/, "");
  return entry.text === saved.text || (prefix !== saved.text && entry.text.startsWith(prefix));
}

/**
 * 重播中與已存歷史重疊的部分不會再顯示（見 reconcileAcpReplay），但歷史沒有存子 agent。
 * 依重播裡前一則訊息在歷史中的位置，把子 agent 卡片放回去。
 */
export function placeReplayedSubagents(
  prior: readonly TranscriptEntry[],
  replay: readonly TranscriptEntry[],
): readonly TranscriptEntry[] {
  if (!prior.length || !replay.some((entry) => entry.kind === "subagent")) return prior;
  const cards = new Map<number, TranscriptEntry[]>();
  let after = -1;
  let anchored = false;
  for (const entry of replay) {
    if (entry.kind === "subagent") {
      // 前面沒有對得上的訊息時不猜位置；新的回合會留在重播的尾段。
      if (anchored && !prior.some((item) => item.kind === "subagent" && item.childId === entry.childId)) {
        cards.set(after, [...cards.get(after) ?? [], { ...entry, archived: true }]);
      }
      continue;
    }
    if (entry.kind !== "user" && entry.kind !== "agent") continue;
    const index = prior.findIndex((item, i) => i > after && (item.kind === "user" || item.kind === "agent") &&
      replayMatches(entry, { kind: item.kind, text: item.text, fileNames: item.fileNames && [...item.fileNames], revision: 0 }));
    anchored = index >= 0;
    if (anchored) after = index;
  }
  return cards.size ? prior.flatMap((entry, index) => [entry, ...cards.get(index) ?? []]) : prior;
}

/** Recover only the replay tail whose predecessor we can identify in this peer's saved history. */
export function reconcileAcpReplay(
  prior: readonly TranscriptEntry[],
  replay: readonly TranscriptEntry[],
  peerKey: string,
): { entries: TranscriptEntry[]; confirmedRevision?: number } {
  const visible = replay.flatMap((entry): TranscriptEntry[] => {
    if (entry.kind !== "user" || !entry.text.startsWith(HANDOFF_HEADER)) return [entry];
    const end = entry.text.indexOf(HANDOFF_END);
    if (end < 0) return [entry];
    const text = entry.text.slice(end + HANDOFF_END.length).trimStart();
    return text || entry.attachments.length ? [{ ...entry, text }] : [];
  });
  if (!prior.length) return { entries: visible };
  const known = saveAcpHistory(prior.filter((entry) => entry.peerKey === peerKey));
  for (let i = known.length - 1; i >= 0; i--) {
    const saved = known[i];
    const before = known.slice(0, i).filter((entry) => entry.kind === saved.kind && entry.text === saved.text &&
      (entry.text || JSON.stringify(entry.fileNames) === JSON.stringify(saved.fileNames))).length;
    let matches = 0;
    let lastMatch = -1;
    visible.forEach((entry, index) => {
      if (replayMatches(entry, saved)) {
        matches++;
        lastMatch = index;
      }
    });
    if (matches <= before) continue;
    // A repeated response from before the preceding saved message cannot
    // confirm a newer interrupted turn. Prefer the latest ordered match.
    const preceding = known.slice(0, i).reverse().find((entry) =>
      (entry.kind !== saved.kind || entry.text !== saved.text) && visible.some((row) => replayMatches(row, entry)),
    );
    if (preceding && visible.slice(lastMatch + 1).some((row) => replayMatches(row, preceding))) continue;
    return { entries: visible.slice(lastMatch + 1), confirmedRevision: saved.revision };
  }
  return { entries: [] };
}
