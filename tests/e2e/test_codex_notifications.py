"""Replay Codex notifications through xterm and the native hook listener."""

import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright


PTY = """
const outputs = new Map();
window.emitTerminal = (id, text) => outputs.get(id)(new TextEncoder().encode(text));
export async function ptySpawn(options, output) { outputs.set(options.id, output); }
export async function ptyResize() {}
export async function ptyWrite() {}
export async function ptyKill(id) { outputs.delete(id); }
export async function onPtyExit() { return () => {}; }
window.hasPty = id => outputs.has(id);
"""


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser)

        def mock_ipc(module: str, source: str) -> None:
            page.route(f"**/src/ipc/{module}.ts*", lambda route: route.fulfill(
                body=source,
                content_type="text/javascript",
            ))

        mock_ipc("pty", PTY)
        mock_ipc("hooks", """export async function listenAgentHook(callback) {
          window.emitAgentHook = callback;
          return () => {};
        }""")
        mock_ipc("notify", """
          window.toasts = [];
          export function notify(id, title, body) { window.toasts.push({ id, title, body }); }
          export async function listenNotificationSelection() { return () => {}; }
          export async function notificationStatus() { return null; }
          export function openNotificationSettings() {}
        """)
        boot(page)
        page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const { useNotificationsStore } = await import('/src/store/notifications.ts');
          document.hasFocus = () => false;
          window.createCodex = () => useSessionStore.getState().createSession({
            profileId: 'codex', label: 'Codex', command: '',
          });
          window.stateOf = id => useSessionStore.getState().sessions.find(s => s.id === id).agentState;
          window.alertsOf = id => useNotificationsStore.getState().items.filter(n => n.sessionId === id);
        }""")

        def emit_osc(id: str, number: int, message: str) -> None:
            page.evaluate("([id, text]) => window.emitTerminal(id, text)",
                          [id, f"\x1b]{number};{message}\x07"])

        def stop_hook(id: str) -> None:
            page.evaluate("""id => window.emitAgentHook({
              sessionId: id, source: 'codex', payload: { hook_event_name: 'Stop' },
            })""", id)

        def wait_for_alert(id: str, kind: str) -> None:
            page.wait_for_function(
                "([id, kind]) => window.alertsOf(id).some(n => n.kind === kind)",
                arg=[id, kind],
            )

        codex = page.evaluate("window.createCodex()")
        page.wait_for_function("id => window.hasPty(id)", arg=codex)
        emit_osc(codex, 9, "9;C:/project")
        emit_osc(codex, 9, "Agent turn complete")
        wait_for_alert(codex, "done")
        stop_hook(codex)
        assert page.evaluate("id => window.alertsOf(id).length", codex) == 1
        assert page.evaluate("id => window.toasts.filter(n => n.id === id).length", codex) == 1

        hooked = page.evaluate("window.createCodex()")
        stop_hook(hooked)
        wait_for_alert(hooked, "done")

        emit_osc(codex, 0, "[ ! ] Action Required")
        wait_for_alert(codex, "question")
        emit_osc(codex, 9, "Approval requested: run the check")
        wait_for_alert(codex, "approval")
        page.wait_for_function("id => window.toasts.some(n => n.id === id && n.body.startsWith('Approval requested'))", arg=codex)
        assert page.evaluate("""id => {
          const items = window.alertsOf(id);
          return items.find(n => n.kind === 'question').resolved &&
            items.find(n => n.kind === 'approval').text === 'Approval requested: run the check' &&
            window.toasts.some(n => n.id === id && n.body === 'Approval requested: run the check');
        }""", codex)

        emit_osc(codex, 9, "Question: Which report?")
        page.wait_for_function(
            "id => window.alertsOf(id).some(n => n.text === 'Question: Which report?')",
            arg=codex,
        )
        assert page.evaluate("id => window.stateOf(id)", codex) == "waiting"
        stop_hook(codex)
        assert page.evaluate("""id => {
          const note = window.alertsOf(id).find(n => n.text === 'Question: Which report?');
          return note.resolved && !note.read;
        }""", codex)

        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
