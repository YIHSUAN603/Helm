import type { AcpLaunchSpec, AgentLauncher } from "../agents/types.ts";

export function normalizeAcpLaunch(raw: unknown): AcpLaunchSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { command, args = [], env, sessionId } = raw as Record<string, unknown>;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) return undefined;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) return undefined;
  if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId)) return undefined;
  if (env !== undefined && (
    !env || typeof env !== "object" || Array.isArray(env) ||
    Object.entries(env).some(([key, value]) =>
      !key || key.includes("=") || key.includes("\0") || typeof value !== "string" || value.includes("\0"))
  )) return undefined;
  return {
    command, args: [...args],
    ...(env !== undefined && { env: { ...env } as Record<string, string> }),
    ...(sessionId !== undefined && { sessionId }),
  };
}

export function createAcpLaunch(
  launcher: AgentLauncher,
  recipeEnv?: Record<string, string>,
): AcpLaunchSpec | undefined {
  const spec = launcher.acp;
  if (!spec) return undefined;
  return {
    command: spec.command,
    args: [...(spec.args ?? [])],
    env: recipeEnv || spec.env ? { ...recipeEnv, ...spec.env } : undefined,
  };
}

/** Earlier ACP snapshots stored only the merged environment for the active adapter. */
export function recoverAcpRecipeEnv(
  launch: AcpLaunchSpec,
  launcher: AgentLauncher | undefined,
): Record<string, string> | undefined {
  if (!launcher?.acp || !launch.env) return undefined;
  const owned = new Set(Object.keys(launcher.acp.env ?? {}));
  const entries = Object.entries(launch.env).filter(([key]) => !owned.has(key));
  return entries.length ? Object.fromEntries(entries) : undefined;
}
