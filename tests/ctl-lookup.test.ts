// helm-ctl --workspace / --launcher 查找的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-lookup.test.ts
import assert from "node:assert";
import { findLauncher, findWorkspace } from "../src/ctl/lookup.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const workspaces = [
  { id: "default", name: "Default" },
  { id: "w-api", name: "api" },
  { id: "w-dup1", name: "dup" },
  { id: "w-dup2", name: "dup" },
];

function ws(ref: string): string {
  const r = findWorkspace(workspaces, ref);
  return r.ok ? r.value.id : r.failure.code;
}

check("用 id 找", ws("w-api") === "w-api");
check("用完整名稱找", ws("api") === "w-api");
check("名稱區分大小寫", ws("API") === "not_found");
check("名稱重複 → ambiguous", ws("dup") === "ambiguous");
check("id 優先於名稱", findWorkspace([{ id: "x", name: "y" }, { id: "y", name: "z" }], "y").ok);
check("找不到 → not_found", ws("nope") === "not_found");

const launchers = [
  { label: "Shell", command: "", profileId: null },
  { label: "Claude Code", command: "claude", profileId: "claude-code" },
  { label: "Claude Code (resume)", command: "claude -c", profileId: "claude-code" },
  { label: "Codex", command: "codex", profileId: "codex" },
];

function ln(ref: string): string {
  const r = findLauncher(launchers, ref);
  return r.ok ? r.value.label : r.failure.code;
}

check("用 profile id 找", ln("codex") === "Codex");
check("同一個 profile 有多個 launcher → 取第一個", ln("claude-code") === "Claude Code");
check("用完整標籤找", ln("Claude Code (resume)") === "Claude Code (resume)");
check("純 shell 用標籤找", ln("Shell") === "Shell");
check("找不到 → not_found", ln("gemini") === "not_found");
const codexAcp = { label: "Codex (ACP)", profileId: "codex", acp: { command: "codex-acp" } };
const mixed = [codexAcp, ...launchers];
const legacy = findLauncher(mixed, "codex");
check("existing profile IDs still resolve to PTY if ACP precedes it", legacy.ok && legacy.value.label === "Codex");
const explicit = findLauncher(mixed, "Codex (ACP)");
check("the full ACP label selects the ACP launcher", explicit.ok && explicit.value === codexAcp);

console.log(`ctl-lookup: ${passed} checks passed`);
