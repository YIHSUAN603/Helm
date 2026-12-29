"""OSC 7501 (Program Status Protocol) wired through the real Terminal and App.

The node tests cover the decoder and the mapping rules, but not the wiring:
xterm's OSC handler -> probe reply written back to the PTY -> App's
handleProgramStatus -> session store -> ApprovalPanel. A PTY double replays the
exact sequences Claude Code 2.1.351 emitted in a ConPTY capture, so a missed
probe reply (Claude Code then sends nothing at all) or a mis-wired callback
shows up here.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright

PTY = """
const outputs = new Map();
window.__ptyWrites = [];
window.__ptySpawned = [];
window.__ptyEmit = (id, text) => outputs.get(id)?.(new TextEncoder().encode(text));
export async function ptySpawn(options, output) {
  outputs.set(options.id, output);
  window.__ptySpawned.push(options.id);
}
export async function ptyResize() {}
export async function ptyWrite(id, data) { window.__ptyWrites.push({ id, data }); }
export async function ptyKill(id) { outputs.delete(id); }
export async function onPtyExit() { return () => {}; }
"""

ESC = "\\x1b"
ST = ESC + "\\\\"

# Payloads captured verbatim from Claude Code 2.1.351.
APPROVE_BASH = "YXBwcm92ZSBCYXNoOiBlY2hvIGhpID4gcHJvYmUudHh0"  # approve Bash: echo hi > probe.txt
TRUST_FOLDER = "dHJ1c3QgdGhpcyBmb2xkZXI="  # trust this folder


def osc(body: str) -> str:
    return f"{ESC}]{body}{ST}"


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.route(
            "**/src/ipc/pty.ts",
            lambda route: route.fulfill(body=PTY, content_type="text/javascript"),
        )
        boot(page)
        page.wait_for_function("window.__ptySpawned?.length >= 1")
        sid = page.evaluate("window.__ptySpawned[0]")

        def emit(body: str, wait: int = 400) -> None:
            page.evaluate(f"window.__ptyEmit({sid!r}, '{osc(body)}')")
            page.wait_for_timeout(wait)

        def session() -> dict:
            return page.evaluate(
                """async (id) => {
                  const m = await import('/src/store/sessions.ts');
                  const s = m.useSessionStore.getState().sessions.find(x => x.id === id);
                  return { agentId: s.agentId, agentState: s.agentState ?? null,
                           pendingApproval: s.pendingApproval ?? null,
                           pendingPrompt: s.pendingPrompt ?? null };
                }""",
                sid,
            )

        def program_status():
            return page.evaluate(
                """async (id) => (await import('/src/store/scanState.ts')).getProgramStatus(id) ?? null""",
                sid,
            )

        # 1. The probe gets the exact reply, and only that one.
        emit("7501;?")
        writes = page.evaluate("window.__ptyWrites")
        r.eq("probe is answered with ESC ] 7501 ; ? ST", writes, [{"id": sid, "data": "\x1b]7501;?\x1b\\"}])

        # 2. An app=claude-code report identifies an undetected session.
        emit("7501;state=idle:app=claude-code")
        r.eq("report detects the claude-code agent", session()["agentId"], "claude-code")
        r.eq("idle is recorded", program_status(), {"state": "idle", "startup": True})

        # An empty composer right after launch is not a finished turn.
        page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}[2J{ESC}[H? for shortcuts\\r\\n')")
        page.wait_for_timeout(1300)
        r.eq("composer at startup is not done", session()["agentState"], None)

        # 3. working -> thinking.
        emit("7501;state=working:app=claude-code")
        r.eq("working -> thinking", session()["agentState"], "thinking")

        # 4. A tool approval becomes a pending approval with the message as prompt.
        emit(f"7501;state=blocked:app=claude-code:kind=permission:msg={APPROVE_BASH}")
        s = session()
        r.eq("permission block -> waiting", s["agentState"], "waiting")
        r.eq("prompt is the decoded message", s["pendingApproval"], "approve Bash: echo hi > probe.txt")
        r.check(
            "ApprovalPanel shows the prompt",
            "approve Bash: echo hi > probe.txt" in (page.text_content(".approval-panel") or ""),
        )
        # Scans keep running on an empty viewport; they must not clear the prompt.
        page.wait_for_timeout(1200)
        r.eq("scans do not clear a reported block", session()["agentState"], "waiting")

        # 5. Answered in the TUI -> working clears the approval at once.
        emit("7501;state=working:app=claude-code")
        s = session()
        r.eq("working after block -> thinking", s["agentState"], "thinking")
        r.eq("approval cleared", s["pendingApproval"], None)

        # 6. done sticks even though the empty viewport derives nothing.
        emit("7501;state=done:app=claude-code", wait=1200)
        r.eq("done -> done (and survives scans)", session()["agentState"], "done")

        # 7. The trust-folder dialog is never surfaced (its default is "No, exit").
        emit(f"7501;state=blocked:app=claude-code:kind=permission:msg={TRUST_FOLDER}")
        r.eq("trust-folder block is ignored", session()["agentState"], "done")

        # 8. Reports from another program are ignored.
        emit("7501;state=working:app=some-build-tool")
        r.eq("foreign app report is ignored", session()["agentState"], "done")

        # 9. A blinking tool bullet must not flip the light between tool and
        # thinking. Claude Code 2.1.351 redraws the bullet cell as "●" / " "
        # about every 0.5s while a tool runs; the blank frame alone matches no
        # tool pattern, so only the hold (TOOL_HOLD_MS) keeps the light steady.
        emit("7501;state=working:app=claude-code")
        page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}[2J{ESC}[H● Bash(echo hi)\\r\\n')")
        page.wait_for_timeout(500)
        r.eq("tool line -> tool", session()["agentState"], "tool")
        blink_states = []
        for _ in range(4):
            page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}[1;1H ')")
            page.wait_for_timeout(250)
            blink_states.append(session()["agentState"])
            page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}[1;1H●')")
            page.wait_for_timeout(250)
            blink_states.append(session()["agentState"])
        r.eq("blinking bullet keeps the light on tool", set(blink_states), {"tool"})
        page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}[1;1H ')")
        page.wait_for_timeout(2000)
        r.eq("bullet gone past the hold -> thinking", session()["agentState"], "thinking")

        # The same composer after real work is a finished turn.
        emit("7501;state=idle:app=claude-code")
        page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}[2J{ESC}[H? for shortcuts\\r\\n')")
        page.wait_for_timeout(1300)
        r.eq("composer after work -> done", session()["agentState"], "done")

        # 10. clear hands control back to scanning.
        emit("7501;state=clear")
        r.eq("clear forgets the program status", program_status(), None)

        # 11. Title spinner fallback (no probe reply in older versions).
        page.evaluate(f"window.__ptyEmit({sid!r}, '{ESC}]0;\u25d0 Claude Code\\x07')")
        page.wait_for_timeout(200)
        sig = page.evaluate(
            """async (id) => (await import('/src/store/scanState.ts')).getTitleSignal(id, Date.now()) ?? null""",
            sid,
        )
        r.eq("◐ title spinner -> busy", sig, "busy")

        browser.close()
    return r.report("program status (OSC 7501)")


if __name__ == "__main__":
    sys.exit(main())
