#!/usr/bin/env node
// 建置 helm-ctl sidecar，並複製成 Tauri externalBin 要求的檔名：
//   src-tauri/binaries/helm-ctl-<target-triple>[.exe]
//
// tauri.conf.json 的 beforeDevCommand／beforeBuildCommand 會先跑這支，所以
// `npm run tauri dev`／`npm run tauri build` 不需要額外步驟。也可以手動執行：
//   node scripts/build-ctl.mjs [--release | --debug] [--target <triple>]
//
// 為什麼用 Node：專案本來就依賴 Node，三個平台都能跑，不必維護 .ps1 和 .sh 兩份。

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tauriDir = join(root, "src-tauri");
const binariesDir = join(tauriDir, "binaries");

function fail(message) {
  console.error(`[build-ctl] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { profile: undefined, target: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--release") opts.profile = "release";
    else if (arg === "--debug") opts.profile = "debug";
    else if (arg === "--target") opts.target = argv[++i] ?? fail("--target 需要一個值");
    else if (arg.startsWith("--target=")) opts.target = arg.slice("--target=".length);
    else fail(`不認得的參數：${arg}`);
  }
  return opts;
}

function hostTriple() {
  const res = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  if (res.error || res.status !== 0) fail("無法執行 rustc -vV，請確認已安裝 Rust 工具鏈");
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith("host:"));
  if (!line) fail("rustc -vV 的輸出沒有 host 欄位");
  return line.slice("host:".length).trim();
}

/**
 * 跑 cargo build 並從 JSON 訊息取出執行檔的實際路徑。
 * 不自己拼 target/<triple>/<profile>/：使用者可能用 CARGO_TARGET_DIR 或
 * src-tauri/.cargo/config.toml 改了 target 目錄（這個 repo 在 exFAT 上就會這樣做）。
 */
function cargoBuild(profile, target, host) {
  const args = [
    "build",
    "--package",
    "helm-ctl",
    "--bin",
    "helm-ctl",
    "--message-format=json-render-diagnostics",
  ];
  if (profile === "release") args.push("--release");
  // 只有跨平台建置才加 --target：加了之後輸出目錄會變成 target/<triple>/，
  // 和平常 cargo build 的快取分開，host 建置沒必要多編一份。
  if (target !== host) args.push("--target", target);

  console.error(`[build-ctl] cargo ${args.join(" ")}`);
  const res = spawnSync("cargo", args, {
    cwd: tauriDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) fail(`無法執行 cargo：${res.error.message}`);
  if (res.status !== 0) fail(`cargo build 失敗（exit ${res.status}）`);

  let executable;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.reason === "compiler-artifact" && msg.target?.name === "helm-ctl" && msg.executable) {
      executable = msg.executable;
    }
  }
  if (!executable) fail("cargo 沒有回報 helm-ctl 執行檔的路徑");
  return executable;
}

/** 內容相同就不複製：檔案 mtime 一變，tauri-build 就會重跑並讓主程式重新編譯。 */
function copyIfChanged(src, dest) {
  if (existsSync(dest)) {
    const a = readFileSync(src);
    const b = readFileSync(dest);
    if (a.equals(b)) {
      console.error(`[build-ctl] ${dest} 已是最新`);
      return;
    }
  }
  copyFileSync(src, dest);
  if (process.platform !== "win32") chmodSync(dest, 0o755);
  console.error(`[build-ctl] 已更新 ${dest}`);
}

const opts = parseArgs(process.argv.slice(2));

// tauri CLI 執行 before*Command 時一定會設定 TAURI_ENV_TARGET_TRIPLE（反映 --target），
// 但 TAURI_ENV_DEBUG 只有 `tauri build --debug`（和 dev）才會設成 "true"，一般的
// `tauri build` 完全不設定（tauri-cli 2.12 實測），不能拿「等於 "false"」判斷 release。
// 所以：有 TAURI_ENV_TARGET_TRIPLE 而沒有 TAURI_ENV_DEBUG=true → 正在打包 release。
// 手動執行且沒指定時預設 debug，建置較快。
const underTauri = process.env.TAURI_ENV_TARGET_TRIPLE !== undefined;
const profile =
  opts.profile ??
  (process.env.TAURI_ENV_DEBUG === "true" || !underTauri ? "debug" : "release");
const host = hostTriple();
const target = opts.target ?? process.env.TAURI_ENV_TARGET_TRIPLE ?? host;
console.error(`[build-ctl] profile=${profile} target=${target}`);

mkdirSync(binariesDir, { recursive: true });

if (target === "universal-apple-darwin") {
  // universal 建置時 bundler 找的是 helm-ctl-universal-apple-darwin，要把兩個架構各建一次
  // 再用 lipo 合併；tauri CLI 實際上是對兩個架構各跑一次 cargo build，那兩次的
  // tauri-build 找的是各自 triple 的檔名，所以單一架構的檔案也要一起放好。
  const arches = ["aarch64-apple-darwin", "x86_64-apple-darwin"];
  const parts = arches.map((t) => {
    const executable = cargoBuild(profile, t, host);
    copyIfChanged(executable, join(binariesDir, `helm-ctl-${t}`));
    return executable;
  });
  const dest = join(binariesDir, `helm-ctl-${target}`);
  const res = spawnSync("lipo", ["-create", "-output", dest, ...parts], { stdio: "inherit" });
  if (res.error || res.status !== 0) fail("lipo 合併 universal 執行檔失敗");
  console.error(`[build-ctl] 已更新 ${dest}`);
} else {
  const executable = cargoBuild(profile, target, host);
  const ext = target.includes("windows") ? ".exe" : "";
  copyIfChanged(executable, join(binariesDir, `helm-ctl-${target}${ext}`));
}
