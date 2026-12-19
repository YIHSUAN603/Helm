// tests/e2e 的跨平台啟動器。
//
//   node scripts/e2e.mjs           執行 tests/e2e/run_all.py
//   node scripts/e2e.mjs --setup   建立 .venv、安裝固定版本的 Playwright 與 Chromium
//
// 為什麼不直接寫 `python tests/e2e/run_all.py`：macOS 只有 python3、Windows 常只有
// python / py，寫死任何一個名字都會在另一個平台找不到。Homebrew 的 Python 又
// 受 PEP 668 保護，不能直接 pip install，所以本機一律裝進專案根目錄的 .venv。
// CI（setup-python）沒有 .venv，會落到 PATH 上的 python，行為不變。
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
const venvDir = join(root, ".venv");
const venvPython = isWindows
  ? join(venvDir, "Scripts", "python.exe")
  : join(venvDir, "bin", "python");

/** 依序找第一個能執行的 Python；`py -3` 是 Windows 的 launcher。 */
function findSystemPython() {
  const candidates = [["python3"], ["python"], ...(isWindows ? [["py", "-3"]] : [])];
  for (const [cmd, ...args] of candidates) {
    const probe = spawnSync(cmd, [...args, "--version"], { stdio: "ignore" });
    if (probe.status === 0) return [cmd, ...args];
  }
  return null;
}

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    console.error(`Failed to run ${cmd}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.argv.includes("--setup")) {
  if (!existsSync(venvPython)) {
    const python = findSystemPython();
    if (!python) {
      console.error("Python 3 not found. Install Python 3.10+ and retry.");
      process.exit(1);
    }
    const [cmd, ...args] = python;
    run(cmd, [...args, "-m", "venv", venvDir]);
  }
  run(venvPython, ["-m", "pip", "install", "-q", "-r", "tests/e2e/requirements.txt"]);
  run(venvPython, ["-m", "playwright", "install", "chromium"]);
  console.log("e2e environment ready: npm run test:e2e");
} else {
  const python = existsSync(venvPython) ? [venvPython] : findSystemPython();
  if (!python) {
    console.error("Python 3 not found. Run `npm run test:e2e:setup` first.");
    process.exit(1);
  }
  const [cmd, ...args] = python;
  run(cmd, [...args, "tests/e2e/run_all.py", ...process.argv.slice(2)]);
}
