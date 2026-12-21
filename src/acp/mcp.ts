import type { InitializeResult } from "./types.ts";

export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { name: string; type: "http" | "sse"; url: string; headers: { name: string; value: string }[] };

export interface WorkspaceMcp {
  servers: AcpMcpServer[];
  invalid: boolean;
}

export function normalizeWorkspaceMcp(value: unknown): WorkspaceMcp {
  const servers: AcpMcpServer[] = [];
  if (value === undefined) return { servers, invalid: false };
  if (!Array.isArray(value) || value.length > 32) return { servers, invalid: true };

  const names = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") return { servers: [], invalid: true };
    const { name, type, command, args = [], url } = item as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim() || name.length > 128 || names.has(name)) {
      return { servers: [], invalid: true };
    }
    names.add(name);
    if (type === "http" || type === "sse") {
      if (typeof url !== "string" || url.length > 2_048) return { servers: [], invalid: true };
      try {
        const endpoint = new URL(url);
        if (!["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
          return { servers: [], invalid: true };
        }
        servers.push({ name, type, url: endpoint.href, headers: [] });
      } catch {
        return { servers: [], invalid: true };
      }
    } else if ((type === "stdio" || type === undefined) &&
        typeof command === "string" && command.trim() && !command.includes("\0") &&
        Array.isArray(args) && args.every((arg) => typeof arg === "string" && !arg.includes("\0"))) {
      servers.push({ name, command, args: [...args], env: [] });
    } else {
      return { servers: [], invalid: true };
    }
  }
  return { servers, invalid: false };
}

export function selectWorkspaceMcp(
  servers: readonly AcpMcpServer[],
  capabilities: InitializeResult["agentCapabilities"]["mcpCapabilities"],
): { supported: AcpMcpServer[]; unsupported: string[] } {
  const supported: AcpMcpServer[] = [];
  const unsupported: string[] = [];
  for (const server of servers) {
    if (!("type" in server) || capabilities?.[server.type]) supported.push(server);
    else unsupported.push(server.name);
  }
  return { supported, unsupported };
}
