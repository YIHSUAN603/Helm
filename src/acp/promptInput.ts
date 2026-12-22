import { cleanAcpText } from "./decode.ts";
import type { AvailableCommand, ContentBlock } from "./types.ts";

export type AcpFileLink = Extract<ContentBlock, { type: "resource_link" }>;
export const MAX_ACP_FILES = 20;

export function acpFileLink(path: string): AcpFileLink | undefined {
  // Backslashes are literal characters in Unix filenames.
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(path);
  const normalized = windows ? path.replace(/\\/g, "/") : path;
  if (!windows && !normalized.startsWith("/")) return;
  const name = cleanAcpText(normalized.slice(normalized.lastIndexOf("/") + 1)).trim();
  if (!name) return;
  try {
    const encoded = normalized.split("/").map(encodeURIComponent).join("/");
    const uri = windows && normalized.startsWith("//")
      ? "file:" + encoded
      : "file://" + (windows ? "/" + encoded.replace(/^([A-Za-z])%3A/, "$1:") : encoded);
    return { type: "resource_link", name, uri };
  } catch {
    // A path with an unpaired UTF-16 surrogate cannot be represented as a URI.
    return;
  }
}

export function isAcpCommandPrefix(draft: string): boolean {
  return /^\/[^\s/]*$/.test(draft);
}

export function matchAcpCommands(
  draft: string,
  commands: readonly AvailableCommand[],
  modelShortcut?: string,
  clearShortcut?: string,
): AvailableCommand[] {
  if (!isAcpCommandPrefix(draft)) return [];
  const prefix = draft.slice(1).toLowerCase();
  const matches = new Map<string, AvailableCommand>();
  for (const command of commands) {
    const { name } = command;
    if (/^[^\s/]+$/.test(name) && name.toLowerCase().startsWith(prefix)) matches.set(name, command);
  }
  if (modelShortcut && "model".startsWith(prefix)) {
    // Keep the adapter's argument hint when bare /model opens Helm settings.
    matches.set("model", { ...matches.get("model"), name: "model", description: modelShortcut });
  }
  if (clearShortcut && "clear".startsWith(prefix)) {
    // Helm handles /clear itself, so an adapter's own /clear entry is replaced rather than listed twice.
    matches.set("clear", { name: "clear", description: clearShortcut });
  }
  const exact = matches.get(draft.slice(1));
  if (!exact) return [...matches.values()];
  matches.delete(exact.name);
  return [exact, ...matches.values()];
}

export function opensAcpModelPicker(draft: string, hasConfig: boolean, commands: readonly AvailableCommand[]): boolean {
  return draft.trim() === "/model" && (hasConfig || !isAcpSlashCommand("/model", commands));
}

/**
 * Bare /clear starts a fresh ACP session instead of reaching the agent: the protocol has no
 * "clear context" request, and an adapter's own /clear would leave Helm's transcript and handoff intact.
 */
export function isAcpClearCommand(draft: string): boolean {
  return draft.trim() === "/clear";
}

export function isAcpSlashCommand(text: string, commands: readonly AvailableCommand[]): boolean {
  const name = /^\/([^\s/]+)(?=\s|$)/.exec(text)?.[1];
  return name !== undefined && commands.some((command) => command.name === name);
}
