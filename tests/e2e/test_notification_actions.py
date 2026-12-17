"""Replay a terminal menu and exercise the native notification selection callback."""

import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright


PTY = """
const outputs = new Map();
window.emitTerminal = (id, text) => outputs.get(id)(new TextEncoder().encode(text));
window.terminalWrites = [];
export async function ptySpawn(options, output) { outputs.set(options.id, output); }
export async function ptyResize() {}
export async function ptyWrite(id, data) { window.terminalWrites.push({ id, data }); }
export async function ptyKill(id) { outputs.delete(id); }
export async function onPtyExit() { return () => {}; }
window.hasPty = id => outputs.has(id);
"""

NOTIFY = """
window.toasts = [];
export function notify(id, title, body, buttons) {
  window.toasts.push({ id, title, body, buttons });
}
export async function listenNotificationSelection(callback) {
  window.chooseNotification = callback;
  return () => {};
}
export async function notificationStatus() { return null; }
export function openNotificationSettings() {}
"""

APPROVAL = (
    "Would you like to run the following command?\r\n"
    "  $ npm test\r\n"
    "› 1. Yes, proceed (y)\r\n"
    "  2. No, and tell Codex what to do differently (esc)\r\n"
    "Press enter to confirm or esc to cancel"
)


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser)
        def mock_ipc(module: str, source: str) -> None:
            page.route(
                f"**/src/ipc/{module}.ts*",
                lambda route: route.fulfill(
                    body=source, content_type="text/javascript",
                ),
            )

        mock_ipc("pty", PTY)
        mock_ipc("notify", NOTIFY)
        boot(page)
        page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          document.hasFocus = () => false;
          window.createCodex = () => useSessionStore.getState().createSession({
            profileId: 'codex', label: 'Codex', command: '',
          });
          window.activeSession = () => useSessionStore.getState().activeId;
          window.agentState = id => useSessionStore.getState().sessions.find(s => s.id === id).agentState;
        }""")

        def emit(id: str, text: str) -> None:
            page.evaluate("([id, text]) => window.emitTerminal(id, text)", [id, text])

        def ask_for_approval(title_first: bool = False) -> tuple[str, dict]:
            id = page.evaluate("window.createCodex()")
            page.wait_for_function("id => window.hasPty(id)", arg=id)
            if title_first:
                emit(id, "\x1b]0;[ ! ] Action Required\x07")
                page.wait_for_function("id => window.agentState(id) === 'waiting'", arg=id)
            emit(id, "\x1b]9;Approval requested: npm test\x07")
            emit(id, APPROVAL)
            page.wait_for_function(
                "id => window.toasts.some(n => n.id === id && n.buttons)", arg=id,
            )
            buttons = page.evaluate(
                "id => window.toasts.find(n => n.id === id && n.buttons).buttons", id,
            )
            return id, buttons

        def choose(session_id: str, buttons: dict, index: int) -> None:
            page.evaluate("selection => window.chooseNotification(selection)", {
                "sessionId": session_id, "promptId": buttons["promptId"], "index": index,
            })

        # The OSC alert precedes the menu. Its buttons are sent to the source
        # terminal even after another session becomes active.
        session_id, buttons = ask_for_approval(title_first=True)
        assert buttons["labels"] == ["Yes, proceed", "No, and tell Codex what to do differently"]
        page.evaluate("window.createCodex()")
        choose(session_id, buttons, 1)
        assert page.evaluate("window.terminalWrites") == [{"id": session_id, "data": "\x1b"}]
        assert page.evaluate("window.activeSession()") != session_id

        choose(session_id, buttons, 1)
        assert page.evaluate("window.activeSession()") == session_id
        assert page.evaluate("window.terminalWrites.length") == 1

        session_id, buttons = ask_for_approval()
        emit(session_id, "\x1b[2J\x1b[H" + APPROVAL.replace("npm test", "npm run build"))
        choose(session_id, buttons, 0)
        assert page.evaluate("window.terminalWrites.length") == 1
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
