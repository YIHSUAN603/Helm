import { AcpRequestError } from "./client.ts";
import type { AgentAuthMethod } from "./types.ts";

export type AcpStartupFailure =
  | { kind: "missingAdapter" | "timeout" | "other" }
  | { kind: "authRequired"; authMethods?: readonly AgentAuthMethod[]; loginCommand?: string };

export class AcpStartupTimeout extends Error {
  constructor() {
    super("ACP startup timed out");
    this.name = "AcpStartupTimeout";
  }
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
  if (error instanceof AcpStartupTimeout) return { kind: "timeout" };
  if ((error instanceof AcpRequestError && error.code === -32000) || loginInProgress ||
      /authenticat|unauthori[sz]ed|not logged in|sign in|login required/i.test(details)) {
    const loginCommand = profileId === "codex" ? "codex login" :
      profileId === "claude-code" ? "claude auth login" : undefined;
    return { kind: "authRequired", authMethods, loginCommand };
  }
  return { kind: "other" };
}
