import assert from "node:assert/strict";
import xterm from "@xterm/xterm";
import {
  captureScreen,
  paintScreen,
  parseTerminal,
  serializeTerminal,
  type SavedTerminal,
} from "../src/components/Terminal/screenSnapshot.ts";

function check(label: string, ok: boolean) {
  assert.ok(ok, label);
  console.log("  ok -", label);
}

const terminal = (cols = 40, rows = 6) =>
  new xterm.Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true });
const write = (term: xterm.Terminal, text: string) =>
  new Promise<void>((resolve) => term.write(text, resolve));
const paint = (term: xterm.Terminal, snapshot: SavedTerminal) =>
  new Promise<void>((resolve) => paintScreen(term, snapshot, resolve));
const roundTrip = (term: xterm.Terminal, lines: string[] = []) => {
  const text = serializeTerminal(captureScreen(term), lines, 1234);
  assert.ok(text);
  const snapshot = parseTerminal(text);
  assert.ok(snapshot?.screen);
  return snapshot;
};

{
  const source = terminal();
  const restored = terminal(80, 24);
  await write(source, "shell\x1b[?1049h\x1b[2J\x1b[?25l\x1b[2;4H" +
    "\x1b[1;4;38;2;12;34;56;48;5;98m中文e\u0301\x1b[0m Codex\x1b[4;7H");
  const snapshot = roundTrip(source);
  await paint(restored, snapshot);
  const buf = restored.buffer.active;
  const cell = buf.getLine(1)?.getCell(3);
  check("preserves the alternate screen even without normal history", buf.type === "alternate");
  check("uses saved dimensions", restored.cols === 40 && restored.rows === 6);
  check("preserves Unicode cell alignment", buf.getLine(1)?.translateToString(true) === "   中文e\u0301 Codex");
  check("preserves RGB foreground and indexed background", cell?.getFgColor() === 0x0c2238 && cell.getBgColor() === 98);
  check("preserves text styles", !!cell?.isBold() && !!cell?.isUnderline());
  check("preserves cursor position and visibility", buf.cursorX === 6 && buf.cursorY === 3 && captureScreen(restored).cursorHidden);
  source.dispose();
  restored.dispose();
}

{
  const source = terminal(20, 4);
  await write(source, Array.from({ length: 1200 }, (_, i) => `line ${i}`).join("\r\n"));
  for (const top of [1150, 5]) {
    // xterm's public scrollToLine requires an opened DOM viewport. Inject
    // the offset here. Playwright covers real scrolling and positioning.
    source._core.buffer.ydisp = top;
    const restored = terminal();
    const snapshot = roundTrip(source);
    await paint(restored, snapshot);
    const buf = restored.buffer.active;
    check(`retains scrolled viewport at ${top} even past the history cap`,
      buf.getLine(snapshot.screen!.viewportY)?.translateToString(true) === `line ${top}`);
    check("bounds physical scrollback", buf.baseY <= 1000);
    restored.dispose();
  }
  const oversized = serializeTerminal(captureScreen(source), Array(1000).fill("漢".repeat(200)), 123);
  assert.ok(oversized);
  check("caps serialized UTF-8 bytes", Buffer.byteLength(oversized) <= 512 * 1024);
  const restored = terminal();
  await paint(restored, parseTerminal(oversized)!);
  check("keeps viewport when shortening history", restored.buffer.active.getLine(0)?.translateToString(true) === "line 5");
  restored.dispose();
  source.dispose();
}

{
  const target = terminal();
  const snapshot = roundTrip(target);
  const screen = snapshot.screen!;
  const malicious = "\x1b]52;c;eA==\x07\u009d9;notice\u009c\x1b]2;title\x07\x1b[6n";
  screen.grid[0] = [["", malicious]];
  snapshot.lines = [malicious];
  const sanitized = parseTerminal(JSON.stringify(snapshot))!;
  let effects = 0;
  target.onData(() => { effects++; });
  target.onTitleChange(() => { effects++; });
  for (const code of [52, 9]) target.parser.registerOscHandler(code, () => { effects++; return true; });
  await paint(target, sanitized);
  check("never replays OSC, device queries or C1 controls", effects === 0);
  check("sanitizes the separate live history", !sanitized.lines.join("").includes("\x1b"));
  screen.grid[0] = [[malicious, "abc"]];
  check("rejects control sequences inside style parameters", parseTerminal(JSON.stringify(snapshot)) === null);
  screen.grid[0] = [];
  screen.cols = 10_000_000;
  check("rejects invalid grid dimensions", parseTerminal(JSON.stringify(snapshot)) === null);
  check("rejects truncated JSON", parseTerminal("{") === null);
  const old = parseTerminal("helm-scrollback 1 123\nold text\n");
  assert.ok(old);
  const legacyTerm = terminal();
  await paint(legacyTerm, old);
  check("v1 shows plain history without a banner or shell", legacyTerm.buffer.active.getLine(0)?.translateToString(true) === "old text");
  target.dispose();
  legacyTerm.dispose();
}
