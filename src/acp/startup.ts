import { AcpRequestError } from "./client.ts";
import type { AgentAuthMethod } from "./types.ts";

export type AcpStartupFailure =
  | { kind: "missingAdapter" | "timeout" | "historyMissing" | "other" }
  | { kind: "authRequired"; authMethods?: readonly AgentAuthMethod[]; loginCommand?: string };

export class AcpStartupTimeout extends Error {
  constructor() {
    super("ACP startup timed out");
    this.name = "AcpStartupTimeout";
  }
}

/** 使用者從歷史清單選的對話接不上：不改開新對話，啟動直接失敗。 */
export class AcpHistoryMissing extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "AcpHistoryMissing";
  }
}

export function isAcpSessionMissing(error: AcpRequestError, sessionId: string): boolean {
  if (error.code === -32002 ||
      /(unknown|missing|no such|not found).*session|session.*(unknown|not found|does not exist)/i.test(error.message)) {
    return true;
  }
  // Codex persists the thread on its first prompt. Restarting the adapter before that
  // point can return a generic internal error with the actual cause in error.data.
  const { data } = error;
  return error.code === -32603 && typeof data === "object" && data !== null && "details" in data &&
    typeof data.details === "string" && data.details.trim() === `no rollout found for thread id ${sessionId}`;
}

export function classifyAcpStartupFailure({
  error, details, profileId, authMethods, loginInProgress,
}: {
  error: unknown;
  details: string;
  /** Agent profile of the pane; Registry launchers of Claude/Codex map to the same profiles. */
  profileId?: string | null;
  authMethods?: readonly AgentAuthMethod[];
  loginInProgress?: boolean;
}): AcpStartupFailure {
  if (typeof error === "object" && error !== null && "kind" in error && error.kind === "commandNotFound") {
    return { kind: "missingAdapter" };
  }
  if (error instanceof AcpHistoryMissing) return { kind: "historyMissing" };
  if (error instanceof AcpStartupTimeout) return { kind: "timeout" };
  if ((error instanceof AcpRequestError && error.code === -32000) || loginInProgress ||
      /authenticat|unauthori[sz]ed|not logged in|sign in|login required/i.test(details)) {
    const loginCommand = profileId === "codex" ? "codex login" :
      profileId === "claude-code" ? "claude auth login" : undefined;
    return { kind: "authRequired", authMethods, loginCommand };
  }
  return { kind: "other" };
}
