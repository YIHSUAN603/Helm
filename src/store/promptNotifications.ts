import type { AgentProfile } from "../agents/types";
import { approvalDetailsFor, derivePromptMenu } from "../agents/engine.ts";

export interface PromptButtons {
  promptId: string;
  labels: string[];
}

export interface PromptSelection {
  sessionId: string;
  promptId: string;
  index: number;
}

interface TerminalScreen {
  text: string;
  applicationCursorKeys: boolean;
}

type ReadScreen = () => TerminalScreen | undefined;

const sources = new Map<string, ReadScreen>();
const pending = new Map<string, { id: string; screen: TerminalScreen; inputs: string[] }>();

export function registerPromptScreen(sessionId: string, read: ReadScreen): () => void {
  sources.set(sessionId, read);
  return () => {
    if (sources.get(sessionId) !== read) return;
    sources.delete(sessionId);
    invalidatePromptButtons(sessionId);
  };
}

export function invalidatePromptButtons(sessionId: string): void {
  pending.delete(sessionId);
}

export function readApprovalDetails(
  sessionId: string,
  profile: AgentProfile,
  fallback?: string,
): string | undefined {
  const screen = sources.get(sessionId)?.();
  return screen && approvalDetailsFor(profile, screen.text, fallback);
}

export function promptButtons(
  sessionId: string,
  profile: AgentProfile,
): { body: string; buttons: PromptButtons } | undefined {
  const screen = sources.get(sessionId)?.();
  if (!screen) return;
  const menu = derivePromptMenu(profile, screen.text, screen.applicationCursorKeys);
  if (!menu) return;
  // Windows toasts support five buttons. The notification body opens the pane
  // for any remaining choices or choices requiring written input.
  const choices = menu.choices.slice(0, 5);

  const id = crypto.randomUUID();
  pending.set(sessionId, { id, screen, inputs: choices.map(({ input }) => input) });
  return {
    body: menu.body,
    buttons: { promptId: id, labels: choices.map(({ label }) => label) },
  };
}

/** Resolve a native button to local keystrokes after checking the live screen again. */
export function consumePromptSelection({ sessionId, promptId, index }: PromptSelection): string | undefined {
  const offered = pending.get(sessionId);
  if (!offered || offered.id !== promptId) return;
  const input = offered.inputs[index];
  if (!Number.isInteger(index) || input === undefined) return;
  invalidatePromptButtons(sessionId);
  const live = sources.get(sessionId)?.();
  if (
    live?.text === offered.screen.text &&
    live.applicationCursorKeys === offered.screen.applicationCursorKeys
  ) return input;
}
