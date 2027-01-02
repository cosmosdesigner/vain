"""Experimental Textual desktop interface for the Vain ACP bridge."""

import asyncio
import re
import sys
from pathlib import Path

# The launcher uses -I; only add the directory of this trusted entry point.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from markdown_it import MarkdownIt
from textual import events, on
from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.containers import Container, Horizontal, VerticalGroup, VerticalScroll
from textual.content import Content
from textual.message import Message
from textual.theme import Theme
from textual.widgets import Button, Input, OptionList, Static, TextArea
from toad.widgets.agent_response import AgentResponse
from toad.widgets.highlighted_textarea import HighlightedTextArea

from bridge import Bridge, BridgeError, permission_options


ACID, GHOST, STEEL = "#C6FF00", "#F4F4F5", "#71717A"
THEME = Theme(
    name="vain", primary=ACID, accent=ACID, success=ACID, foreground=GHOST,
    warning="#D7A63C", error="#CE5C5C", background="#09090B", surface="#18181B",
    panel="#18181B", variables={"text-muted": STEEL, "block-cursor-background": ACID,
                               "block-cursor-foreground": "#09090B"},
)
MARK = (
    ("██", "        ██ "), ("██", "        ██ "), ("███", "      ███ "),
    ("███", "      ███ "), (" ███", "    ███  "), ("  ███", "  ███   "),
    ("   ███", "███    "), ("  ▄▄▄▄▄▄▄▄   ", ""),
)
BRANCHES = (("╭──", "models", "Ctrl+T"), ("┼──", "sessions", "Ctrl+R"), ("╰──", "actions", "Ctrl+P"))
CONTROLS = ("agent", "models", "mode", "permissions", "profile", "context")
ACTIVE = {"working", "routing", "approval", "interrupting"}
UNSAFE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]")
STARTUP_ERROR = "Não foi possível iniciar o runtime ACP. Confirma o Node.js, o build do Vain, --state-dir e --profile."


def plain(text, fallback=""):
    return UNSAFE.sub("", text.replace("\r\n", "\n")) if isinstance(text, str) else fallback


def line(text, fallback=""):
    return " ".join(plain(text, fallback).split())


def label(text):
    return Content(line(text))


def tool_name(row):
    """Resolve a row's tool name: explicit field first, then the detail title."""
    name = line(row.get("tool"))
    if name:
        return name
    return line(plain(row.get("detail")).partition("\n")[0]).partition(" · ")[0]


def group_tools(rows):
    """Collapse each run of consecutive same-tool rows into one synthetic row."""
    grouped, run = [], []

    def flush():
        if not run:
            return
        first = run[0]
        if len(run) > 1:
            detail = "\n\n".join(filter(None, (plain(row.get("detail")) for row in run)))[:8000]
            merged = dict(first, tool=tool_name(first), count=len(run), detail=detail)
            status = line(run[-1].get("status"))
            if status:
                merged["status"] = status
            else:
                merged.pop("status", None)
            grouped.append(merged)
        else:
            grouped.append(first)
        run.clear()

    name = ""
    for row in rows:
        tool = tool_name(row) if row.get("kind") == "tool" else ""
        if tool and (not run or tool == name):
            run.append(row)
            name = tool
        else:
            flush()
            if tool:
                run.append(row)
                name = tool
            else:
                grouped.append(row)
    flush()
    return grouped


def mark(full):
    parts = []
    if full:
        for arm, stroke in MARK:
            parts.extend([(arm, ACID), (stroke, GHOST), "\n"])
    parts.append(("V A I N", "bold " + (GHOST if full else ACID)))
    if full:
        parts.extend(["\n", ("Your terminal. Amplified.", STEEL)])
    return Content.assemble(*parts)


class Prompt(HighlightedTextArea):
    BINDINGS = [
        Binding("enter", "submit", show=False, priority=True),
        Binding("ctrl+j,alt+enter,shift+enter", "newline", show=False, priority=True),
    ]

    class Submit(Message):
        pass

    def action_submit(self):
        self.post_message(self.Submit())

    def action_newline(self):
        self.replace("\n", self.selection.start, self.selection.end)

    def action_cursor_down(self, select=False):
        if (
            not select and self.selection.is_empty
            and self.navigator.is_last_wrapped_line(self.cursor_location)
            and self.app.focus_composer_menu()
        ):
            return
        super().action_cursor_down(select=select)


class ComposerButton(Button):
    BINDINGS = [
        Binding("left", "app.move_composer(-1)", show=False),
        Binding("right", "app.move_composer(1)", show=False),
        Binding("up", "app.focus_prompt", show=False),
    ]


class Neutral(Static, can_focus=True):
    """Keep Enter inert after approval; wait for explicit return to editing."""

    BINDINGS = [Binding("up", "app.focus_prompt", show=False)]

    def on_blur(self):
        self.display = False

    def on_click(self):
        self.app.action_focus_prompt()


class Answer(AgentResponse):
    def __init__(self, markdown):
        super().__init__(markdown)
        # Toad 0.6.20 doesn't forward the Markdown constructor's policy options.
        self._open_links = False
        self._parser_factory = lambda: MarkdownIt("gfm-like", {"html": False, "linkify": False}).disable("entity")


class TranscriptRow(VerticalGroup):
    def __init__(self, row):
        super().__init__(classes=f"transcript-row {row['kind']}")
        self.row = row
        self.expanded = False

    def tool_label(self):
        row = self.row
        status = line(row.get("status"))
        detail = plain(row.get("detail"))
        edge = "▾" if self.expanded and detail else "▸" if detail else "·"
        count = row.get("count")
        if isinstance(count, int) and count > 1:
            parts = dict.fromkeys(filter(None, (tool_name(row), f"{count} operações", status)))
            return label(f"{edge}  Ferramenta · " + " · ".join(parts))
        title = line(row.get("text")) or "Operação"
        operation = line(detail.partition("\n")[0]).partition(" · ")[0]
        parts = dict.fromkeys(filter(None, (operation, title, status)))
        return label(f"{edge}  Ferramenta · " + " · ".join(parts))

    def compose(self) -> ComposeResult:
        row = self.row
        with VerticalGroup(classes="row-card"):
            if row["kind"] == "tool":
                yield Button(self.tool_label(), classes="tool-toggle", compact=True)
                detail = Static(plain(row.get("detail")), markup=False, classes="tool-detail")
                detail.display = False
                yield detail
            else:
                name = {"assistant": "◆  VAIN", "user": "›  TU", "system": "·  ESTADO"}[row["kind"]]
                yield Static(name, markup=False, classes="row-label")
                if row["kind"] == "assistant":
                    yield Answer(plain(row.get("text")))
                else:
                    yield Static(plain(row.get("text")), markup=False, classes="row-text")

    async def update_row(self, row):
        if self.row == row:
            return
        previous, self.row = self.row, row
        if row["kind"] == "tool":
            self.refresh_tool()
        elif previous.get("text") != row.get("text"):
            text = plain(row.get("text"))
            if row["kind"] == "assistant":
                # Snapshots are cumulative but may also replace the last response.
                await self.query_one(Answer).update(text)
            else:
                self.query_one(".row-text", Static).update(text)

    def refresh_tool(self):
        self.query_one(Button).label = self.tool_label()
        detail = self.query_one(".tool-detail", Static)
        text = plain(self.row.get("detail"))
        detail.update(text)
        detail.display = bool(text) and self.expanded

    @on(Button.Pressed, ".tool-toggle")
    def expand(self, event):
        event.stop()
        self.expanded = not self.expanded if plain(self.row.get("detail")) else False
        self.refresh_tool()


class SheetChoices(OptionList):
    def action_cursor_down(self):
        if self.highlighted == self.option_count - 1:
            self.parent.query_one("#dismiss", Button).focus()
        else:
            super().action_cursor_down()


class Decision(VerticalGroup):
    BINDINGS = [Binding("up", "move(-1)", show=False), Binding("down", "move(1)", show=False)]

    def __init__(self, spec, permission=False):
        super().__init__()
        self.spec = spec
        self.permission = permission
        self.armed = False

    def compose(self) -> ComposeResult:
        spec = self.spec
        yield Static(plain(spec.get("title")) or "Decisão", markup=False, classes="decision-title")
        status = Static("", markup=False, classes="decision-status")
        status.display = False
        yield status
        choices = spec.get("choices")
        if detail := plain(spec.get("detail")):
            yield VerticalScroll(
                Static(detail, markup=False, classes="decision-detail"),
                classes="decision-body compact-body" if choices else "decision-body",
            )
        if self.permission:
            yield Static(spec["scope"], markup=False, classes="approval-scope")
            yield Button(label(f"{spec['deny']} · opção segura"), id="deny", compact=True)
            yield Button(label(spec["allow"]), id="arm", compact=True)
            yield Button("Confirmar autorização", id="allow", disabled=True, compact=True)
        else:
            if isinstance(choices, list) and choices:
                yield SheetChoices(*(Content(plain(choice)) for choice in choices), id="choices")
            if spec.get("prompt") is True:
                yield Input(placeholder="Escreve um valor…", id="sheet-value")
            yield Button("‹ Fechar · Esc", id="dismiss", compact=True)

    def initial_focus(self):
        for selector in ("#deny", "#choices", "#sheet-value", "#dismiss"):
            if widget := next(iter(self.query(selector)), None):
                widget.focus()
                return

    def show_status(self, text, warning=False):
        status = self.query_one(".decision-status", Static)
        status.display = bool(text)
        status.set_class(warning, "warning")
        status.update(text)

    def action_move(self, step):
        if not self.permission and step == -1 and self.screen.focused is self.query_one("#dismiss"):
            for selector in ("#choices", "#sheet-value", ".decision-body"):
                if widget := next(iter(self.query(selector)), None):
                    widget.focus()
                    return
        buttons = [button for button in self.query(Button) if not button.disabled]
        if self.screen.focused in buttons:
            index = buttons.index(self.screen.focused) + step
            if 0 <= index < len(buttons):
                buttons[index].focus()

    def arm(self):
        self.armed = True
        self.query_one("#allow", Button).disabled = False
        # Neither another Enter nor a double-click on the arm button approves.
        self.query_one("#deny", Button).focus()


class StateAvailable(Message):
    pass


class Disconnected(Message):
    def __init__(self, reason):
        super().__init__()
        self.reason = reason


class ApprovalRequested(Message):
    def __init__(self, spec, answer):
        super().__init__()
        self.spec = spec
        self.answer = answer


class ApprovalEnded(Message):
    def __init__(self, answer):
        super().__init__()
        self.answer = answer


class Vain(App):
    TITLE = "Vain"
    ENABLE_COMMAND_PALETTE = False
    CSS_PATH = "vain.tcss"
    BINDINGS = [
        Binding("ctrl+p", "command('actions')", show=False, priority=True),
        Binding("ctrl+t", "command('models')", show=False),
        Binding("ctrl+r", "command('sessions')", show=False),
        Binding("ctrl+g", "command('context')", show=False),
        Binding("escape", "back", show=False, priority=True),
        Binding("ctrl+x,ctrl+c", "interrupt", show=False, priority=True),
        Binding("ctrl+q", "quit", show=False, priority=True),
    ]

    def __init__(self, argv):
        super().__init__()
        self.register_theme(THEME)
        self.theme = THEME.name
        self.bridge = Bridge(argv, self.receive_state, self.receive_permission, self.receive_disconnect)
        self.ready = False
        self.closing = False
        self.latest = None
        self.state = {}
        self.notice = ""
        self.notice_warning = False
        self.rows = []
        self.tasks = set()
        self.turn = False
        self.cancelling = False
        self.pending_action = False
        self.pending_dismiss = False
        self.approval = None
        self.approval_seen = False
        self.decision = None

    def compose(self) -> ComposeResult:
        yield Static("●─  vain", id="header", markup=False)
        with Container(id="workspace"):
            with VerticalScroll(id="history", classes="empty"):
                with Container(id="welcome"):
                    yield Static(mark(False), id="mark", markup=False)
                    with VerticalGroup(id="branches"):
                        for edge, command, shortcut in BRANCHES:
                            yield Button(Content.assemble((edge + " ", ACID), (f"/{command:<11}", "bold"),
                                                          (shortcut, STEEL)),
                                         id=f"branch-{command}", compact=True)
            yield Static("", id="feedback", markup=False)
            with Horizontal(id="composer"):
                yield ComposerButton("⋯", id="menu", compact=True, tooltip="Ações · Ctrl+P")
                yield Prompt(placeholder="Escreve um pedido…", id="prompt")
                yield ComposerButton("↑", id="send", compact=True, tooltip="Enviar · Enter")
            with Container(id="controls"):
                for name in CONTROLS:
                    yield ComposerButton(label(name), id=f"control-{name}", compact=True)
            resume = Neutral("↑ Voltar ao pedido", id="approval-return", markup=False)
            resume.display = False
            yield resume
        decision = Container(id="decision")
        decision.display = False
        yield decision

    def launch(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)
        return task

    def on_mount(self):
        self.query_one(Prompt).focus()
        self.resize_layout(self.size)
        self.sync_status()
        self.launch(self.connect())

    async def connect(self):
        try:
            await self.bridge.start()
        except (OSError, BridgeError, TimeoutError):
            self.quit_ui(return_code=1, message=STARTUP_ERROR)
        else:
            if not self.closing:
                self.ready = True
                self.sync_status()

    async def on_unmount(self):
        self.closing = True
        self.deny()
        await self.bridge.close()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    def on_resize(self, event: events.Resize):
        self.resize_layout(event.size)

    def resize_layout(self, size):
        if not self.query("#workspace"):
            return
        full_mark = size.width >= 72 and size.height >= 20
        self.screen.set_class(full_mark, "wide-mark")
        self.screen.set_class(size.width >= 76, "desktop")
        self.screen.set_class(size.height <= 15, "short")
        self.screen.set_class(size.width < 76, "narrow")
        self.query_one("#mark", Static).update(mark(full_mark))
        self.resize_prompt()

    def focus_composer_menu(self):
        menu = self.query_one("#menu", ComposerButton)
        if not menu.disabled:
            menu.focus(scroll_visible=False)
            return True
        return False

    def action_move_composer(self, step):
        selectors = ["#menu", *(f"#control-{name}" for name in CONTROLS), "#send"]
        buttons = [self.query_one(selector, ComposerButton) for selector in selectors]
        enabled = [button for button in buttons if not button.disabled]
        if self.screen.focused in enabled:
            index = (enabled.index(self.screen.focused) + step) % len(enabled)
            enabled[index].focus(scroll_visible=False)

    def action_focus_prompt(self):
        if self.decision is None:
            self.query_one(Prompt).focus(scroll_visible=False)

    @on(TextArea.Changed, "#prompt")
    def resize_prompt(self):
        prompt = self.query_one(Prompt)
        prompt.styles.height = min(5, max(2, prompt.document.line_count, prompt.wrapped_document.height))

    @property
    def busy(self):
        return self.turn or self.state.get("state") in ACTIVE

    def set_notice(self, text="", *, warning=False):
        self.notice = text
        self.notice_warning = warning

    def sync_status(self):
        if self.closing or not self.is_running:
            return
        state = self.state
        workspace = Path(line(state.get("workspace"), self.bridge.argv[2]))
        session = line(state.get("session"))
        phase = line(state.get("state"), "pronto" if self.ready else "a ligar")
        header = self.query_one("#header", Static)
        header.update(Content.assemble(
            ("●─  vain  ", ACID), (workspace.name or str(workspace), "bold"),
            ("   ·   " + "   ·   ".join(filter(None, (phase, session))), STEEL),
        ))
        header.tooltip = Content(" · ".join(filter(None, (str(workspace), session, phase))))
        agent = line(state.get("agent")) or "—"
        model = line(state.get("model")) or "—"
        provider = line(state.get("provider"))
        mode = line(state.get("mode")) or "—"
        permissions = state.get("permissions")
        tier = str(permissions) if type(permissions) is int else "—"
        profile = line(state.get("profile")) or "—"
        remaining = state.get("remaining")
        context = f"{remaining:.12g}" if type(remaining) in (int, float) else ""
        controls = (
            (agent, f"Agente · {agent}"),
            (model, " · ".join(filter(None, ("Modelo", model, provider)))),
            (mode, f"Modo · {mode}"),
            (f"P{tier}", f"Permissões · {tier}"),
            (profile, f"Perfil · {profile}"),
            (f"Ctx {context}" if context else "Ctx", f"Contexto · {context}" if context else "Contexto"),
        )
        for name, (value, description) in zip(CONTROLS, controls, strict=True):
            button = self.query_one(f"#control-{name}", Button)
            button.label = label(value)
            button.tooltip = Content(description)
            button.disabled = not self.ready
        feedback = self.query_one("#feedback", Static)
        text = self.notice or line(state.get("feedback"))
        feedback.display = bool(text)
        feedback.set_class(self.notice_warning, "warning")
        feedback.update(text)
        if self.decision is not None and self.decision.query(".decision-status"):
            self.decision.show_status(self.notice, self.notice_warning)
        send = self.query_one("#send", Button)
        send.label = "×" if self.busy else "↑"
        send.tooltip = "Cancelar · Ctrl+X" if self.busy else "Enviar · Enter"
        send.disabled = not self.ready or self.cancelling
        self.query_one("#menu", Button).disabled = not self.ready

    def receive_state(self, state):
        first = self.latest is None
        self.latest = state
        if first:
            self.post_message(StateAvailable())

    @on(StateAvailable)
    async def apply_state(self):
        state, self.latest = self.latest, None
        if state is None or self.closing:
            return
        switched = state.get("session") != self.state.get("session")
        self.state = state
        if self.approval is not None:
            if state.get("state") == "approval":
                self.approval_seen = True
            elif self.approval_seen or switched:
                self.deny()
        self.sync_status()
        await self.render_rows(state.get("rows"), switched)
        await self.show_decision()

    async def render_rows(self, rows, switched):
        if not isinstance(rows, list):
            return
        rows = [r for r in rows if isinstance(r, dict) and isinstance(r.get("id"), str)
                and r.get("kind") in ("user", "assistant", "tool", "system")]
        rows = group_tools(rows)
        history = self.query_one("#history", VerticalScroll)
        follow = switched or history.scroll_y >= history.max_scroll_y - 1
        prefix = 0
        if not switched:
            for widget, row in zip(self.rows, rows):
                if (widget.row["id"], widget.row["kind"]) != (row["id"], row["kind"]):
                    break
                await widget.update_row(row)
                prefix += 1
        if prefix < len(self.rows):
            await history.remove_children(self.rows[prefix:])
        additions = [TranscriptRow(row) for row in rows[prefix:]]
        if additions:
            await history.mount(*additions)
        self.rows = self.rows[:prefix] + additions
        self.query_one("#welcome").display = not rows
        history.set_class(not rows, "empty")
        if follow:
            self.call_after_refresh(history.scroll_end, animate=False)

    def receive_disconnect(self, reason):
        self.post_message(Disconnected(reason))

    @on(Disconnected)
    def disconnect(self, event):
        self.quit_ui(return_code=1, message=event.reason if self.ready else STARTUP_ERROR)

    async def receive_permission(self, params):
        options = permission_options(params)
        tool = params.get("toolCall")
        if options is None or not isinstance(tool, dict) or not line(tool.get("toolCallId")) or not line(tool.get("title")):
            return False
        if any(plain(option["name"]) != option["name"] for option in options.values()) or plain(tool["title"]) != tool["title"]:
            return False
        content = tool.get("content")
        if not isinstance(content, list) or not content:
            return False
        details = []
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "content":
                return False
            item = block.get("content")
            if (
                not isinstance(item, dict) or item.get("type") != "text"
                or not plain(item.get("text")).strip() or plain(item["text"]) != item["text"]
            ):
                return False
            details.append(plain(item["text"]))
        answer = asyncio.get_running_loop().create_future()
        if not self.post_message(ApprovalRequested({
            "title": f"Permissão · {line(tool['title'])}", "detail": "\n\n".join(details),
            "deny": options["deny"]["name"], "allow": options["allow"]["name"],
            "scope": ("Âmbito: confiar nesta rota durante a conversa."
                      if options["allow"]["kind"] == "allow_always" else "Âmbito: só esta operação."),
        }, answer)):
            return False
        try:
            return await answer
        finally:
            self.post_message(ApprovalEnded(answer))

    @on(ApprovalRequested)
    async def request_approval(self, event):
        if event.answer.done():
            return
        if (
            self.closing or self.cancelling or not self.ready or self.approval is not None
            or not (self.busy or self.pending_action or (self.latest or {}).get("state") in ACTIVE)
        ):
            event.answer.set_result(False)
            return
        self.approval = event
        self.approval_seen = False
        await self.show_decision()

    @on(ApprovalEnded)
    async def approval_ended(self, event):
        if self.approval is not None and self.approval.answer is event.answer:
            self.approval = None
            await self.show_decision()

    def deny(self):
        if self.approval is not None and not self.approval.answer.done():
            self.approval.answer.set_result(False)

    async def show_decision(self):
        if self.closing:
            return
        permission = self.approval is not None and not self.approval.answer.done()
        spec = self.approval.spec if permission else self.state.get("sheet")
        if not permission and (not isinstance(spec, dict) or not isinstance(spec.get("id"), str)):
            spec = None
        if self.decision and self.decision.spec == spec and self.decision.permission == permission:
            return
        if self.decision is None and spec is None:
            return
        workspace = self.query_one("#workspace")
        target = self.query_one("#decision", Container)
        was_permission = self.decision is not None and self.decision.permission
        if self.decision is not None:
            await self.decision.remove()
        self.decision = Decision(spec, permission) if spec is not None else None
        target.display = self.decision is not None
        workspace.display = self.decision is None
        if self.decision is None:
            if was_permission:
                resume = self.query_one(Neutral)
                resume.display = True
                resume.focus(scroll_visible=False)
            else:
                self.action_focus_prompt()
        else:
            await target.mount(self.decision)
            self.decision.show_status(self.notice, self.notice_warning)
            self.decision.initial_focus()

    @on(Button.Pressed)
    def pressed(self, event):
        key = event.button.id or ""
        if self.decision is not None:
            if event.button not in self.decision.query(Button):
                return
            if self.decision.permission:
                if key == "deny":
                    self.deny()
                elif key == "arm":
                    self.decision.arm()
                elif key == "allow" and self.decision.armed and self.approval is not None:
                    answer = self.approval.answer
                    if not answer.done() and self.ready and not self.cancelling and not self.closing:
                        answer.set_result(True)
            elif key == "dismiss":
                self.sheet_action(dismiss=True)
        elif key == "send":
            if self.busy:
                self.action_interrupt()
            else:
                self.submit()
        elif key == "menu":
            self.action_command("actions")
        elif key.startswith(("branch-", "control-")):
            self.action_command(key.split("-", 1)[1])

    @on(OptionList.OptionSelected, "#choices")
    def select(self, event):
        if self.decision is not None and event.option_list in self.decision.query(OptionList):
            self.sheet_action(index=event.option_index)

    @on(Input.Submitted, "#sheet-value")
    def enter_value(self, event):
        if self.decision is not None and event.input in self.decision.query(Input):
            value = plain(event.value)
            if self.within_limit(value, 4096):
                self.sheet_action(value=value)

    def sheet_action(self, **params):
        if not self.ready or self.decision is None or self.decision.permission:
            return
        params = {"sheetId": self.decision.spec["id"], **params}
        if self.pending_action and params.get("dismiss") and not self.pending_dismiss:
            self.pending_dismiss = True
            self.launch(self.send_action(interrupt_action=True, **params))
        elif not self.pending_action and not self.pending_dismiss:
            self.pending_action = True
            self.launch(self.send_action(**params))

    def action_command(self, command):
        if command == "agent" and "/agent" not in (self.state.get("actions") or []):
            command = "status"
        self.command("/" + command)

    def command(self, command, draft=None):
        if self.ready and not self.pending_action and not self.pending_dismiss and self.decision is None:
            self.pending_action = True
            self.launch(self.send_action(draft=draft, command=command))

    async def send_action(self, draft=None, interrupt_action=False, **params):
        self.set_notice()
        self.sync_status()
        try:
            await self.bridge.action(**params)
            if self.is_running and not self.closing and draft is not None and self.query_one(Prompt).text == draft:
                self.query_one(Prompt).clear()
        except (OSError, BridgeError, TimeoutError):
            if self.ready:
                self.set_notice("O runtime não concluiu a ação. Usa /actions para ver as opções.", warning=True)
        finally:
            if interrupt_action:
                self.pending_dismiss = False
            else:
                self.pending_action = False
            if not self.closing:
                self.sync_status()
                if (
                    self.is_running and "command" in params and self.decision is None
                    and not self.state.get("sheet") and not (self.latest or {}).get("sheet")
                    and not self.query_one(Neutral).display
                ):
                    self.action_focus_prompt()

    @on(Prompt.Submit)
    def submit(self):
        if self.decision is not None:
            return
        field = self.query_one(Prompt)
        draft = field.text
        text = plain(draft).strip()
        if text == "/quit":
            self.action_quit()
        elif text and self.ready and not self.pending_action and not self.pending_dismiss:
            if text.startswith("/") and "\n" not in text:
                if self.within_limit(text, 4096):
                    self.command(text, draft=draft)
            elif not self.busy:
                if not self.within_limit(text, 32768):
                    return
                self.turn = True
                self.set_notice()
                field.clear()
                field.focus()
                self.sync_status()
                self.launch(self.run_turn(text))

    def within_limit(self, text, limit):
        if len(text.encode("utf-16-le")) // 2 <= limit:
            return True
        self.set_notice(f"O texto excede o limite do runtime ({limit} caracteres).", warning=True)
        self.sync_status()
        return False

    async def run_turn(self, text):
        try:
            stop = await self.bridge.prompt(text)
            if stop == "cancelled":
                self.set_notice("Turno cancelado.")
        except (OSError, BridgeError, TimeoutError):
            if self.ready:
                self.set_notice("O runtime não concluiu o turno.", warning=True)
        finally:
            self.turn = self.cancelling = False
            self.deny()
            if not self.closing:
                self.sync_status()

    def action_back(self):
        if self.decision is not None:
            if self.decision.permission:
                self.deny()
            else:
                self.sheet_action(dismiss=True)
        elif isinstance(self.screen.focused, Neutral):
            self.action_focus_prompt()
        elif self.busy:
            self.action_interrupt()
        else:
            self.action_focus_prompt()

    def action_interrupt(self):
        if not self.ready or self.cancelling or not (self.busy or self.approval):
            return
        self.cancelling = True
        self.launch(self.cancel_turn())
        self.deny()
        self.sync_status()

    def check_action(self, action, parameters):
        if action == "interrupt":
            return self.ready and not self.cancelling and bool(self.busy or self.approval)
        return super().check_action(action, parameters)

    async def cancel_turn(self):
        try:
            await self.bridge.cancel()
        except OSError:
            if self.ready:
                self.set_notice("Não foi possível cancelar o turno.", warning=True)
        finally:
            if not self.turn:
                self.cancelling = False
            if not self.closing:
                self.sync_status()

    def action_quit(self):
        self.quit_ui()

    def quit_ui(self, *, return_code=0, message=None):
        if self.closing:
            return
        self.closing = True
        self.deny()
        self.exit(return_code=return_code, message=message)


def main(argv: list[str]):
    if len(argv) != 6 or not all(Path(arg).is_absolute() for arg in argv[:4]):
        print("Uso: main.py NODE_ABS SERVER_JS_ABS WORKSPACE_ABS STATE_DIR_ABS PROFILE MODEL", file=sys.stderr)
        return 2
    app = Vain(argv)
    try:
        app.run()
    except Exception:
        return app.return_code or 1
    return app.return_code or 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
