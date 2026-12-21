import { cleanAcpText } from "../acp/decode.ts";
import { isReservedEnvKey, isValidEnvKey } from "../store/workspaceGroups.ts";
import type { AgentLauncher } from "./types.ts";

export const ACP_REGISTRY_SITE = "https://agentclientprotocol.com/get-started/registry";
export const ACP_CUSTOM_SETUP = "https://github.com/YIHSUAN603/Helm#supported-agents--customization";

type Runtime = "npx" | "uvx";
type Package = { runtime: Runtime; package: string; args: string[]; env?: Record<string, string> };

export type CatalogAgent = {
  id: string;
  name: string;
  version: string;
  description?: string;
  docs?: string;
  distribution?: Package;
};

const STORAGE_KEY = "helm.acp.registryAgents";
const MAX_AGENTS = 500;
const MAX_SAVED = 100;
const SAFE_ID = /^[a-z0-9._-]{1,80}$/;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const NPM_NAME = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/;
const PYPI_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_ARG = /^[a-zA-Z0-9_./+=:@-]{1,120}$/;
const MAX_ENV = 16;
// Registry env may only toggle flags (the entries that use it disable auto-update). Values
// that could carry a URL, path or model name, and keys that change how npx/uvx load code,
// where they download from, or how TLS is verified, make the entry manual-only.
const FLAG_VALUE = /^(?:0|1|true|false|yes|no|on|off)$/i;
const RUNTIME_ENV = new RegExp("^(?:PATH|PATHEXT|HOME|USERPROFILE|NODE_\\w*|NPM_\\w*|COREPACK_\\w*|PYTHON\\w*|UV_\\w*|" +
  "PIP_\\w*|LD_\\w*|DYLD_\\w*|XDG_\\w*)$|PROXY|TLS|SSL|CERT|_CA_|BASE_URL", "i");
let cachedStorage: string | null | undefined;
let cachedAgents: CatalogAgent[] = [];

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function label(value: unknown, limit: number): string | undefined {
  return typeof value === "string" ? cleanAcpText(value.slice(0, limit)).trim() || undefined : undefined;
}

function docsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch { /* malformed documentation link */ }
}

function parsePackage(value: unknown, runtime: Runtime, version: string): Package | undefined {
  const item = record(value);
  if (!item || item.cmd !== undefined || item.command !== undefined) return;
  const env = packageEnv(item.env);
  if (env === null) return;
  const spec = item.package;
  if (typeof spec !== "string" || spec.length > 240) return;
  const versionAt = spec.lastIndexOf("@");
  const separatorAt = runtime === "uvx" && spec.includes("==") ? spec.indexOf("==") : versionAt;
  const pinLength = spec.slice(separatorAt).startsWith("==") ? 2 : 1;
  const name = separatorAt > 0 ? spec.slice(0, separatorAt) : spec;
  const pinnedVersion = separatorAt > 0 ? spec.slice(separatorAt + pinLength) : version;
  if (!(runtime === "npx" ? NPM_NAME : PYPI_NAME).test(name) || pinnedVersion !== version) return;
  const args = item.args ?? [];
  if (!Array.isArray(args) || args.length > 24 ||
      !args.every((arg): arg is string => typeof arg === "string" && SAFE_ARG.test(arg))) return;
  return { runtime, package: name + "@" + pinnedVersion, args: [...args], ...(env && { env }) };
}

/** Registry env is shown before install; anything Helm owns or cannot quote safely rejects the package. */
function packageEnv(value: unknown): Record<string, string> | undefined | null {
  if (value === undefined) return undefined;
  const env = record(value);
  if (!env) return null;
  const entries = Object.entries(env);
  if (entries.length > MAX_ENV || !entries.every(([key, item]) =>
    isValidEnvKey(key) && !isReservedEnvKey(key, true) && !RUNTIME_ENV.test(key) &&
    typeof item === "string" && FLAG_VALUE.test(item))) {
    return null;
  }
  return entries.length ? Object.fromEntries(entries) as Record<string, string> : undefined;
}

function parseAgent(value: unknown): CatalogAgent | undefined {
  const item = record(value);
  if (!item) return;
  const { id, version } = item;
  const name = label(item.name, 100);
  const shownVersion = label(version, 40);
  if (typeof id !== "string" || !SAFE_ID.test(id) || typeof version !== "string" || !shownVersion || !name) return;
  const dist = record(item.distribution);
  // Only an exact x.y.z can be pinned; other versions still list the agent for manual setup.
  const pinnable = VERSION.test(version);
  return {
    id, name, version: shownVersion, description: label(item.description, 350),
    docs: docsUrl(item.website) ?? docsUrl(item.repository),
    distribution: pinnable
      ? parsePackage(dist?.npx, "npx", version) ?? parsePackage(dist?.uvx, "uvx", version) : undefined,
  };
}

export function parseAcpCatalog(value: unknown): CatalogAgent[] {
  const index = record(value);
  if (typeof index?.version !== "string" || !/^1\.\d+\.\d+$/.test(index.version) ||
      !Array.isArray(index.agents) || index.agents.length > MAX_AGENTS) {
    throw new Error("Invalid ACP Registry index");
  }
  const agents = new Map<string, CatalogAgent>();
  for (const item of index.agents) {
    const agent = parseAgent(item);
    if (agent && !agents.has(agent.id)) agents.set(agent.id, agent);
  }
  return [...agents.values()];
}

export function catalogLauncher(agent: CatalogAgent): AgentLauncher | undefined {
  const pkg = agent.distribution;
  if (!pkg) return;
  return {
    label: agent.name + " (ACP)",
    command: "",
    profileId: agent.id === "claude-acp" ? "claude-code" : agent.id === "codex-acp" ? "codex" : null,
    acp: {
      id: "registry." + agent.id,
      command: pkg.runtime,
      install: { docs: pkg.runtime === "npx" ? "https://nodejs.org/en/download" : "https://docs.astral.sh/uv/getting-started/installation/" },
      // npx documents `--` before the package; uvx takes the package as its command. Package names
      // never start with "-", so neither form can be read as an option.
      args: pkg.runtime === "npx" ? ["--yes", "--", pkg.package, ...pkg.args] : [pkg.package, ...pkg.args],
      ...(pkg.env && { env: { ...pkg.env } }),
    },
  };
}

/** Command preview shown before install, including the environment the launcher sets. */
export function catalogCommandPreview(launcher: AgentLauncher): string | undefined {
  const acp = launcher.acp;
  if (!acp) return;
  const env = Object.entries(acp.env ?? {}).map(([key, value]) => key + "=" + value);
  return [...env, acp.command, ...(acp.args ?? [])].join(" ");
}

export function savedCatalogAgents(): CatalogAgent[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === cachedStorage) return cachedAgents;
    const saved: unknown = JSON.parse(raw ?? "[]");
    cachedAgents = (Array.isArray(saved) ? saved.slice(0, MAX_SAVED) : []).flatMap((value) => {
      const item = record(value);
      const pkg = record(item?.distribution);
      if (!item || (pkg?.runtime !== "npx" && pkg?.runtime !== "uvx")) return [];
      const agent = parseAgent({
        ...item, website: item.docs, distribution: { [pkg.runtime]: pkg },
      });
      return agent?.distribution ? [agent] : [];
    });
    cachedStorage = raw;
    return cachedAgents;
  } catch {
    return [];
  }
}

export function saveCatalogAgent(agent: CatalogAgent): void {
  const next = savedCatalogAgents().filter(({ id }) => id !== agent.id);
  if (next.length >= MAX_SAVED) throw new Error("ACP Registry launcher limit reached");
  localStorage.setItem(STORAGE_KEY, JSON.stringify([...next, agent]));
}

export function removeCatalogAgent(id: string): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(savedCatalogAgents().filter((agent) => agent.id !== id)));
}
