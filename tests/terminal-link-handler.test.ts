// OSC 8 超連結開啟方式的純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/terminal-link-handler.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { createLinkHandler } from "../src/components/Terminal/linkHandler.ts";

test("activating an OSC 8 link hands the uri to the given opener", () => {
  const opened: string[] = [];
  const handler = createLinkHandler((uri) => opened.push(uri));
  handler.activate({} as MouseEvent, "https://example.com/a?b=1", {
    start: { x: 1, y: 1 },
    end: { x: 5, y: 1 },
  });
  assert.deepStrictEqual(opened, ["https://example.com/a?b=1"]);
});

test("non-http(s) OSC 8 links are not made clickable", () => {
  const handler = createLinkHandler(() => {});
  assert.strictEqual(handler.allowNonHttpProtocols, false);
});
