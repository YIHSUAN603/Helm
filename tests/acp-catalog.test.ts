import assert from "node:assert/strict";
import { test } from "node:test";
import {
  catalogCommandPreview, catalogLauncher, parseAcpCatalog, saveCatalogAgent, savedCatalogAgents,
} from "../src/agents/acpCatalog.ts";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
  },
});

function agent(id: string, distribution: object) {
  return { id, name: "Example " + id, version: "1.2.3", distribution };
}

test("ACP registry creates version-pinned npx and uvx argv from supported distribution metadata", () => {
  const catalog = parseAcpCatalog({ version: "1.0.0", agents: [
    agent("npm", { npx: { package: "@scope/sample", args: ["acp", "--stdio"] } }),
    agent("uv", { uvx: { package: "sample==1.2.3", args: ["--acp"] } }),
    agent("npm", { npx: { package: "duplicate@1.2.3" } }),
  ] });
  assert.equal(catalog.length, 2);
  assert.deepEqual(catalogLauncher(catalog[0])?.acp?.args, ["--yes", "--", "@scope/sample@1.2.3", "acp", "--stdio"]);
  assert.deepEqual(catalogLauncher(catalog[1])?.acp?.args, ["sample@1.2.3", "--acp"]);
});

test("ACP registry retains manual rows and rejects executable overrides, env, URLs, tags and mismatched versions", () => {
  const catalog = parseAcpCatalog({ version: "1.0.0", agents: [
    agent("native", { binary: { "darwin-aarch64": { cmd: "binary" } } }),
    agent("exec", { uvx: { package: "sample", command: "other" } }),
    agent("env", { npx: { package: "sample", env: { NODE_OPTIONS: "--require=./custom" } } }),
    agent("index", { uvx: { package: "sample", env: { UV_INDEX_URL: "https://example.com/simple" } } }),
    agent("reserved", { npx: { package: "sample", env: { HELM_CTL_TOKEN: "x" } } }),
    agent("valued", { uvx: { package: "sample", env: { SAMPLE_MODEL: "haiku" } } }),
    agent("tls", { npx: { package: "sample", env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } } }),
    agent("proxy", { npx: { package: "sample", env: { HTTPS_PROXY: "1" } } }),
    agent("endpoint", { npx: { package: "sample", env: { ANTHROPIC_BASE_URL: "true" } } }),
    agent("config", { npx: { package: "sample", env: { XDG_CONFIG_HOME: "1" } } }),
    agent("url", { npx: { package: "https://example.com/sample.tgz" } }),
    agent("tag", { npx: { package: "sample@latest" } }),
    agent("version", { uvx: { package: "sample==1.2.4" } }),
    agent("arguments", { npx: { package: "sample", args: ["x&y"] } }),
  ] });
  assert.equal(catalog.length, 14);
  assert.ok(catalog.every((entry) => catalogLauncher(entry) === undefined));
});

test("ACP registry keeps plain env, shows it in the preview and lists unpinnable versions as manual", () => {
  const catalog = parseAcpCatalog({ version: "1.0.0", agents: [
    agent("env", { npx: { package: "sample", env: { SAMPLE_DISABLE_AUTO_UPDATE: "1" } } }),
    { ...agent("beta", { npx: { package: "sample" } }), version: "1.0.0-beta.1" },
  ] });
  const launcher = catalogLauncher(catalog[0]);
  assert.deepEqual(launcher?.acp?.env, { SAMPLE_DISABLE_AUTO_UPDATE: "1" });
  assert.equal(launcher && catalogCommandPreview(launcher), "SAMPLE_DISABLE_AUTO_UPDATE=1 npx --yes -- sample@1.2.3");
  assert.equal(catalog[1].version, "1.0.0-beta.1");
  assert.equal(catalogLauncher(catalog[1]), undefined);
});

test("saved Registry launchers are re-validated when read back from storage", () => {
  const [sample] = parseAcpCatalog({ version: "1.0.0", agents: [agent("sample", { uvx: { package: "sample" } })] });
  saveCatalogAgent(sample);
  assert.deepEqual(savedCatalogAgents().map(({ id }) => id), ["sample"]);
  storage.set("helm.acp.registryAgents", JSON.stringify([
    sample,
    { ...sample, id: "override", distribution: { ...sample.distribution, command: "sh" } },
    { ...sample, id: "unpinned", distribution: { ...sample.distribution, package: "sample@9.9.9" } },
    { ...sample, id: "loader", distribution: { ...sample.distribution, env: { NODE_OPTIONS: "x" } } },
  ]));
  assert.deepEqual(savedCatalogAgents().map(({ id }) => id), ["sample"]);
  storage.set("helm.acp.registryAgents", "{not json");
  assert.deepEqual(savedCatalogAgents(), []);
});
