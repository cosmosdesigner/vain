"""Vain's ACP subset over newline-delimited JSON-RPC. No host capabilities."""

import asyncio
import json
from collections.abc import Awaitable, Callable


class BridgeError(Exception):
    """A rejected call or incompatible bridge response."""


def permission_options(params: dict) -> dict[str, dict] | None:
    options = params.get("options")
    if not isinstance(options, list) or len(options) != 2:
        return None
    expected = {"deny": ("reject_once",), "allow": ("allow_once", "allow_always")}
    by_id = {}
    for option in options:
        if not isinstance(option, dict) or not isinstance(option.get("optionId"), str):
            return None
        option_id = option["optionId"]
        kinds = expected.pop(option_id, ())
        if option.get("kind") not in kinds or not isinstance(option.get("name"), str) or not option["name"].strip():
            return None
        by_id[option_id] = option
    return by_id


class Bridge:
    def __init__(
        self,
        argv: list[str],
        on_state: Callable[[dict], None],
        on_permission: Callable[[dict], Awaitable[bool]],
        on_disconnect: Callable[[str], None],
    ):
        self.argv = argv
        self.on_state = on_state
        self.on_permission = on_permission
        self.on_disconnect = on_disconnect
        self.session_id: str | None = None
        self.process: asyncio.subprocess.Process | None = None
        self.reader: asyncio.Task | None = None
        self.requests: dict[int, asyncio.Future] = {}
        self.permission: asyncio.Task | None = None
        self.sequence = 0
        self.closing = False
        self.close_lock = asyncio.Lock()

    async def start(self):
        # Preserve the launcher's cwd and environment; only the child RPC uses pipes.
        self.process = await asyncio.create_subprocess_exec(
            *self.argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=16 * 1024 * 1024,
        )
        if self.closing:
            await self.close()
            raise ConnectionError
        self.reader = asyncio.create_task(self.read())
        result = await self.call("initialize", {
            "protocolVersion": 1,
            "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False},
            "clientInfo": {"name": "vain-toad", "version": "0.1.0"},
        })
        if result.get("protocolVersion") != 1:
            raise BridgeError("Versão ACP incompatível.")
        result = await self.call("session/new", {"cwd": self.argv[2], "mcpServers": []})
        session_id = result.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise BridgeError("O runtime não devolveu um identificador de sessão ACP.")
        self.session_id = session_id

    async def write(self, message):
        if self.closing or self.process is None or self.process.stdin.is_closing():
            raise ConnectionError
        payload = json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=True)
        self.process.stdin.write(payload.encode("ascii") + b"\n")
        await self.process.stdin.drain()

    async def call(self, method, params, timeout=30):
        if self.reader is None or self.reader.done():
            raise ConnectionError
        self.sequence += 1
        request_id = self.sequence
        future = asyncio.get_running_loop().create_future()
        self.requests[request_id] = future
        try:
            await self.write({"id": request_id, "method": method, "params": params})
            result = await asyncio.wait_for(future, timeout)
            if result is None:
                raise BridgeError("O runtime não concluiu o pedido.")
            return result
        finally:
            self.requests.pop(request_id, None)
            future.cancel()

    async def prompt(self, text):
        result = await self.call("session/prompt", {
            "sessionId": self.session_id, "prompt": [{"type": "text", "text": text}],
        }, timeout=None)
        stop = result.get("stopReason")
        if not isinstance(stop, str):
            raise BridgeError("O runtime não devolveu o motivo de fim do turno.")
        return stop

    async def action(self, **params):
        await self.call("_vain/action", {"sessionId": self.session_id, **params})

    async def cancel(self):
        await self.write({"method": "session/cancel", "params": {"sessionId": self.session_id}})

    async def reply_permission(self, request_id, option_id):
        outcome = {"outcome": "cancelled"} if option_id is None else {
            "outcome": "selected", "optionId": option_id,
        }
        await self.write({"id": request_id, "result": {"outcome": outcome}})

    async def ask_permission(self, request_id, params):
        try:
            # The bridge's own 120s timer cancels the real decision; stop showing
            # it slightly earlier rather than leaving a stale approval on screen.
            try:
                allow = await asyncio.wait_for(self.on_permission(params), 115)
            except TimeoutError:
                allow = False
            await self.reply_permission(request_id, "allow" if allow is True else "deny")
        except (OSError, BridgeError):
            # A broken pipe is also observed by the reader. Never retry an approval.
            pass

    async def dispatch(self, message):
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            raise BridgeError
        method = message.get("method")
        request_id = message.get("id")
        params = message.get("params")
        if method is None:
            future = self.requests.get(request_id) if type(request_id) is int else None
            if future is not None and not future.done():
                result = message.get("result")
                future.set_result(result if "error" not in message and isinstance(result, dict) else None)
            return
        if "id" not in message:
            if method == "_vain/state" and isinstance(params, dict):
                self.on_state(params)
            return
        if request_id is not None and type(request_id) not in (int, str):
            raise BridgeError
        if method != "session/request_permission":
            await self.write({"id": request_id, "error": {"code": -32601, "message": "Method not found"}})
        elif not isinstance(params, dict) or not permission_options(params):
            await self.reply_permission(request_id, None)
        elif (
            self.session_id is None or params.get("sessionId") != self.session_id
            or (self.permission is not None and not self.permission.done())
        ):
            await self.reply_permission(request_id, "deny")
        else:
            # Keep reading states and turn completion while a decision is on screen.
            self.permission = asyncio.create_task(self.ask_permission(request_id, params))

    async def read(self):
        reason = "Ligação ao runtime terminada."
        try:
            while line := await self.process.stdout.readline():
                await self.dispatch(json.loads(line))
        except (ValueError, OSError, BridgeError, RecursionError):
            reason = "Ligação interrompida ou resposta ACP inválida."
        finally:
            if self.permission is not None:
                self.permission.cancel()
                await asyncio.gather(self.permission, return_exceptions=True)
            for future in self.requests.values():
                if not future.done():
                    future.set_result(None)
            if not self.closing:
                self.on_disconnect(reason)

    async def close(self):
        self.closing = True
        async with self.close_lock:
            process = self.process
            if process is None:
                return
            process.stdin.close()
            for signal in (None, process.terminate, process.kill):
                if process.returncode is not None:
                    break
                try:
                    if signal:
                        signal()
                    if signal == process.kill:
                        await process.wait()
                    else:
                        await asyncio.wait_for(process.wait(), 1)
                except TimeoutError:
                    continue
                except ProcessLookupError:
                    await process.wait()
                    break
            if self.reader is not None:
                self.reader.cancel()
                await asyncio.gather(self.reader, return_exceptions=True)
