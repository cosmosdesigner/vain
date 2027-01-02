"""Use the production UI and transport with a local, deterministic pipe fixture."""

import asyncio
import json
import sys
import unittest
from pathlib import Path

UI = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(UI))
MODEL = "Auto · provider/long-desktop-model-instruct"


def fixture(workspace):
    session_id = "stable-bridge-id"
    state = {
        "workspace": workspace, "session": "visible-saved-session", "profile": "local",
        "agent": "Vain", "mode": "ask", "model": MODEL, "permissions": 2,
        "state": "idle", "feedback": "", "actions": ["/actions"],
        "rows": [
            {"id": "tool", "kind": "tool", "text": "completed", "detail": "[bold] read", "status": "completed"},
            {"id": "question", "kind": "user", "text": "Pergunta anterior"},
        ]
        + [{"id": str(i), "kind": "system", "text": "x" * 4000} for i in range(18)],
    }

    def send(**message):
        print(json.dumps({"jsonrpc": "2.0", **message}), flush=True)

    def publish():
        send(method="_vain/state", params=state)

    for raw in sys.stdin:
        message = json.loads(raw)
        method, request_id = message.get("method"), message.get("id")
        params = message.get("params", {})
        if method == "initialize":
            send(id=request_id, result={"protocolVersion": 1})
        elif method == "session/new":
            assert params["cwd"] == workspace
            send(id=request_id, result={"sessionId": session_id})
            publish()
        elif method == "_vain/action":
            assert params["sessionId"] == session_id
            if params.get("command") == "/actions":
                state["sheet"] = {"id": "actions-sheet", "title": "Actions", "choices": ["/help", "/status"]}
            else:
                assert params["sheetId"] == "actions-sheet"
                state.pop("sheet")
                state["feedback"] = "dismissed" if params.get("dismiss") else f"selected {params['index']}"
            publish()
            send(id=request_id, result={})
        elif method == "session/prompt":
            assert params["sessionId"] == session_id
            assert params["prompt"] == [{"type": "text", "text": "pedido"}]
            prompt_id = request_id
            state["state"] = "approval"
            publish()
            send(id="permission", method="session/request_permission", params={
                "sessionId": session_id,
                "toolCall": {"toolCallId": "fixture-call", "title": "Review route", "content": [
                    {"type": "content", "content": {"type": "text", "text": "[bold] exact scope"}},
                ]},
                "options": [
                    {"optionId": "deny", "kind": "reject_once", "name": "Deny"},
                    {"optionId": "allow", "kind": "allow_always", "name": "Trust this route"},
                ],
            })
        elif request_id == "permission":
            state["state"] = "idle"
            state["feedback"] = message["result"]["outcome"]["optionId"]
            state["rows"].append({"id": f"answer-{prompt_id}", "kind": "assistant", "text": "**Resposta**"})
            publish()
            send(id=prompt_id, result={"stopReason": "end_turn"})


if __name__ == "__main__" and len(sys.argv) == 5:
    fixture(sys.argv[1])
    raise SystemExit(0)


from bridge import permission_options
from main import Answer, Button, Decision, Prompt, TranscriptRow, Vain, group_tools, plain


async def until(check):
    async with asyncio.timeout(10):
        while not check():
            await asyncio.sleep(0.01)


def tool_row(id, detail, status="", text="completed", tool=""):
    row = {"id": id, "kind": "tool", "text": text, "detail": detail}
    if status:
        row["status"] = status
    if tool:
        row["tool"] = tool
    return row


class GroupToolsTest(unittest.TestCase):
    def test_collapses_run_of_same_tool(self):
        rows = [
            tool_row("t1", "read · a.py\nLines 1–2 of 3", "ok"),
            tool_row("t2", "read · b.py\nLines 1–4 of 9", "ok"),
            tool_row("t3", "read · c.py\nLines 1–1 of 2", "failed"),
        ]
        grouped = group_tools(rows)
        self.assertEqual(len(grouped), 1)
        merged = grouped[0]
        self.assertEqual(merged["id"], "t1")
        self.assertEqual(merged["kind"], "tool")
        self.assertEqual(merged["tool"], "read")
        self.assertEqual(merged["count"], 3)
        self.assertEqual(merged["text"], "completed")
        self.assertEqual(merged["status"], "failed")
        self.assertEqual(merged["detail"],
                         "read · a.py\nLines 1–2 of 3\n\nread · b.py\nLines 1–4 of 9\n\nread · c.py\nLines 1–1 of 2")

    def test_user_row_splits_runs_and_non_tool_rows_pass_through(self):
        rows = [
            {"id": "u0", "kind": "user", "text": "Primeiro pedido"},
            tool_row("t1", "read · a.py", "ok"),
            tool_row("t2", "read · b.py", "ok"),
            {"id": "u1", "kind": "user", "text": "Pergunta"},
            tool_row("t3", "read · c.py", "ok"),
            tool_row("t4", "read · d.py", "ok"),
            {"id": "a1", "kind": "assistant", "text": "Resposta"},
            {"id": "s1", "kind": "system", "text": "estado"},
        ]
        grouped = group_tools(rows)
        self.assertEqual([row["id"] for row in grouped], ["u0", "t1", "u1", "t3", "a1", "s1"])
        self.assertEqual(grouped[0], rows[0])
        self.assertEqual(grouped[1]["id"], "t1")
        self.assertEqual(grouped[1]["count"], 2)
        self.assertEqual(grouped[1]["detail"], "read · a.py\n\nread · b.py")
        self.assertEqual(grouped[3]["id"], "t3")
        self.assertEqual(grouped[3]["count"], 2)
        self.assertEqual(grouped[2], rows[3])
        self.assertEqual(grouped[4], rows[6])
        self.assertEqual(grouped[5], rows[7])

    def test_single_tool_row_and_unnamed_rows_pass_through(self):
        single = [tool_row("t1", "read · a.py", "ok")]
        self.assertEqual(group_tools(single), single)
        unnamed = [{"id": "t1", "kind": "tool", "text": "pending"}]
        self.assertEqual(group_tools(unnamed), unnamed)

    def test_adjacent_different_tools_and_field_preference(self):
        rows = [
            tool_row("t1", "run · ls", "ok", tool="run"),
            tool_row("t2", "write · c.py", "ok"),
            # Explicit field wins over an unresolvable detail title.
            tool_row("t3", "outcome unknown", "ok", tool="read"),
            tool_row("t4", "read · b.py", "ok"),
        ]
        grouped = group_tools(rows)
        self.assertEqual([row["id"] for row in grouped], ["t1", "t2", "t3"])
        self.assertNotIn("count", grouped[0])
        self.assertNotIn("count", grouped[1])
        self.assertEqual(grouped[2]["count"], 2)
        self.assertEqual(grouped[2]["tool"], "read")
        self.assertEqual(grouped[2]["detail"], "outcome unknown\n\nread · b.py")

    def test_joined_detail_is_capped(self):
        rows = [tool_row(f"t{i}", f"read · f{i}.py\n" + "x" * 4000, "ok") for i in range(3)]
        self.assertEqual(len(group_tools(rows)[0]["detail"]), 8000)


class UITest(unittest.IsolatedAsyncioTestCase):
    async def test_real_widgets_over_pipes(self):
        # Keep the child isolated and don't create any real Vain state.
        app = Vain([sys.executable, str(Path(__file__).resolve()), str(UI), str(UI), "", ""])
        async with app.run_test(size=(110, 30)) as pilot:
            await until(lambda: app.ready and len(app.rows) == 20)
            await pilot.pause()
            self.assertEqual(app.bridge.session_id, "stable-bridge-id")
            self.assertEqual(app.state["session"], "visible-saved-session")
            model = app.query_one("#control-models")
            self.assertEqual(model.label.plain, MODEL)
            self.assertGreaterEqual(model.region.width, len(MODEL) + 2)
            self.assertEqual(app.query_one("#control-permissions").label.plain, "P2")
            user_row = app.query_one(".transcript-row.user")
            user_card = user_row.query_one(".row-card")
            self.assertLessEqual(user_card.virtual_region.x, user_row.virtual_region.x + 1)
            await pilot.resize_terminal(42, 24)
            self.assertFalse(app.screen.has_class("wide-mark"))
            tool = app.query(TranscriptRow).first()
            self.assertFalse(tool.query_one(".tool-detail").display)
            toggle = tool.query_one(".tool-toggle")
            toggle.focus()
            await until(lambda: app.screen.focused is toggle)
            await pilot.press("enter")
            await until(lambda: tool.query_one(".tool-detail").display)
            editor = app.query_one(Prompt)
            editor.load_text("rascunho\nmultilinha")
            editor.focus()
            editor.cursor_location = (0, 0)
            await until(lambda: app.screen.focused is editor)
            await pilot.press("down")
            self.assertEqual(editor.cursor_location[0], 1)
            self.assertIs(app.screen.focused, editor)
            await pilot.press("down")
            self.assertEqual(app.screen.focused.id, "menu")
            await pilot.press("right", "right")
            self.assertEqual(app.screen.focused.id, "control-models")
            await pilot.press("up")
            self.assertIs(app.screen.focused, editor)
            await pilot.press("down", "enter")
            await until(lambda: getattr(app.screen.focused, "id", None) == "choices" and not app.pending_action)
            await pilot.press("down", "enter")
            await until(lambda: app.decision is None and app.state.get("feedback") == "selected 1")
            await until(lambda: app.screen.focused is editor)
            self.assertEqual(editor.text, "rascunho\nmultilinha")
            self.assertFalse(app.query_one("#feedback").has_class("warning"))
            await pilot.press("x")
            self.assertEqual(editor.text.count("x"), 1)
            await pilot.press("down", "enter")
            await until(lambda: getattr(app.screen.focused, "id", None) == "choices" and not app.pending_action)
            await pilot.press("down", "down")
            self.assertEqual(app.screen.focused.id, "dismiss")
            await pilot.press("up")
            self.assertEqual(app.screen.focused.id, "choices")
            await pilot.press("down", "enter")
            await until(lambda: app.decision is None and app.state.get("feedback") == "dismissed")
            await until(lambda: app.screen.focused is editor)
            editor.load_text("pedido")
            await pilot.press("enter")
            await until(lambda: bool(app.query("#deny")))
            await until(lambda: app.screen.focused is app.query_one("#deny"))
            self.assertEqual(app.screen.focused.id, "deny")
            self.assertIn("durante a conversa", app.query_one(Decision).spec["scope"])
            editor.load_text("guardar este texto")
            await pilot.press("down", "enter", "enter")
            await until(lambda: app.decision is None and app.state.get("feedback") == "deny")
            self.assertEqual(editor.text, "guardar este texto")
            self.assertTrue(app.query(Answer))
            await until(lambda: not app.turn)
            await until(lambda: app.screen.focused is app.query_one("#approval-return"))
            await pilot.press("enter")
            self.assertEqual(editor.text, "guardar este texto")
            await pilot.press("up")
            self.assertIs(app.screen.focused, editor)
            editor.load_text("pedido")
            await pilot.press("enter")
            await until(lambda: bool(app.query("#deny")) and app.screen.focused is app.query_one("#deny"))
            await pilot.press("down", "enter")
            await until(lambda: not app.query_one("#allow").disabled)
            await pilot.click("#allow")
            await until(lambda: app.decision is None and app.state.get("feedback") == "allow")
            await pilot.press("ctrl+q")
            await until(lambda: app.closing)
        self.assertIsNotNone(app.bridge.process.returncode)

    async def test_busy_send_button_renders_single_cell_label(self):
        # Regression: Textual's default Button line-pad (1) plus our width-4
        # buttons left 0 content cells for the busy "×" label, crashing rich
        # (chop_cells with a zero step) in the wrap path. vain.tcss now keeps
        # #menu/#send on the nowrap path, so rendering the busy state is safe.
        app = Vain([sys.executable, str(Path(__file__).resolve()), str(UI), str(UI), "", ""])
        async with app.run_test(size=(110, 30)) as pilot:
            await until(lambda: app.ready and app.query_one("#send", Button).label.plain == "↑")
            app.turn = True  # busy is a computed property, not a reactive
            app.sync_status()
            await pilot.pause()  # full render; crashed here before the CSS fix
            self.assertEqual(app.query_one("#send", Button).label.plain, "×")
            self.assertIsNone(app._exception)

    def test_untrusted_option_vocabulary_and_plain_text(self):
        self.assertIsNone(permission_options({"options": [
            {"optionId": "deny", "kind": "reject_once", "name": "Deny"},
            {"optionId": "allow", "kind": "unknown", "name": "Allow"},
        ]}))
        self.assertEqual(plain("a\r\n\x1b\x07\u202eb"), "a\nb")


if __name__ == "__main__":
    unittest.main()
