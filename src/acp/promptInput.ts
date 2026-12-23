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

export function matchAcpCommands(draft: string, commands: readonly AvailableCommand[]): AvailableCommand[] {
  if (!/^\/[^\s/]*$/.test(draft)) return [];
  const prefix = draft.slice(1).toLowerCase();
  const matches = commands.filter(({ name }) => name !== "model" && /^[^\s/]+$/.test(name) &&
    name.toLowerCase().startsWith(prefix));
  const exact = matches.find(({ name }) => name === prefix);
  return (exact ? [exact, ...matches.filter((command) => command !== exact)] : matches).slice(0, 8);
}

export function isAcpSlashCommand(text: string, commands: readonly AvailableCommand[]): boolean {
  const name = /^\/([^\s/]+)(?=\s|$)/.exec(text)?.[1];
  return name !== undefined && commands.some((command) => command.name === name);
}
